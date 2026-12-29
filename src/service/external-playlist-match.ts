/** 外部歌单歌曲 → B 站稿件匹配：优先用 Rhea_music 投稿缓存本地匹配，不足时走 B 站全站搜索 */
import type { SpaceArcVListItem } from "@/service/space-wbi-arc-search";
import type { SearchVideoItem } from "@/service/web-interface-search-type";

import { runBounded } from "@/common/utils/async";
import {
  buildExternalSearchKeyword,
  buildExternalSearchKeywordWithArtist,
  buildExternalSearchKeywordWithTranslatedTitle,
  createCandidateMatcher,
  getArtistGroupName,
  MATCH_SCORE_THRESHOLD,
  MIN_TITLE_SCORE,
  normalizeTitle,
  pickBestMatchFromMatcher,
  RHEA_MUSIC_MID,
  type CandidateMatcher,
  type ExternalBestMatch,
  type SongMatchCandidate,
} from "@/common/utils/external-match";
import log from "@/common/utils/log";
import { stripHtml } from "@/common/utils/str";
import { getSpaceWbiArcSearch } from "@/service/space-wbi-arc-search";
import { loadTrustedSourceCandidates } from "@/service/trusted-sources";
import { getWebInterfaceWbiSearchType } from "@/service/web-interface-search-type";

/** Rhea 全量投稿缓存：首次拉取后缓存 7 天，匹配时本地评分，不再逐首歌请求空间搜索 */
const RHEA_CACHE_KEY = "external-playlist:rhea-archives:v1";
const RHEA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 分页中途被限流时的部分缓存：1 天内直接复用，避免每次重试都从第一页重新拉 */
const RHEA_PARTIAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/** Rhea 投稿每页条数（接口上限 30）与最大页数 */
const RHEA_PAGE_SIZE = 30;
const RHEA_MAX_PAGES = 100;

/**
 * 全站搜索并发与全局请求间隔：
 * 早期 2 并发 + 300ms 间隔约 100 首触发 412，且 30 秒内不会解除；
 * 实测单并发 + 600ms 间隔连续 200 次（page_size=50）未触发风控，因此严格串行 + 每 600ms 最多一个请求；
 * 一旦触发限流仍按 30s 起长冷却重试。
 */
const SEARCH_CONCURRENCY = 1;
const SEARCH_MIN_INTERVAL_MS = 600;
/** 单次搜索最大尝试次数（含首次） */
const SEARCH_MAX_ATTEMPTS = 5;
/** 被限流后的冷却基数：30s → 60s → 120s → 180s（实测短冷却无法解除 412） */
const SEARCH_BACKOFF_BASE_MS = 30000;
const SEARCH_BACKOFF_MAX_MS = 180000;

/** B 站风控/限流业务码（-352 风控、-412 请求被拦截、-799 请求过于频繁、-1200 降级过滤、HTTP 412/429） */
const RATE_LIMIT_CODES = new Set([-352, -412, -799, -1200, 412, 429]);

/** 全站搜索时参与评分的搜索结果条数（接口单页最多 50 条，一次请求全取） */
const SEARCH_RESULT_LIMIT = 50;
/** 本地/搜索最佳候选达到该分数且歌手命中时视为高置信，不再追加歌手精准搜索 */
const CONFIDENT_MATCH_SCORE = 0.9;

/** 歌手分组预搜索：组内至少 5 首才值得先搜一次歌手；10 首以上取第 2 页扩大覆盖 */
const GROUP_SEARCH_MIN_SONGS = 5;
const GROUP_SEARCH_SECOND_PAGE_SONGS = 10;
/** 不适合按歌手分组的泛称 */
const GROUP_SEARCH_BLOCKLIST = new Set(["群星", "various", "variousartists", "未知", "unknown", "佚名", "网络歌手"]);

/** 全站搜索结果缓存：相同关键词只搜一次，失败不缓存；按关键词缓存已建好的候选索引（LRU 限制内存） */
const searchMatcherCache = new Map<string, CandidateMatcher>();
const SEARCH_MATCHER_CACHE_MAX_ENTRIES = 128;

function cacheSearchMatcher(keyword: string, matcher: CandidateMatcher) {
  searchMatcherCache.set(keyword, matcher);
  while (searchMatcherCache.size > SEARCH_MATCHER_CACHE_MAX_ENTRIES) {
    const oldest = searchMatcherCache.keys().next().value;
    if (oldest === undefined) break;
    searchMatcherCache.delete(oldest);
  }
}

/** 全站搜索结果持久化缓存：跨会话复用成功结果，减少重复搜索时间 */
const SEARCH_CACHE_KEY = "external-playlist:search-cache:v2";
const SEARCH_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SEARCH_CACHE_MAX_ENTRIES = 320;

/** 已确认匹配结果缓存：同一歌单/重叠歌单再次导入时直接复用，避免重复搜整张歌单 */
const MATCH_CACHE_KEY = "external-playlist:match-cache:v2";
const MATCH_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MATCH_CACHE_MAX_ENTRIES = 5000;

/** 紧凑存储格式：[aid, bvid, title, author, duration, play, typeid, cover] */
type StoredCandidate = [
  number,
  string,
  string,
  string,
  number | undefined,
  number | undefined,
  string | undefined,
  string | undefined,
];
interface StoredSearchEntry {
  fetchedAt: number;
  items: StoredCandidate[];
}
type StoredSearchCache = Record<string, StoredSearchEntry>;

interface StoredMatchEntry {
  fetchedAt: number;
  score: number;
  bvid: string;
  aid: number;
  title: string;
  author: string;
  duration?: number;
  cover?: string;
}
type StoredMatchCache = Record<string, StoredMatchEntry>;

/** 持久化搜索缓存的内存镜像：避免每首歌都 JSON.parse 一次 localStorage */
let searchCacheMemory: StoredSearchCache | null = null;
/** 搜索缓存是否有待落盘变更：整批匹配结束统一写一次，避免每个关键词都 JSON.stringify 整个缓存 */
let searchCacheDirty = false;

