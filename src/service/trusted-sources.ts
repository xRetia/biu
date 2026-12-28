/** 本地高置信多源索引：从指定合集 / 系列拉取曲目并本地缓存，匹配时本地评分，避免全站搜索风控 */
import type { SongMatchCandidate } from "@/common/utils/external-match";

import log from "@/common/utils/log";
import { stripHtml } from "@/common/utils/str";
import { getSeriesArchives } from "@/service/series-archives";
import { getUserVideoArchivesList } from "@/service/user-video-archives-list";

export type TrustedSourceEntry =
  | { type: "season"; id: number; label: string; keywords?: readonly string[] }
  | { type: "series"; id: number; mid: number; label: string; keywords?: readonly string[] };

/**
 * 精选的高置信源（按实测标题质量挑选，只走合集/系列接口避开空间投稿接口风控）：
 * 已剔除：awa屿不白合集（「の小曲」梗标签噪音）、安非思泊（演唱会/DJ Set 整场）、
 * 洛天依（演唱会/生日会整场）、Yuki 循环歌单（单曲循环 20 分钟版本）、DECO27（无公开合集）。
 */
const TRUSTED_SOURCES: readonly TrustedSourceEntry[] = [
  // 苏维埃冰棺中的伊利亚 · 合集【术力口】音乐/二创/同人（用户指定关键词）
  { type: "season", id: 2948816, label: "伊利亚合集", keywords: ["中译版", "中字", "授权代发"] },
  // 星光note：日语 / 英语歌曲合集（歌名在《》里，时长正常）
  { type: "season", id: 649405, label: "星光note" },
  { type: "season", id: 672537, label: "星光note" },
  // -WangYe-：珍品系列推歌 / 观众点歌（「歌手 - 歌名」格式）
  { type: "season", id: 4300811, label: "WangYe推歌" },
  { type: "season", id: 4041934, label: "WangYe推歌" },
  // 点缀星空：老曲新译合集（纯歌名标题，干净）
  { type: "season", id: 7487572, label: "点缀星空" },
  // 柿崎ユウタ：VOCALOID 与 selfcover（「歌名 - 歌姬」）
  { type: "season", id: 8638116, label: "柿崎ユウタ" },
  { type: "season", id: 8639830, label: "柿崎ユウタ" },
  // Yuki_可依：只保留时长正常的「Yuki的宝藏箱」（剔除单曲循环的「循环歌单」）
  { type: "season", id: 8775053, label: "Yuki宝藏箱" },
  // ProjectMili：Mili点心盒（中文译名 + 英文原名）
  { type: "season", id: 34368, label: "Mili点心盒" },
  // 柳明音：动画 MV 与音乐 MV
  { type: "season", id: 3654466, label: "柳明音" },
  { type: "season", id: 2278669, label: "柳明音" },
  // JVC_Music：精选 9 个歌手 MV 合集
  { type: "season", id: 1847399, label: "JVC_Music" },
  { type: "season", id: 6358343, label: "JVC_Music" },
  { type: "season", id: 1410727, label: "JVC_Music" },
  { type: "season", id: 6711118, label: "JVC_Music" },
  { type: "season", id: 2246573, label: "JVC_Music" },
  { type: "season", id: 6283923, label: "JVC_Music" },
  { type: "season", id: 7761443, label: "JVC_Music" },
  { type: "season", id: 1389790, label: "JVC_Music" },
  { type: "season", id: 2053376, label: "JVC_Music" },
  // 初音未来_Crypton：KARENT 特辑与デジスタ（系列，原创曲）
  { type: "series", id: 1213059, mid: 399918500, label: "初音未来特辑" },
  { type: "series", id: 2071348, mid: 399918500, label: "初音未来特辑" },
];

const CACHE_KEY = "external-playlist:trusted-sources:v2";
const FULL_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PARTIAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const REQUEST_INTERVAL_MS = 300;
const MAX_SERIES_PAGES = 10;

interface CachedSourceItem {
  title: string;
  bvid: string;
  aid: number;
  duration?: number;
  cover?: string;
  label: string;
}

interface TrustedSourcesCache {
  fetchedAt: number;
  complete: boolean;
  items: CachedSourceItem[];
}

