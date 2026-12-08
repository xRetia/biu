import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo, type WebPlayerParams } from "@/service/web-player";
import { StoreNameMap } from "@shared/store";

import {
  buildSearchQueries,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  type LyricsMatchHints,
  orderCandidates,
  rankCandidates,
  type ScoredCandidate,
  type SearchQuery,
} from "./lyric-match";

const timeTagPattern = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
const cjkPattern = /[\u2E80-\u9FFF\uF900-\uFAFF]/g;

export function serializeLrcToText(lines: LyricLine[]) {
  return lines
    .map(line => {
      const totalSeconds = line.time / 1000;
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = Math.floor(totalSeconds % 60);
      const millis = Math.floor(line.time % 1000);
      const tag = `[${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}]`;

      return `${tag}${line.text}`;
    })
    .join("\n");
}

/**
 * 歌词原文以汉字为主（中文歌）时跳过机器翻译，避免把歌词“翻译”成没意义的转述
 */
function isMostlyChinese(text: string) {
  const letters = text.replace(/\s/g, "");
  if (!letters) return false;
  const cjk = letters.match(cjkPattern)?.length ?? 0;

  return cjk / letters.length > 0.3;
}

/**
 * 歌词源没有自带翻译时，用 Bing 机器翻译兜底生成一行对一行的译文；
 * 失败或结果过少时返回空数组，不影响原歌词展示
 */
async function translateLyricLines(lines: LyricLine[]): Promise<LyricLine[]> {
  if (!lines.length || isMostlyChinese(lines.map(line => line.text).join(""))) return [];

  try {
    const translated = await window.electron.translateLyrics(lines.map(line => line.text));
    const result = lines
      .map((line, index) => ({ time: line.time, text: translated[index]?.trim() || "" }))
      .filter(line => line.text);

    // 超过一半行没拿到译文视为整体失败，避免展示残缺翻译
    return result.length >= Math.ceil(lines.length / 2) ? result : [];
  } catch (error) {
    console.warn("[lyrics] 机器翻译兜底失败：", error);

    return [];
  }
}

export function parseLrcToLines(raw?: string | null) {
  if (!raw) return [] as LyricLine[];

  const result: LyricLine[] = [];
  const lines = raw.split(/\r?\n/);

  for (const line of lines) {
    const text = line.replace(timeTagPattern, "").trim();
    if (!text) continue;

    let match: RegExpExecArray | null;
    timeTagPattern.lastIndex = 0;
    while ((match = timeTagPattern.exec(line)) !== null) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const millis = match[3] ? Number(match[3].padEnd(3, "0")) : 0;
      if (Number.isNaN(minutes) || Number.isNaN(seconds) || Number.isNaN(millis)) continue;
      const time = Math.max(0, minutes * 60 * 1000 + seconds * 1000 + millis);
      result.push({ time, text });
    }
  }

  return result.toSorted((a, b) => a.time - b.time);
}