class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

function isRateLimitCode(code?: number) {
  return typeof code === "number" && RATE_LIMIT_CODES.has(code);
}

/** B 站风控可能返回 code=0 但 data 只有 v_voucher（无 result/list），必须按限流处理而不是空结果 */
function hasRiskControlVoucher(data: unknown): boolean {
  return Boolean(data && typeof data === "object" && "v_voucher" in (data as Record<string, unknown>));
}

function isRateLimitError(error: unknown) {
  if (error instanceof RateLimitError) return true;
  const candidate = error as { response?: { status?: number }; status?: number; message?: string } | undefined;
  const status = candidate?.response?.status ?? candidate?.status;
  if (status === 412 || status === 429) return true;
  return /status code (412|429)/i.test(candidate?.message ?? "");
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 可被 shouldStop 打断的等待：限流冷却最长 180s，停止导入时不能卡在 sleep 里 */
async function sleepInterruptible(ms: number, shouldStop?: () => boolean) {
  if (!shouldStop) return sleep(ms);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (shouldStop()) return;
    await sleep(Math.min(200, end - Date.now()));
  }
}

// 全局搜索节流状态：Rhea 投稿拉取与全站搜索共用同一个队列与冷却时间
let nextSearchSlotAt = 0;
let searchCooldownUntil = 0;
let backoffLevel = 0;

/** 取一个请求槽位：按全局最小间隔排队，若处于限流冷却期则等冷却结束 */
async function acquireSearchSlot(shouldStop?: () => boolean) {
  const now = Date.now();
  const scheduled = Math.max(now, nextSearchSlotAt, searchCooldownUntil);
  nextSearchSlotAt = scheduled + SEARCH_MIN_INTERVAL_MS;
  if (scheduled > now) {
    await sleepInterruptible(scheduled - now, shouldStop);
  }
}

/** 触发限流：所有搜索请求一起冷却，退避时间逐次翻倍 */
function cooldownAfterRateLimit() {
  backoffLevel = Math.min(backoffLevel + 1, 5);
  const delay = Math.min(SEARCH_BACKOFF_MAX_MS, SEARCH_BACKOFF_BASE_MS * 2 ** (backoffLevel - 1));
  searchCooldownUntil = Math.max(searchCooldownUntil, Date.now() + delay);
  nextSearchSlotAt = Math.max(nextSearchSlotAt, searchCooldownUntil);
}

function noteSearchSuccess() {
  backoffLevel = Math.max(0, backoffLevel - 1);
}

/**
 * 带全局节流与限流退避的 B 站搜索请求：
 * 每次请求先排队取槽位；遇到限流（业务码或 HTTP 412/429）触发全局冷却并重试。
 * maxAttempts 默认 SEARCH_MAX_ATTEMPTS；Rhea 本地索引拉取传 1，遇到限流立即停用剩余页并复用部分缓存。
 */