interface RawItem {
  title: string;
  bvid: string;
  aid: number;
  duration?: number;
  cover?: string;
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 按源配置的关键词过滤标题；未配置关键词则不过滤 */
export function filterSourceTitles(items: RawItem[], keywords?: readonly string[]): RawItem[] {
  if (!keywords?.length) return items;
  return items.filter(item => item.title && keywords.some(keyword => item.title.includes(keyword)));
}

async function fetchSeasonItems(entry: Extract<TrustedSourceEntry, { type: "season" }>): Promise<RawItem[]> {
  const all: RawItem[] = [];
  const seenBvid = new Set<string>();
  let total = 0;

  for (let page = 1; page <= MAX_SERIES_PAGES; page += 1) {
    if (page > 1) await sleep(REQUEST_INTERVAL_MS);

    const res = await getUserVideoArchivesList(
      { season_id: entry.id, ps: 30, pn: page, web_location: "333.1392" },
      { skipGeetest: true },
    );
    if (res?.code !== 0) {
      throw new Error(`合集 ${entry.id} 接口返回异常（code ${res?.code}）`);
    }

    total = res?.data?.info?.media_count ?? total;
    const list = res?.data?.medias ?? [];
    if (!list.length) break;

    for (const item of list) {
      if (!item?.bvid || seenBvid.has(item.bvid) || !item.title) continue;
      seenBvid.add(item.bvid);
      all.push({
        title: stripHtml(item.title),
        bvid: item.bvid,
        aid: item.id,
        duration: item.duration,
        cover: item.cover,
      });
    }

    if (total && all.length >= total) break;
  }

  return filterSourceTitles(all, entry.keywords);
}

async function fetchSeriesItems(entry: Extract<TrustedSourceEntry, { type: "series" }>): Promise<RawItem[]> {
  const all: RawItem[] = [];
  const seenBvid = new Set<string>();
  let total = 0;

  for (let page = 1; page <= MAX_SERIES_PAGES; page += 1) {
    if (page > 1) await sleep(REQUEST_INTERVAL_MS);

    const res = await getSeriesArchives(
      { mid: entry.mid, series_id: entry.id, ps: 30, pn: page },
      { skipGeetest: true },
    );
    if (res?.code !== 0) {
      throw new Error(`系列 ${entry.id} 接口返回异常（code ${res?.code}）`);
    }

    total = res?.data?.page?.total ?? total;
    const list = res?.data?.archives ?? [];
    if (!list.length) break;

    for (const item of list) {
      if (!item?.bvid || seenBvid.has(item.bvid) || !item.title) continue;
      seenBvid.add(item.bvid);
      all.push({
        title: stripHtml(item.title),
        bvid: item.bvid,
        aid: item.aid,
        duration: item.duration,
        cover: item.pic,
      });
    }

    if (total && all.length >= total) break;
  }

  return filterSourceTitles(all, entry.keywords);
}

function readCache(): { items: CachedSourceItem[]; valid: boolean } | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TrustedSourcesCache>;
    if (!Array.isArray(parsed.items) || !parsed.items.length) return null;
    if (typeof parsed.fetchedAt !== "number") return null;
    const ttl = parsed.complete ? FULL_CACHE_TTL_MS : PARTIAL_CACHE_TTL_MS;
    if (Date.now() - parsed.fetchedAt > ttl) return { items: parsed.items, valid: false };
    return { items: parsed.items, valid: true };
  } catch {
    return null;
  }
}

function writeCache(items: CachedSourceItem[], complete: boolean) {
  try {
    localStorage.setItem(
      CACHE_KEY,
      JSON.stringify({ fetchedAt: Date.now(), complete, items } satisfies TrustedSourcesCache),
    );
  } catch (error) {
    log.warn("[external-playlist] 高置信多源缓存写入失败（可能超出 localStorage 容量）", error);
  }
}

/** 当前是否有可用的高置信多源主页/合集缓存（不发网络请求） */
export function hasValidTrustedSourceCache(): boolean {
  return Boolean(readCache()?.valid);
}

async function loadSourceCandidates(
  sources: readonly TrustedSourceEntry[],
  cachedOnly = false,
): Promise<SongMatchCandidate[]> {
  const useDefaultSources = sources === TRUSTED_SOURCES;
  if (useDefaultSources) {
    const cache = readCache();
    if (cache?.valid) {
      log.info(`[external-playlist] 高置信多源使用本地缓存，共 ${cache.items.length} 条候选`);
      return cache.items.map(item => toCandidate(item));
    }
    if (cachedOnly) {
      log.info("[external-playlist] 本次只允许使用高置信多源缓存，当前无有效缓存，跳过全量拉取");
      return [];
    }
  }
  if (cachedOnly) return [];

  const items: CachedSourceItem[] = [];
  let failedSources = 0;
  const seen = new Set<string>();

  for (let index = 0; index < sources.length; index += 1) {
    const entry = sources[index];
    if (index > 0) await sleep(REQUEST_INTERVAL_MS);

    try {
      const list = entry.type === "season" ? await fetchSeasonItems(entry) : await fetchSeriesItems(entry);
      let added = 0;
      for (const item of list) {
        if (!item.title || !item.bvid) continue;
        const key = `${item.bvid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ ...item, label: entry.label });
        added += 1;
      }
      log.info(`[external-playlist] 高置信源「${entry.label}」拉取 ${list.length} 条（去重后新增 ${added}）`);
    } catch (error) {
      failedSources += 1;
      log.warn(`[external-playlist] 高置信源「${entry.label}」拉取失败，继续其他源`, error);
    }
  }

  if (useDefaultSources && items.length) {
    writeCache(items, failedSources === 0);
  }

  if (useDefaultSources) {
    log.info(
      `[external-playlist] 高置信多源候选共 ${items.length} 条（失败源 ${failedSources} 个，${failedSources === 0 ? "缓存 7 天" : "部分成功缓存 1 天"}）`,
    );
  }
  return items.map(item => toCandidate(item));
}

function toCandidate(item: CachedSourceItem): SongMatchCandidate {
  return {
    title: item.title,
    bvid: item.bvid,
    aid: item.aid,
    duration: item.duration,
    cover: item.cover,
    trusted: true,
    sourceLabel: item.label,
  };
}

/** 加载高置信多源候选（默认列表带本地缓存；传入自定义列表时不读缓存，便于测试） */
export async function loadTrustedSourceCandidates(
  sources: readonly TrustedSourceEntry[] = TRUSTED_SOURCES,
  options?: { cachedOnly?: boolean },
): Promise<SongMatchCandidate[]> {
  return loadSourceCandidates(sources, options?.cachedOnly);
}