function mapNeteaseCandidates(songs: NeteaseSong[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (songs ?? [])
    .filter((song): song is NeteaseSong & { id: number } => typeof song.id === "number")
    .map(song => ({
      artists: (song.artists ?? []).map(artist => artist.name).filter((name): name is string => Boolean(name)),
      duration: song.duration ? song.duration / 1000 : undefined,
      id: song.id,
      name: song.name ?? "",
      query: query.query,
      queryType: query.type,
      source: "netease" as const,
    }));
}

function mapLrclibCandidates(items: SearchSongByLrclibResponse[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (items ?? [])
    .filter(item => item.syncedLyrics?.trim())
    .map(item => ({
      artists: item.artistName ? [item.artistName] : [],
      duration: item.duration && item.duration > 0 ? item.duration : undefined,
      id: typeof item.id === "number" ? item.id : 0,
      lyrics: item.syncedLyrics?.trim() || "",
      name: item.trackName || item.name || "",
      query: query.query,
      queryType: query.type,
      source: "lrclib" as const,
    }));
}

async function searchNeteaseCandidates(queries: SearchQuery[]) {
  const candidates: LyricsCandidate[] = [];

  // 串行查询：避免同时请求多个关键词触发网易云风控/限流
  for (const query of queries) {
    try {
      const res = await window.electron.searchNeteaseSongs({
        s: query.query,
        type: 1,
        limit: 20,
        offset: 0,
      });
      candidates.push(...mapNeteaseCandidates(res?.result?.songs, query));
    } catch (error) {
      console.warn("[lyrics] 网易云搜索失败：", query.query, error);
    }
  }

  return dedupeCandidates(candidates);
}

async function searchLrclibCandidates(queries: SearchQuery[]) {
  const candidates: LyricsCandidate[] = [];

  // 串行查询：避免并发请求过多被限流
  for (const query of queries) {
    try {
      const res = await window.electron.searchLrclibLyrics({ q: query.query });
      candidates.push(...mapLrclibCandidates(res, query));
    } catch (error) {
      console.warn("[lyrics] LrcLib 搜索失败：", query.query, error);
    }
  }

  return dedupeCandidates(candidates);
}

interface ResolvedLyricText {
  lyrics: string;
  tLyrics: string;
}

async function resolveCandidateLyrics(candidate: LyricsCandidate): Promise<ResolvedLyricText | null> {
  if (candidate.source === "lrclib") {
    const lyrics = candidate.lyrics?.trim();

    return lyrics ? { lyrics, tLyrics: candidate.tLyrics?.trim() || "" } : null;
  }

  try {
    const res = await window.electron.getNeteaseLyrics({ id: candidate.id });
    const lyrics = res?.lrc?.lyric?.trim() || res?.klyric?.lyric?.trim() || "";
    if (!lyrics) return null;

    return { lyrics, tLyrics: res?.tlyric?.lyric?.trim() || "" };
  } catch (error) {
    console.warn("[lyrics] 获取网易云歌词失败：", candidate.name, error);

    return null;
  }
}

function logScoredCandidates(label: string, scored: ScoredCandidate[]) {
  if (!scored.length) {
    console.info(`[lyrics] ${label}：无歌名命中候选`);

    return;
  }

  console.info(
    `[lyrics] ${label} Top${Math.min(5, scored.length)}：`,
    scored.slice(0, 5).map(item => ({
      name: item.candidate.name,
      duration: item.candidate.duration,
      similarity: Number(item.nameSimilarity.toFixed(3)),
      durationDiff: item.durationDiff === undefined ? "-" : Number(item.durationDiff.toFixed(1)),
      artistMatch: item.artistMatch,
      versionMatch: item.versionMatch,
      query: item.candidate.query,
      queryType: item.candidate.queryType,
      source: item.candidate.source,
    })),
  );
}

interface PickedLyrics {
  candidate: LyricsCandidate;
  lyrics: ResolvedLyricText;
  parsed: LyricLine[];
  scored: ScoredCandidate;
}

async function pickFromCandidates(
  candidates: LyricsCandidate[],
  hints: LyricsMatchHints,
  label: string,
  isOriginal = false,
): Promise<PickedLyrics | null> {
  const ranked = rankCandidates(candidates, hints);
  logScoredCandidates(label, ranked);
  if (!ranked.length) return null;

  const ordered = orderCandidates(ranked, hints.duration);

  for (const scored of ordered) {
    const lyrics = await resolveCandidateLyrics(scored.candidate);
    if (!lyrics) continue;

    const parsed = parseLrcToLines(lyrics.lyrics);
    if (!parsed.length) continue;

    const reason = isOriginal
      ? "原始完整查询命中"
      : scored.durationDiff !== undefined && scored.durationDiff <= 30
        ? "时长最接近"
        : "歌名相似度";

    console.info("[lyrics] 最终选择：", {
      reason,
      name: scored.candidate.name,
      duration: scored.candidate.duration,
      targetDuration: hints.duration,
      durationDiff: scored.durationDiff,
      similarity: Number(scored.nameSimilarity.toFixed(3)),
      artistMatch: scored.artistMatch,
      versionMatch: scored.versionMatch,
      query: scored.candidate.query,
      queryType: scored.candidate.queryType,
      source: scored.candidate.source,
    });

    return { candidate: scored.candidate, lyrics, parsed, scored };
  }

  return null;
}

/**
 * 将原始 LRC 文本写入 LyricsCache（与手动搜索采用同一缓存结构）
 */
async function cacheLyrics(bvid: string, cid: string, lyrics: string, tLyrics?: string) {
  try {
    const store = await window.electron.getStore(StoreNameMap.LyricsCache);
    const key = `${bvid}-${cid}`;
    const prev = store?.[key] || {};
    await window.electron.setStore(StoreNameMap.LyricsCache, {
      ...(store || {}),
      [key]: { ...prev, lyrics, tLyrics },
    });
  } catch {
    // 缓存失败不阻塞
  }
}

export async function getLyricsByBili(params: WebPlayerParams) {
  const res = await getWebPlayerInfo(params);
  const subTitleUrl =
    res?.data?.subtitle?.subtitles?.[0]?.subtitle_url || res?.data?.subtitle?.subtitles?.[0]?.subtitle_url_v2;

  if (subTitleUrl) {
    const getLyricsRes = await getLyric(subTitleUrl);
    return (
      getLyricsRes?.body
        ?.map(item => {
          const raw = item.content ?? "";
          const cleaned = raw.replace(/^[♪♫]+|[♪♫]+$/g, "").trim();
          return {
            time: Math.max(0, Math.round((item.from ?? 0) * 1000)),
            text: cleaned,
          };
        })
        .filter(item => item.text)
        .toSorted((a, b) => a.time - b.time) ?? []
    );
  }

  return null;
}

/**
 * 自动搜索歌词的 fallback 链：
 * 1. B 站 CC 字幕
 * 2. 原始完整歌名（网易云 → LrcLib）
 * 3. 兜底 query（括号内歌名 / 主标题 / 去括号标题 / 主标题+歌手）
 *
 * 音乐平台候选先按歌名相似度 ≥ 0.8 过滤，取 Top5 后再按目标时长差选择；
 * 不按搜索接口返回顺序直接取第一个。
 */
export interface GetLyricsAutoOptions {
  /** 歌手 / UP 主名称，用于候选歌手匹配和 q4 查询词 */
  artist?: string;
  /** 歌词缓存 key 使用的 B 站稿件 bvid */
  bvid?: string;
  /** 歌词缓存 key 使用的 B 站分集 cid（string，区别于 params.cid） */
  cid?: string;
  /** 目标时长（秒） */
  duration?: number;
  /** 歌曲标题，q0 原始完整标题即取自这里 */
  keyword: string;
  /** 传给 B 站播放器接口的参数；其中 params.cid 是 number */
  params: WebPlayerParams;
}

export interface GetLyricsAutoResult {
  lyrics: LyricLine[];
  tLyrics: LyricLine[];
}

/**
 * 统一出口：原文 + 自带译文；无自带译文时走 Bing 机器翻译兜底，并回写缓存
 */
async function finalizeLyrics(
  branch: { lyrics: LyricLine[]; rawLyrics: string; tLyricsRaw: string } | null,
  cacheKey: { bvid?: string; cid?: string },
): Promise<GetLyricsAutoResult | null> {
  if (!branch?.lyrics.length) return null;

  let tLyrics = parseLrcToLines(branch.tLyricsRaw);
  if (!tLyrics.length) tLyrics = await translateLyricLines(branch.lyrics);

  if (cacheKey.bvid && cacheKey.cid) {
    await cacheLyrics(cacheKey.bvid, cacheKey.cid, branch.rawLyrics, serializeLrcToText(tLyrics));
  }

  return { lyrics: branch.lyrics, tLyrics };
}

export async function getLyricsAuto({
  params,
  keyword,
  bvid,
  cid,
  duration,
  artist,
}: GetLyricsAutoOptions): Promise<GetLyricsAutoResult | null> {
  const title = keyword?.trim();
  if (!title) return null;

  const hints: LyricsMatchHints = { artist, duration, title };
  const queries = buildSearchQueries(title, artist);
  const originalQuery = queries.find(query => query.type === "original");
  const fallbackQueries = queries.filter(query => query.type !== "original");

  console.info("[lyrics] 原始查询：", title);
  console.info("[lyrics] 核心歌名：", extractCoreTitle(title));
  console.info("[lyrics] 命中标签：", getMatchedTags(title));
  console.info(
    "[lyrics] 兜底查询：",
    fallbackQueries.map(query => `${query.type}:${query.query}`),
  );

  // 1. B 站字幕：接口异常不能阻断后面的平台兜底
  try {
    const biliResult = await getLyricsByBili(params);
    if (biliResult?.length) {
      const tLyrics = await translateLyricLines(biliResult);

      return { lyrics: biliResult, tLyrics };
    }
  } catch (error) {
    console.warn("[lyrics] B 站字幕获取失败，尝试音乐平台兜底", error);
  }

  // 2. 原始完整歌名：q0 高置信结果优先，先网易云再 LrcLib
  if (originalQuery) {
    const neteaseOriginal = await pickFromCandidates(
      await searchNeteaseCandidates([originalQuery]),
      hints,
      "原始查询-网易云",
      true,
    );
    if (neteaseOriginal) {
      return finalizeLyrics(
        {
          lyrics: neteaseOriginal.parsed,
          rawLyrics: neteaseOriginal.lyrics.lyrics,
          tLyricsRaw: neteaseOriginal.lyrics.tLyrics,
        },
        { bvid, cid },
      );
    }

    const lrclibOriginal = await pickFromCandidates(
      await searchLrclibCandidates([originalQuery]),
      hints,
      "原始查询-LrcLib",
      true,
    );
    if (lrclibOriginal) {
      return finalizeLyrics(
        {
          lyrics: lrclibOriginal.parsed,
          rawLyrics: lrclibOriginal.lyrics.lyrics,
          tLyricsRaw: lrclibOriginal.lyrics.tLyrics,
        },
        { bvid, cid },
      );
    }
  }

  // 3. 兜底 query：合并网易云 + LrcLib 结果，去重后统一按歌名命中 + 分数选择
  if (fallbackQueries.length) {
    const neteaseCandidates = await searchNeteaseCandidates(fallbackQueries);
    const lrclibCandidates = await searchLrclibCandidates(fallbackQueries);
    const merged = dedupeCandidates([...neteaseCandidates, ...lrclibCandidates]);
    const fallbackResult = await pickFromCandidates(merged, hints, "兜底查询");

    if (fallbackResult) {
      return finalizeLyrics(
        {
          lyrics: fallbackResult.parsed,
          rawLyrics: fallbackResult.lyrics.lyrics,
          tLyricsRaw: fallbackResult.lyrics.tLyrics,
        },
        { bvid, cid },
      );
    }
  }

  console.info("[lyrics] 所有歌词源均未命中：", title);

  return null;
}