async function runThrottledSearch<T>(
  task: () => Promise<T>,
  maxAttempts = SEARCH_MAX_ATTEMPTS,
  shouldStop?: () => boolean,
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (shouldStop?.()) throw new Error("已停止搜索");
    await acquireSearchSlot(shouldStop);
    if (shouldStop?.()) throw new Error("已停止搜索");
    try {
      const result = await task();
      noteSearchSuccess();
      return result;
    } catch (error) {
      lastError = error;
      if (isRateLimitError(error)) {
        cooldownAfterRateLimit();
        log.warn(`[external-playlist] B 站搜索被限流，冷却后重试（第 ${attempt}/${maxAttempts} 次）`, error);
        if (attempt < maxAttempts) continue;
      } else {
        log.warn(`[external-playlist] B 站搜索失败（第 ${attempt}/${maxAttempts} 次）`, error);
        if (attempt < maxAttempts) {
          await sleepInterruptible(1000 * attempt, shouldStop);
        }
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error("B 站搜索失败");
}

interface RheaArchiveCacheItem {
  bvid: string;
  aid: number;
  title: string;
  author: string;
  length: string;
  play: number;
  pic: string;
}

interface RheaArchiveCache {
  fetchedAt: number;
  archives: RheaArchiveCacheItem[];
  complete?: boolean;
  /** 下次继续拉取的页码（仅 complete=false 时有意义） */
  nextPage?: number;
}

interface ReadRheaCacheResult {
  archives: RheaArchiveCacheItem[];
  complete: boolean;
  nextPage?: number;
  /** 缓存是否仍在有效期内（有效时直接使用，不再请求网络） */
  valid: boolean;
}

/** 只保留匹配所需字段，避免 1700+ 条全量投稿缓存占用大量 localStorage 配额 */
function toRheaArchiveItem(item: Partial<SpaceArcVListItem> | RheaArchiveCacheItem): RheaArchiveCacheItem {
  return {
    bvid: item.bvid ?? "",
    aid: item.aid ?? 0,
    title: item.title ?? "",
    author: item.author ?? "",
    length: item.length ?? "",
    play: item.play ?? 0,
    pic: item.pic ?? "",
  };
}

function readRheaCache(): ReadRheaCacheResult | null {
  try {
    const raw = localStorage.getItem(RHEA_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RheaArchiveCache>;
    if (!Array.isArray(parsed.archives) || !parsed.archives.length) return null;
    if (typeof parsed.fetchedAt !== "number") return null;
    const complete = parsed.complete !== false;
    const ttl = complete ? RHEA_CACHE_TTL_MS : RHEA_PARTIAL_CACHE_TTL_MS;
    const archives = parsed.archives.map(toRheaArchiveItem);
    // 旧缓存保存了完整字段（comment/mid/created 等），读到时立即回写成精简格式释放 localStorage 配额
    const hasLegacyExtraFields = parsed.archives.some(
      item => item && ("comment" in item || "created" in item || "mid" in item || "description" in item),
    );
    if (hasLegacyExtraFields) {
      writeRheaCache({
        fetchedAt: parsed.fetchedAt,
        archives,
        complete,
        nextPage: typeof parsed.nextPage === "number" && parsed.nextPage > 0 ? parsed.nextPage : undefined,
      });
    }
    return {
      archives,
      complete,
      nextPage: typeof parsed.nextPage === "number" && parsed.nextPage > 0 ? parsed.nextPage : 1,
      valid: Date.now() - parsed.fetchedAt <= ttl,
    };
  } catch {
    return null;
  }
}

function writeRheaCache(cache: RheaArchiveCache) {
  try {
    localStorage.setItem(RHEA_CACHE_KEY, JSON.stringify(cache satisfies RheaArchiveCache));
  } catch (error) {
    log.warn("[external-playlist] Rhea_music 投稿缓存写入失败", error);
  }
}

/** 当前是否有可用的 Rhea_music 主页投稿缓存（不发网络请求） */
export function hasValidRheaCache(): boolean {
  return Boolean(readRheaCache()?.valid);
}

/** 启动时清理/瘦身外部歌单缓存：旧版 Rhea 缓存会被 readRheaCache 回写成精简格式，同时删除废弃版本键 */
export function compactExternalPlaylistCaches() {
  try {
    readRheaCache();
    for (const key of [
      "external-playlist:match-cache:v1",
      "external-playlist:search-cache:v1",
      "external-playlist:trusted-season:v1",
    ]) {
      localStorage.removeItem(key);
    }
  } catch (error) {
    log.warn("[external-playlist] 启动清理缓存失败", error);
  }
}

/**
 * 加载 Rhea_music 全量投稿：
 * 优先读本地缓存（完整缓存 7 天、限流中断的部分缓存 1 天，均直接复用）；
 * 没有有效缓存时按页拉取，中途被限流则保留已拉到的部分并记录 nextPage，后续可续拉。
 * cachedOnly 为 true 时只读缓存，不发起全量翻页请求（小歌单主页缓存优先用）。
 */
async function loadRheaArchives(cachedOnly = false): Promise<RheaArchiveCacheItem[]> {
  const cached = readRheaCache();
  if (cached?.valid) {
    log.info(
      `[external-playlist] Rhea_music 投稿使用本地缓存，共 ${cached.archives.length} 条${cached.complete ? "" : "（部分）"}`,
    );
    return cached.archives;
  }
  if (cachedOnly) {
    log.info("[external-playlist] 本次只允许使用 Rhea_music 首页缓存，当前无有效缓存，跳过全量拉取");
    return [];
  }

  const archives: RheaArchiveCacheItem[] = cached?.archives ? cached.archives.map(toRheaArchiveItem) : [];
  const seenBvids = new Set(archives.map(item => item.bvid).filter(Boolean));
  let page = !cached?.complete && (cached?.nextPage ?? 0) > 1 ? (cached?.nextPage as number) : 1;
  let failed = false;
  let reachedEnd = false;

  while (page <= RHEA_MAX_PAGES) {
    try {
      const res = await runThrottledSearch(async () => {
        const response = await getSpaceWbiArcSearch(
          { mid: RHEA_MUSIC_MID, ps: RHEA_PAGE_SIZE, pn: page },
          { skipGeetest: true },
        );
        if (response?.code !== 0) {
          const message = `Rhea_music 空间投稿返回异常（code ${response?.code}）`;
          if (isRateLimitCode(response?.code)) throw new RateLimitError(message);
          throw new Error(message);
        }
        const data = response?.data as unknown as { list?: { vlist?: unknown }; v_voucher?: unknown } | undefined;
        if (!Array.isArray(data?.list?.vlist)) {
          const riskControl = hasRiskControlVoucher(data);
          const message = `Rhea_music 空间投稿返回风控/异常数据（v_voucher=${riskControl}）`;
          if (riskControl) throw new RateLimitError(message);
          throw new Error(message);
        }
        return response;
      }, 1);
      const vlist = res?.data?.list?.vlist ?? [];
      for (const item of vlist) {
        if (!item) continue;
        const key = item.bvid || `${item.aid ?? ""}:${item.title ?? ""}`;
        if (seenBvids.has(key)) continue;
        seenBvids.add(key);
        archives.push(toRheaArchiveItem(item));
      }
      if (vlist.length < RHEA_PAGE_SIZE) {
        reachedEnd = true;
        break;
      }
      page += 1;
    } catch (error) {
      failed = true;
      log.warn("[external-playlist] Rhea_music 投稿拉取中断，本次使用已拉到的部分", error);
      break;
    }
  }

  const complete = !failed || reachedEnd;
  if (archives.length) {
    writeRheaCache({
      fetchedAt: Date.now(),
      archives,
      complete,
      nextPage: complete ? undefined : page,
    });
  }
  log.info(
    `[external-playlist] Rhea_music 投稿加载 ${archives.length} 条${
      complete ? (archives.length ? "，已缓存" : "") : "（部分，可续拉）"
    }`,
  );
  return archives;
}

/** 解析 B 站接口返回的时长（"3:20" 字符串或秒数）为秒 */
function parseDurationSeconds(value?: string | number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  const parts = value.split(":").map(part => Number(part));
  if (parts.some(Number.isNaN)) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function toRheaCandidate(item: RheaArchiveCacheItem): SongMatchCandidate {
  return {
    title: stripHtml(item.title),
    artist: item.author,
    bvid: item.bvid,
    aid: item.aid,
    duration: parseDurationSeconds(item.length),
    play: item.play,
    cover: item.pic,
  };
}

function normalizeSearchKeyword(keyword: string) {
  return keyword.normalize("NFKC").replace(/\s+/g, " ").trim();
}

/** 缓存键统一小写/全半角/空白，英文歌名大小写或全角差异也能命中同一份搜索结果 */
function toSearchCacheKey(keyword: string, page: number, duration?: number) {
  const base = normalizeSearchKeyword(keyword).toLocaleLowerCase();
  const parts = [base];
  if (page > 1) parts.push(`p${page}`);
  if (duration) parts.push(`d${duration}`);
  return parts.join("#");
}

function toCandidatesFromSearchResults(results: SearchVideoItem[]): SongMatchCandidate[] {
  return results
    .filter(item => item?.bvid && item?.title)
    .slice(0, SEARCH_RESULT_LIMIT)
    .map(item => ({
      title: stripHtml(item.title),
      artist: stripHtml(item.author),
      bvid: item.bvid,
      aid: item.aid,
      duration: parseDurationSeconds(item.duration),
      play: item.play,
      cover: item.pic,
      typeid: item.typeid !== undefined ? String(item.typeid) : undefined,
    }));
}

function readStoredSearchCache(): StoredSearchCache {
  if (searchCacheMemory) return searchCacheMemory;
  try {
    const raw = localStorage.getItem(SEARCH_CACHE_KEY);
    if (!raw) {
      searchCacheMemory = {};
      return searchCacheMemory;
    }
    const parsed = JSON.parse(raw) as StoredSearchCache;
    if (!parsed || typeof parsed !== "object") {
      searchCacheMemory = {};
      return searchCacheMemory;
    }
    searchCacheMemory = parsed;
    return searchCacheMemory;
  } catch {
    searchCacheMemory = {};
    return searchCacheMemory;
  }
}

/** 整批匹配结束才落盘：大歌单上千次搜索只需一次 JSON.stringify，避免主线程反复序列化整个缓存 */
function flushStoredSearchCache() {
  if (!searchCacheDirty || !searchCacheMemory) return;
  try {
    localStorage.setItem(SEARCH_CACHE_KEY, JSON.stringify(searchCacheMemory));
    searchCacheDirty = false;
  } catch (error) {
    log.warn("[external-playlist] 全站搜索结果持久化缓存写入失败", error);
  }
}

function storeSearchCandidates(keyword: string, candidates: SongMatchCandidate[]) {
  try {
    const cache = readStoredSearchCache();
    const now = Date.now();
    for (const [key, entry] of Object.entries(cache)) {
      if (!entry || now - entry.fetchedAt > SEARCH_CACHE_TTL_MS) delete cache[key];
    }
    cache[keyword] = {
      fetchedAt: now,
      items: candidates.map(item => [
        item.aid ?? 0,
        item.bvid ?? "",
        item.title,
        item.artist ?? "",
        item.duration,
        item.play,
        item.typeid,
        item.cover,
      ]),
    };
    const entries = Object.entries(cache).sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
    while (entries.length > SEARCH_CACHE_MAX_ENTRIES) {
      const [oldestKey] = entries.shift() as [string, StoredSearchEntry];
      delete cache[oldestKey];
    }
    searchCacheDirty = true;
  } catch (error) {
    log.warn("[external-playlist] 全站搜索结果持久化缓存处理失败", error);
  }
}

function readStoredSearchCandidates(keyword: string): SongMatchCandidate[] | null {
  try {
    const cache = readStoredSearchCache();
    const entry = cache[keyword];
    if (!entry || !Array.isArray(entry.items)) return null;
    // 空结果不持久复用：服务端偶发降级返回空列表，缓存后会长时间误伤重试
    if (!entry.items.length) {
      delete cache[keyword];
      searchCacheDirty = true;
      return null;
    }
    if (Date.now() - entry.fetchedAt > SEARCH_CACHE_TTL_MS) return null;
    return entry.items.map(item => ({
      aid: item[0],
      bvid: item[1],
      title: item[2],
      artist: item[3],
      duration: item[4] ?? undefined,
      play: item[5] ?? undefined,
      typeid: item[6] ?? undefined,
      cover: item[7] ?? undefined,
    }));
  } catch {
    return null;
  }
}

function matchCacheKey(song: ExternalPlaylistItem): string {
  return `${normalizeTitle(song.title)}|${normalizeTitle(song.artist ?? "")}|${song.duration ?? ""}`;
}

function readStoredMatchCache(): StoredMatchCache {
  try {
    const raw = localStorage.getItem(MATCH_CACHE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredMatchCache;
    if (!parsed || typeof parsed !== "object") return {};
    return parsed;
  } catch {
    return {};
  }
}

function readCachedMatch(song: ExternalPlaylistItem, cache: StoredMatchCache): ExternalBestMatch | null {
  const entry = cache[matchCacheKey(song)];
  if (!entry || !entry.bvid) return null;
  if (Date.now() - entry.fetchedAt > MATCH_CACHE_TTL_MS) return null;
  return {
    candidate: {
      title: entry.title,
      artist: entry.author,
      bvid: entry.bvid,
      aid: entry.aid,
      duration: entry.duration,
      cover: entry.cover,
    },
    score: entry.score,
    titleScore: 1,
    artistHit: true,
    versionMatch: true,
    versionComplete: true,
    durationDiff: 0,
  };
}

function storeMatchCacheEntries(entries: Array<{ song: ExternalPlaylistItem; best: ExternalBestMatch }>): void {
  if (!entries.length) return;
  try {
    const cache = readStoredMatchCache();
    const now = Date.now();
    for (const [key, entry] of Object.entries(cache)) {
      if (!entry || now - entry.fetchedAt > MATCH_CACHE_TTL_MS) delete cache[key];
    }
    for (const { song, best } of entries) {
      const candidate = best.candidate;
      if (!candidate?.bvid || !candidate?.aid) continue;
      cache[matchCacheKey(song)] = {
        fetchedAt: now,
        score: Math.round(best.score * 100) / 100,
        bvid: candidate.bvid,
        aid: candidate.aid,
        title: candidate.title,
        author: candidate.artist ?? "",
        duration: candidate.duration,
        cover: candidate.cover,
      };
    }
    const sorted = Object.entries(cache).sort((a, b) => a[1].fetchedAt - b[1].fetchedAt);
    while (sorted.length > MATCH_CACHE_MAX_ENTRIES) {
      const [oldestKey] = sorted.shift() as [string, StoredMatchEntry];
      delete cache[oldestKey];
    }
    localStorage.setItem(MATCH_CACHE_KEY, JSON.stringify(cache));
  } catch (error) {
    log.warn("[external-playlist] 已匹配结果缓存写入失败", error);
  }
}

/** 用户从匹配结果中移除某首歌时，同时移除它的已确认缓存，避免下次导入再次复用 */
export function forgetCachedMatch(song: ExternalPlaylistItem): void {
  try {
    const cache = readStoredMatchCache();
    const key = matchCacheKey(song);
    if (cache[key]) {
      delete cache[key];
      localStorage.setItem(MATCH_CACHE_KEY, JSON.stringify(cache));
    }
  } catch (error) {
    log.warn("[external-playlist] 已匹配结果缓存删除失败", error);
  }
}

interface SearchMatcherOptions {
  page?: number;
  maxAttempts?: number;
  /** B 站搜索时长筛选：1 表示 10 分钟以内，用于过滤合集/演唱会等长视频 */
  duration?: 0 | 1 | 2 | 3 | 4;
  /** 用户请求停止：为 true 时中止限流冷却/退避等待 */
  shouldStop?: () => boolean;
}

/** 按关键词获取全站搜索候选索引：内存缓存 → 持久化缓存 → 请求 B 站搜索 */
async function getSearchMatcher(
  keyword: string,
  options: SearchMatcherOptions = {},
): Promise<{ matcher: CandidateMatcher; candidates: SongMatchCandidate[]; cached: boolean }> {
  const page = options.page ?? 1;
  const maxAttempts = options.maxAttempts ?? SEARCH_MAX_ATTEMPTS;
  const normalizedKeyword = normalizeSearchKeyword(keyword);
  const cacheKey = toSearchCacheKey(normalizedKeyword, page, options.duration);
  const memoryCached = searchMatcherCache.get(cacheKey);
  if (memoryCached) {
    return { matcher: memoryCached, candidates: memoryCached.candidates, cached: true };
  }

  const stored = readStoredSearchCandidates(cacheKey);
  if (stored) {
    const matcher = createCandidateMatcher(stored);
    cacheSearchMatcher(cacheKey, matcher);
    return { matcher, candidates: stored, cached: true };
  }

  const res = await runThrottledSearch(
    async () => {
      const response = await getWebInterfaceWbiSearchType<SearchVideoItem>(
        {
          keyword: normalizedKeyword,
          search_type: "video",
          page,
          page_size: SEARCH_RESULT_LIMIT,
          duration: options.duration,
        },
        { skipGeetest: true, skipCookie: true },
      );
      if (response?.code !== 0) {
        const message = `B 站搜索返回异常（${response?.code} ${response?.message ?? ""}）`.trim();
        if (isRateLimitCode(response?.code)) throw new RateLimitError(message);
        throw new Error(message);
      }
      const data = response?.data as unknown as { result?: unknown; v_voucher?: unknown } | undefined;
      if (!Array.isArray(data?.result)) {
        const riskControl = hasRiskControlVoucher(data);
        const message = `B 站搜索返回风控/异常数据（code ${response?.code}，v_voucher=${riskControl}）`;
        if (riskControl) throw new RateLimitError(message);
        throw new Error(message);
      }
      return response;
    },
    maxAttempts,
    options.shouldStop,
  );

  const candidates = toCandidatesFromSearchResults(res?.data?.result ?? []);
  const matcher = createCandidateMatcher(candidates);
  // 非空结果才进缓存；空结果本次仍可参与兜底，但不锁定后续查询
  if (candidates.length) {
    cacheSearchMatcher(cacheKey, matcher);
    storeSearchCandidates(cacheKey, candidates);
  }
  return { matcher, candidates, cached: false };
}

function isBetterBestMatch(
  first: ExternalBestMatch | null,
  second: ExternalBestMatch | null,
): ExternalBestMatch | null {
  if (!first) return second;
  if (!second) return first;
  if (Math.abs(second.score - first.score) > 0.001) return second.score > first.score ? second : first;
  if (second.artistHit !== first.artistHit) return second.artistHit ? second : first;
  const firstDiff = first.durationDiff ?? Number.POSITIVE_INFINITY;
  const secondDiff = second.durationDiff ?? Number.POSITIVE_INFINITY;
  if (secondDiff !== firstDiff) return secondDiff < firstDiff ? second : first;
  return first;
}

function isLowConfidence(best: ExternalBestMatch | null): boolean {
  if (!best) return true;
  if (!best.artistHit) return true;
  return best.score < CONFIDENT_MATCH_SCORE;
}

function shouldTryTitleFallback(song: ExternalPlaylistItem, best: ExternalBestMatch | null): boolean {
  if (!song.artist) return false;
  return isLowConfidence(best);
}

/** 翻译名兜底只在当前结果不能过线、或标题证据太弱时才值得多发一次请求（匹配已过线时不再补搜） */
function shouldTryTranslationFallback(best: ExternalBestMatch | null): boolean {
  if (!best) return true;
  return best.score < MATCH_SCORE_THRESHOLD || best.titleScore < MIN_TITLE_SCORE;
}

/** 已知歌曲时长在 10 分钟内时限定搜索结果也为 10 分钟内，过滤合集/演唱会/DJ Set 等长视频 */
function getSearchDurationFilter(duration?: number): 1 | undefined {
  return typeof duration === "number" && duration > 0 && duration <= 600 ? 1 : undefined;
}

/**
 * 单首歌曲的全站搜索匹配：
 * 有歌手信息时先用「歌名 主歌手」搜 50 条候选（更精准，常见情况一次命中），
 * 未达到高置信（歌手未命中/分数偏低）时再回退纯歌名搜索；仍不理想且有翻译名时，
 * 最后用「翻译名 主歌手」补搜一次（跨语言歌名兜底），取更优结果。
 */
async function searchAndMatchSong(
  song: ExternalPlaylistItem,
  shouldStop?: () => boolean,
): Promise<{ best: ExternalBestMatch | null; failed: boolean }> {
  const titleKeyword = normalizeSearchKeyword(buildExternalSearchKeyword(song));
  const artistKeyword = normalizeSearchKeyword(buildExternalSearchKeywordWithArtist(song));
  const translatedKeyword = normalizeSearchKeyword(buildExternalSearchKeywordWithTranslatedTitle(song));
  const hasArtistKeyword = Boolean(artistKeyword && artistKeyword !== titleKeyword);
  const primaryKeyword = hasArtistKeyword ? artistKeyword : titleKeyword;
  const fallbackKeyword = hasArtistKeyword ? titleKeyword : "";
  const duration = getSearchDurationFilter(song.duration);
  let best: ExternalBestMatch | null = null;
  let succeededCount = 0;
  let lastError: unknown;

  try {
    const { matcher } = await getSearchMatcher(primaryKeyword, { duration, shouldStop });
    succeededCount += 1;
    best = pickBestMatchFromMatcher(song, matcher);
  } catch (error) {
    lastError = error;
    log.warn(`[external-playlist] B 站${hasArtistKeyword ? "精准" : "全站"}搜索失败：${song.title}`, error);
  }
  if (shouldStop?.()) return { best, failed: false };

  if (succeededCount > 0 && fallbackKeyword && shouldTryTitleFallback(song, best)) {
    try {
      const { matcher } = await getSearchMatcher(fallbackKeyword, { duration, maxAttempts: 1, shouldStop });
      succeededCount += 1;
      const fallback = pickBestMatchFromMatcher(song, matcher);
      best = isBetterBestMatch(best, fallback);
    } catch (error) {
      lastError = error;
      log.warn(`[external-playlist] B 站歌名回退搜索失败：${song.title}`, error);
    }
    if (shouldStop?.()) return { best, failed: false };
  }

  if (
    succeededCount > 0 &&
    translatedKeyword &&
    translatedKeyword !== primaryKeyword &&
    translatedKeyword !== fallbackKeyword &&
    shouldTryTranslationFallback(best)
  ) {
    try {
      const { matcher } = await getSearchMatcher(translatedKeyword, { duration, maxAttempts: 1, shouldStop });
      succeededCount += 1;
      best = isBetterBestMatch(best, pickBestMatchFromMatcher(song, matcher));
    } catch (error) {
      lastError = error;
      log.warn(`[external-playlist] B 站翻译名兜底搜索失败：${song.title}`, error);
    }
    if (shouldStop?.()) return { best, failed: false };
  }

  return { best, failed: succeededCount === 0 && Boolean(lastError) };
}

interface ArtistGroupResult {
  groups: number;
  songs: number;
  hits: number;
  requests: number;
  aborted: boolean;
}

/** 最终接受门槛：总分达标且标题相似度不能太弱，避免歌手命中把「等晴天」这类弱标题抬过线 */
function isAcceptedMatch(best: ExternalBestMatch | null): best is ExternalBestMatch {
  return Boolean(best && best.score >= MATCH_SCORE_THRESHOLD && best.titleScore >= MIN_TITLE_SCORE);
}

/** 分组预搜索只接受高置信结果：精确歌名 + 歌手命中 + 目标版本齐全 + 时长贴合 */
function isGroupMatchAccepted(song: ExternalPlaylistItem, best: ExternalBestMatch | null): boolean {
  if (!best) return false;
  if (best.score < 0.9) return false;
  if (!best.artistHit || !best.versionMatch || !best.versionComplete) return false;
  if (best.titleScore < 0.98) return false;
  if (!song.duration || !best.candidate.duration) return false;
  const diff = Math.abs(song.duration - best.candidate.duration);
  return diff <= Math.max(10, song.duration * 0.05);
}

/**
 * 歌手分组预搜索：同一主歌手在待搜索列表里 >=5 首时，先搜歌手关键词（大组取 2 页），
 * 用候选池批量匹配这些歌；只接受高置信结果，其余仍走逐首搜索，避免分组降低准确率。
 */
async function prefetchArtistGroups(
  songs: ExternalPlaylistItem[],
  indexes: number[],
  results: Array<MatchResultItem | undefined>,
  onMatched: (index: number, best: ExternalBestMatch) => void,
  shouldStop?: () => boolean,
): Promise<ArtistGroupResult> {
  const groups = new Map<string, { artist: string; indexes: number[] }>();
  for (const index of indexes) {
    if (results[index]) continue;
    const song = songs[index];
    // 分组命中必须通过时长校验，没有时长的歌（手动输入）分组再多也接受不了，直接跳过省请求
    if (!song.duration) continue;
    const artist = getArtistGroupName(song.artist);
    const key = normalizeTitle(artist);
    if (!artist || key.length < 2 || GROUP_SEARCH_BLOCKLIST.has(key)) continue;
    const group = groups.get(key);
    if (group) group.indexes.push(index);
    else groups.set(key, { artist, indexes: [index] });
  }

  const eligible = [...groups.values()]
    .filter(group => group.indexes.length >= GROUP_SEARCH_MIN_SONGS)
    .sort((a, b) => b.indexes.length - a.indexes.length);
  const stats: ArtistGroupResult = { groups: eligible.length, songs: 0, hits: 0, requests: 0, aborted: false };
  if (!eligible.length) return stats;
  stats.songs = eligible.reduce((sum, group) => sum + group.indexes.length, 0);

  for (const group of eligible) {
    if (stats.aborted) break;
    if (shouldStop?.()) {
      stats.aborted = true;
      break;
    }
    const pageCount = group.indexes.length >= GROUP_SEARCH_SECOND_PAGE_SONGS ? 2 : 1;
    const candidates: SongMatchCandidate[] = [];
    const seenBvids = new Set<string>();
    let stopped = false;
    for (let page = 1; page <= pageCount; page += 1) {
      if (shouldStop?.()) {
        stats.aborted = true;
        stopped = true;
        break;
      }
      try {
        const response = await getSearchMatcher(group.artist, { page, maxAttempts: 1, shouldStop });
        stats.requests += 1;
        for (const candidate of response.candidates) {
          const key = candidate.bvid || `${candidate.aid}:${candidate.title}`;
          if (seenBvids.has(key)) continue;
          seenBvids.add(key);
          candidates.push(candidate);
        }
      } catch (error) {
        if (shouldStop?.()) {
          stats.aborted = true;
          stopped = true;
          break;
        }
        // 分组预搜索是可选的加速阶段，失败后直接回到逐首搜索，不把整批标记为搜索失败
        stats.aborted = true;
        log.warn(`[external-playlist] 歌手分组预搜索中断：${group.artist}`, error);
        break;
      }
    }

    if (stopped) break;

    if (!candidates.length) continue;
    const matcher = createCandidateMatcher(candidates);
    for (const index of group.indexes) {
      if (results[index]) continue;
      const song = songs[index];
      const best = pickBestMatchFromMatcher(song, matcher);
      if (!isGroupMatchAccepted(song, best) || !best) continue;
      onMatched(index, best);
      stats.hits += 1;
    }
  }

  if (stats.groups) {
    log.info(
      `[external-playlist] 歌手分组预搜索：${stats.groups} 组 / ${stats.songs} 首，命中 ${stats.hits} 首，请求 ${stats.requests} 次${
        stats.aborted ? "（限流中断，剩余走逐首搜索）" : ""
      }`,
    );
  }
  return stats;
}

/** 单首歌的匹配结果 */
export interface MatchResultItem {
  song: ExternalPlaylistItem;
  /** 匹配分数 */
  score: number;
  /** 是否匹配成功 */
  matched: boolean;
  /** 匹配来源：Rhea_music 投稿或 B 站全站搜索 */
  source: "rhea" | "season" | "bili-search" | null;
  /** 未匹配时：搜索请求失败（风控/网络），区别于真的「搜不到或分数低」 */
  searchFailed: boolean;
  /** 本地快速模式：还没做全站搜索，等待用户点击「全站搜索补全」 */
  pendingSearch?: boolean;
  /** B 站稿件 */
  bvid: string;
  aid: number;
  /** B 站稿件标题（已清洗 HTML 标签） */
  biliTitle: string;
  /** B 站投稿者 */
  biliAuthor: string;
  /** 匹配来源展示名（多源索引的源名，如「星光note」「WangYe推歌」） */
  sourceLabel?: string;
  /** B 站稿件封面图 URL */
  cover?: string;
  duration?: number;
}

export interface MatchExternalPlaylistResult {
  matched: MatchResultItem[];
  unmatched: MatchResultItem[];
}

export interface MatchExternalPlaylistOptions {
  /** 仅用本地索引（Rhea 投稿 + 高置信源）匹配，跳过全站搜索（快速模式） */
  localOnly?: boolean;
  /** 跳过本地索引，直接全站搜索（小歌单适用：几十首搜索很快且不易触发风控） */
  directSearch?: boolean;
  /** 只使用已缓存的本地主页索引（Rhea 主页投稿 + 高置信多源）做匹配，不发起全量拉取（小歌单主页缓存优先） */
  localCachedOnly?: boolean;
  /** 每首歌得出最终结论时回调（后台任务可据此逐首持久化匹配状态） */
  onResult?: (item: MatchResultItem, index: number) => void;
  /** 用户请求停止：为 true 时尽快中止搜索，返回已完成的部分结果 */
  shouldStop?: () => boolean;
}

/** 小于该数量的歌单直接全站搜索，不拉本地索引 */
export const DIRECT_SEARCH_PLAYLIST_LIMIT = 50;

/**
 * 匹配外部歌单中的全部歌曲：
 * 1. 用 Rhea_music 全量投稿缓存本地评分（无网络请求，缓存 7 天）
 * 2. 未命中的歌曲先按歌手分组预搜索（同歌手 >=5 首），再逐首走 B 站全站搜索
 *    （严格串行 + 0.6 秒间隔 + 412 长冷却重试；单次取 50 条候选，必要时补搜「歌名 歌手」）
 * 3. 仍低于阈值的歌曲进入未匹配列表（搜索请求失败的单独标记）
 * localOnly 为 true 时只做第 1 步，未命中的标记 pendingSearch 供用户按需触发全站搜索；
 * directSearch 为 true（且非 localOnly）时跳过第 1 步，全部直接全站搜索。
 */
export async function matchExternalPlaylist(
  songs: ExternalPlaylistItem[],
  onProgress?: (done: number, total: number) => void,
  options?: MatchExternalPlaylistOptions,
): Promise<MatchExternalPlaylistResult> {
  const total = songs.length;
  if (!total) return { matched: [], unmatched: [] };

  const results = new Array<MatchResultItem | undefined>(total);
  const localProbes = new Array<{ best: ExternalBestMatch | null; source: "rhea" | "season" | null }>(total);
  const matchCache = readStoredMatchCache();
  const cacheWrites: Array<{ song: ExternalPlaylistItem; best: ExternalBestMatch }> = [];
  let cacheHits = 0;
  let finished = 0;
  const report = () => onProgress?.(finished, total);
  const emitResult = (index: number) => {
    const result = results[index];
    if (result) options?.onResult?.(result, index);
  };
  const finishOne = (index: number) => {
    finished += 1;
    emitResult(index);
    report();
  };

  // 先查已确认匹配缓存（不依赖本地索引）：重复导入或歌单重叠时可直接跳过索引加载与全站搜索
  songs.forEach((song, index) => {
    const cached = readCachedMatch(song, matchCache);
    if (!cached) return;
    results[index] = buildResult(song, cached, true, "bili-search");
    cacheHits += 1;
    finished += 1;
  });
  if (cacheHits) {
    log.info(`[external-playlist] 已确认匹配缓存命中 ${cacheHits} 首，跳过索引加载与全站搜索`);
    report();
    songs.forEach((_, index) => {
      if (results[index]) emitResult(index);
    });
  }

  const directSearch = Boolean(options?.directSearch) && !options?.localOnly;
  const uncachedCount = songs.length - cacheHits;
  if (!directSearch && uncachedCount > 0) {
    // 阶段 1：Rhea 投稿缓存 + 高置信合集源本地评分（无请求，预先建好倒排索引避免 O(N×M) 全量打分）
    const localCachedOnly = Boolean(options?.localCachedOnly);
    const [rheaArchives, trustedCandidates] = await Promise.all([
      loadRheaArchives(localCachedOnly),
      loadTrustedSourceCandidates(undefined, { cachedOnly: localCachedOnly }),
    ]);
    const rheaCandidates = rheaArchives.map(toRheaCandidate);
    const rheaMatcher = rheaCandidates.length ? createCandidateMatcher(rheaCandidates) : null;
    const trustedMatcher = trustedCandidates.length ? createCandidateMatcher(trustedCandidates) : null;

    songs.forEach((song, index) => {
      if (results[index]) return;

      const rheaBest = rheaMatcher ? pickBestMatchFromMatcher(song, rheaMatcher) : null;
      const seasonBest = trustedMatcher ? pickBestMatchFromMatcher(song, trustedMatcher) : null;

      let best: ExternalBestMatch | null = null;
      let source: "rhea" | "season" | null = null;
      if (seasonBest && (!rheaBest || seasonBest.score >= rheaBest.score)) {
        best = seasonBest;
        source = "season";
      } else if (rheaBest) {
        best = rheaBest;
        source = "rhea";
      }

      localProbes[index] = { best, source };
      if (source && isAcceptedMatch(best)) {
        results[index] = buildResult(song, best, true, source);
        finished += 1;
        emitResult(index);
      }
    });
  }
  report();

  // 阶段 2：Rhea 未命中的歌曲逐一走全站搜索（快速模式则留作待搜索）
  const pendingIndexes = songs.map((_, index) => index).filter(index => !results[index]);
  if (options?.localOnly) {
    for (const index of pendingIndexes) {
      results[index] = buildResult(songs[index], localProbes[index]?.best ?? null, false, null, false, true);
      finished += 1;
      emitResult(index);
    }
    report();
  } else {
    // 阶段 2a：歌手分组预搜索（同一歌手 >=5 首时先搜歌手，再逐首补搜）
    await prefetchArtistGroups(
      songs,
      pendingIndexes,
      results,
      (index, best) => {
        const song = songs[index];
        results[index] = buildResult(song, best, true, "bili-search");
        cacheWrites.push({ song, best });
        finishOne(index);
      },
      options?.shouldStop,
    );

    // 阶段 2b：分组未命中的歌曲逐一走全站搜索（已请求停止则跳过，未处理歌曲留给后台流程兜底）
    if (!options?.shouldStop?.()) {
      const remainingIndexes = pendingIndexes.filter(index => !results[index]);
      await runBounded(
        remainingIndexes.map(index => async () => {
          if (options?.shouldStop?.()) return;
          const song = songs[index];
          const cached = readCachedMatch(song, matchCache);
          if (cached) {
            results[index] = buildResult(song, cached, true, "bili-search");
            cacheHits += 1;
            finishOne(index);
            return;
          }

          let probe: { best: ExternalBestMatch | null; failed: boolean };

          try {
            probe = await searchAndMatchSong(song, options?.shouldStop);
          } catch (error) {
            if (options?.shouldStop?.()) return;
            // 单首全站搜索失败（风控/网络）不中断整批匹配，标记为搜索失败
            log.warn(`[external-playlist] B 站全站搜索失败：${song.title}`, error);
            probe = { best: null, failed: true };
          }
          if (options?.shouldStop?.()) return;

          if (isAcceptedMatch(probe.best)) {
            results[index] = buildResult(song, probe.best, true, "bili-search");
            cacheWrites.push({ song, best: probe.best });
          } else {
            results[index] = buildResult(
              song,
              probe.best ?? localProbes[index]?.best ?? null,
              false,
              null,
              probe.failed,
            );
          }
          finishOne(index);
        }),
        SEARCH_CONCURRENCY,
      );
    }
    storeMatchCacheEntries(cacheWrites);
  }
  // 搜索缓存整批落盘一次（localOnly 没有搜索变更时内部直接返回）
  flushStoredSearchCache();

  const matched: MatchResultItem[] = [];
  const unmatched: MatchResultItem[] = [];
  for (const item of results) {
    if (!item) continue;
    (item.matched ? matched : unmatched).push(item);
  }

  if (cacheHits) {
    log.info(`[external-playlist] 本次匹配共复用已确认结果 ${cacheHits} 首`);
  }

  if (unmatched.length) {
    log.info(
      `[external-playlist] 未匹配 ${unmatched.length} 首（最多展示 20 条）：${unmatched
        .slice(0, 20)
        .map(item => `${item.song.title}（最佳候选「${item.biliTitle || "-"}」分数 ${item.score}）`)
        .join("；")}`,
    );
  }

  return { matched, unmatched };
}

function buildResult(
  song: ExternalPlaylistItem,
  best: ExternalBestMatch | null,
  matched: boolean,
  source: "rhea" | "season" | "bili-search" | null,
  searchFailed = false,
  pendingSearch = false,
): MatchResultItem {
  const candidate = best?.candidate;
  return {
    song,
    score: Math.round((best?.score ?? 0) * 100) / 100,
    matched,
    source: matched ? source : null,
    searchFailed,
    pendingSearch,
    bvid: candidate?.bvid ?? "",
    aid: candidate?.aid ?? 0,
    biliTitle: candidate?.title ?? "",
    biliAuthor: candidate?.artist ?? "",
    sourceLabel: matched ? candidate?.sourceLabel : undefined,
    cover: candidate?.cover,
    duration: candidate?.duration,
  };
}
