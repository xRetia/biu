import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo, type WebPlayerParams } from "@/service/web-player";
import { StoreNameMap } from "@shared/store";

import {
  buildSearchQueries,
  compareBySelection,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  type LyricsMatchHints,
  MAX_DURATION_DIFF,
  orderCandidates,
  rankCandidates,
  rankFallbackCandidates,
  type ScoredCandidate,
  type SearchQuery,
  stageOfQuery,
} from "./lyric-match";
import { getSubtitleTrackUrl, pickAutoSubtitleTrack } from "./subtitle-tracks";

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

/** 音乐占位内容（时长）最多允许占 40%，超过就判定为 AI 生成的空字幕 */
const BILI_MUSIC_RATIO_LIMIT = 0.4;

/**
 * 音乐占位文本：AI 字幕在纯音乐段会写一个「音乐」词，语言跟随自动翻译结果。
 * B 站 AI 字幕默认翻成中文，但不是每首都翻；实测仍会遇到英文 Music / BGM，
 * 以及日语歌的 音楽。这里按「去掉标点后整段等于占位词」匹配，覆盖常见语言。
 *
 * 注意：比较前会去掉重音符号（música → musica）并转小写，所以集合里只放去重音形式。
 */
const MUSIC_PLACEHOLDER_WORDS = new Set([
  // 简体中文
  "音乐",
  "纯音乐",
  "轻音乐",
  "背景音乐",
  "插曲",
  "间奏",
  // 繁体中文
  "音樂",
  "純音樂",
  "輕音樂",
  "背景音樂",
  "間奏",
  // 日文
  "音楽",
  "純音楽",
  "ミュージック",
  "インストゥルメンタル",
  "インスト",
  // 韩文
  "음악",
  "배경음악",
  "간주",
  // 英文（多词形式在去标点后会连在一起）
  "music",
  "bgm",
  "instrumental",
  "backgroundmusic",
  "instrumentalmusic",
  "soundtrack",
  "ost",
  // 法语 / 德语 / 西班牙语 / 意大利语 / 葡萄牙语 / 荷兰语 / 俄语
  "musique",
  "musik",
  "musica",
  "muziek",
  "muzica",
  "музыка",
  // 越南语 / 泰语 / 印尼语
  "nhac",
  "nhacnen",
  "เพลง",
  // 「没有歌词」类占位：整行只有这些词时同样不算歌词
  "无歌词",
  "無歌詞",
  "暂无歌词",
  "暫無歌詞",
  "没有歌词",
  "沒有歌詞",
  "没有填词",
  "沒有填詞",
  "无填词",
  "無填詞",
  "nolyrics",
  "withoutlyrics",
]);

/** 去掉重音符号（música → musica），避免同一语言不同拼写漏判 */
function stripDiacritics(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "");
}

/**
 * 纯音乐整句说明：B 站 AI 字幕在整首歌没有词时，往往不是只写一个「音乐」，
 * 而是写一整句「此歌曲为没有填词的纯音乐，请您欣赏」这类说明。
 *
 * 判定方式是「同时含主体词和说明性标记」而不是整句相等，避免被标点、语气词、
 * 自动翻译的细微差异漏掉。
 *
 * 不用「为 / 是」这类系动词做标记：「纯音乐是我的最爱」也是正常歌词，会误判。
 */
const MUSIC_STATEMENT_SUBJECTS = [
  "纯音乐",
  "純音樂",
  "纯音楽",
  "instrumental",
  "轻音乐",
  "輕音樂",
  "背景音乐",
  "背景音樂",
  "无歌词",
  "無歌詞",
  "暂无歌词",
  "暫無歌詞",
  "没有歌词",
  "沒有歌詞",
  "没有填词",
  "沒有填詞",
  "无填词",
  "無填詞",
  "no lyrics",
  "without lyrics",
];

/** 说明性标记：出现任意一个才认为这句在描述「这首歌没有词」 */
const MUSIC_STATEMENT_MARKERS = [
  "欣赏",
  "欣賞",
  "填词",
  "填詞",
  "歌词",
  "歌詞",
  "视频",
  "視頻",
  "歌曲",
  "此曲",
  "本曲",
  "这首歌",
  "這首歌",
  "以下",
  "enjoy",
  "please",
];

/** 一句里是否只有占位词（允许占位词重复、多个占位词拼接，如「音乐 Music」「BGM：音乐」） */
function isPlaceholderWordRun(core: string) {
  if (!core) return true;

  // 占位词集合里英文都是小写，拼接比较前统一转小写（同时去掉重音，兼容 Música 这类写法）
  const normalized = stripDiacritics(core).toLowerCase();
  if (MUSIC_PLACEHOLDER_WORDS.has(core) || MUSIC_PLACEHOLDER_WORDS.has(normalized)) return true;

  // 逐词剥掉已知占位词，全部剥空即视为纯占位内容
  let rest = normalized;
  const words = [...MUSIC_PLACEHOLDER_WORDS].toSorted((a, b) => b.length - a.length);
  let stripped = true;
  while (rest && stripped) {
    stripped = false;
    for (const word of words) {
      if (word && rest.startsWith(word)) {
        rest = rest.slice(word.length);
        stripped = true;
        break;
      }
    }
  }

  return rest.length === 0;
}

/** 是否是纯音乐整句说明 */
function isMusicStatement(text: string) {
  const lower = stripDiacritics(text).toLowerCase();
  const hasSubject = MUSIC_STATEMENT_SUBJECTS.some(word => lower.includes(stripDiacritics(word).toLowerCase()));
  if (!hasSubject) return false;

  return MUSIC_STATEMENT_MARKERS.some(word => lower.includes(stripDiacritics(word).toLowerCase()));
}

export interface BiliSubtitleLine {
  content?: string;
  from?: number;
  to?: number;
}

/**
 * 音乐符号：♪ ♫ ♬ ♩ 🎵 🎶 🎼 等。
 * 单独列出来是为了可读性；后面的 `\p{S}` 其实已经能剥掉全部 Unicode 符号，
 * 包括 ♭ ♯ 𝄞 这类不常用的谱号。
 */
const MUSIC_SYMBOL_PATTERN = /[♪♫♬♩🎵🎶🎼♭♯𝄞𝄢]/gu;

/** 去掉括号、标点、空白和音乐符号，只留实际文字 */
function getTextCore(text?: string) {
  return (text ?? "").replace(MUSIC_SYMBOL_PATTERN, "").replace(/[\s\p{P}\p{S}]/gu, "");
}

/**
 * 一段字幕是否算音乐占位：
 * - 核心文字为空（只有符号/标点）
 * - 整行只是占位词或占位词拼接（`音乐`、`[Music]`、`音乐 Music`、`BGM：音乐`）
 * - 整行是纯音乐说明句（`此歌曲为没有填词的纯音乐，请您欣赏`）
 */
function isMusicLine(line: BiliSubtitleLine) {
  const core = getTextCore(line.content);
  if (!core) return true;

  if (isPlaceholderWordRun(core)) return true;

  return isMusicStatement(core);
}

/** 一段字幕的时长（秒）；缺失或非法时按 0 处理 */
function getLineDuration(line: BiliSubtitleLine) {
  const from = typeof line.from === "number" ? line.from : 0;
  const to = typeof line.to === "number" ? line.to : from;

  return Math.max(0, to - from);
}

/**
 * B 站 AI 字幕里音乐占位内容的比例，按**时长**计算。
 * 用时长而不是字数：AI 字幕的「音乐」往往一条就覆盖几十秒，
 * 按字数算会被一句长歌词稀释掉。
 *
 * 缺时间戳或 from === to 的行时长为 0，无法直接计入时长统计。
 * 这类行按「平均行时长」折算补进去，避免它们完全消失：
 * 否则「整段都是音乐但都没有时间戳」会算成 0%，漏判。
 */
export function getBiliMusicRatio(body: BiliSubtitleLine[] | undefined) {
  const lines = body ?? [];
  let total = 0;
  let music = 0;
  let timedCount = 0;
  let untimedCount = 0;
  let untimedMusicCount = 0;

  for (const line of lines) {
    const duration = getLineDuration(line);

    if (duration <= 0) {
      untimedCount += 1;
      if (isMusicLine(line)) untimedMusicCount += 1;

      continue;
    }

    timedCount += 1;
    total += duration;
    if (isMusicLine(line)) music += duration;
  }

  if (!timedCount) {
    // 一条可用时长都没有：只能按行数判断
    return untimedCount ? untimedMusicCount / untimedCount : 0;
  }

  // 没有时长的行按平均行时长折算，等权参与比例
  const averageDuration = total / timedCount;
  const effectiveTotal = total + untimedCount * averageDuration;
  const effectiveMusic = music + untimedMusicCount * averageDuration;

  return effectiveTotal ? effectiveMusic / effectiveTotal : 0;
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
      aliases: [
        ...new Set(
          [...(song.alias ?? []), ...(song.transNames ?? [])]
            .flatMap(name => (name ?? "").split(/[/／;；|｜]/))
            .map(name => name.trim())
            .filter((name): name is string => Boolean(name)),
        ),
      ],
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

/**
 * 搜索接口的并发上限。
 * 单首歌最多产出 5 个兜底查询，上限设 5 可让一个任务内的请求全部并行完成。
 * 不再调高的原因：快速切歌时多个任务会同时发请求，5 已经是叠加后的安全水位。
 */
const SEARCH_CONCURRENCY = 5;

/** 按并发上限依次执行，结果顺序与输入一致 */
async function mapWithConcurrency<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const worker = async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(items[index]);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));

  return results;
}

/**
 * 网易云搜索：按 SEARCH_CONCURRENCY 并发执行。
 * 实测 4 个关键词串行约 625ms、并行约 170ms。
 */
async function searchNeteaseCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await window.electron.searchNeteaseSongs({
        s: query.query,
        type: 1,
        limit: 20,
        offset: 0,
      });

      return mapNeteaseCandidates(res?.result?.songs, query);
    } catch (error) {
      console.warn("[lyrics] 网易云搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
}

/** LrcLib 单次请求超时：它常年 600~1100ms，偶发卡到 10 秒，超时直接放弃 */
const LRCLIB_TIMEOUT_MS = 3000;

const TIMEOUT = Symbol("timeout");

/**
 * 给 promise 加超时。
 * 超时返回 TIMEOUT 哨兵，网络失败仍然 reject —— 否则调用方无法区分
 * 「超时」和「请求出错」，日志会把两者都打成超时。
 */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise<T | typeof TIMEOUT>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(TIMEOUT);
    }, ms);

    promise
      .then(value => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      })
      .catch(error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
  });
}

/**
 * LrcLib 搜索：限制并发执行，每个请求带超时。
 * 单次约 1.4s（比网易云慢 6 倍），串行 4 次要 2s，限并发后仍明显更快；
 * 与网易云共用并发上限，避免同时向两个外部服务各打一把请求。
 */
async function searchLrclibCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await withTimeout(window.electron.searchLrclibLyrics({ q: query.query }), LRCLIB_TIMEOUT_MS);
      if (res === TIMEOUT) {
        console.warn("[lyrics] LrcLib 超时，跳过：", query.query);

        return [];
      }
      if (!res) {
        console.warn("[lyrics] LrcLib 无结果：", query.query);

        return [];
      }

      return mapLrclibCandidates(res, query);
    } catch (error) {
      console.warn("[lyrics] LrcLib 搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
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

/** 拉歌词缓存的 key：与 dedupeCandidates 保持同一套身份，避免重复请求 */
function getResolveCacheKey(candidate: LyricsCandidate) {
  if (candidate.id > 0) return `${candidate.source}:${candidate.id}`;

  return `${candidate.source}:${candidate.name}:${candidate.artists.join("/")}:${candidate.duration ?? ""}`;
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
      hits: item.hitCount,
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

/**
 * 低置信兜底最多尝试的候选数：每个候选都要拉一次歌词，
 * 3 个足够覆盖「最高置信那首没有歌词」的情况，又不至于把请求拖长。
 */
const FALLBACK_ATTEMPTS = 3;

/** 署名行：网易云的纯音乐条目常返回「作词/作曲/编曲」+「纯音乐，请欣赏」 */
const CREDIT_LINE_PATTERN =
  /^\s*(作词|作曲|编曲|制作人|混音|母带|曲|词|演唱|歌手|出品|监制|策划|录音|和声|吉他|贝斯|鼓|键盘|弦乐|配唱|发行|版权|OP|SP)\s*[:：]/i;

/**
 * 判断一份「歌词」是不是纯音乐占位/只有署名：
 * 这类内容不能被当成歌词缓存下来，否则每次播放都显示几行制作人员名单。
 */
function isPlaceholderLyrics(lines: LyricLine[]) {
  if (!lines.length) return true;

  const joined = lines.map(line => line.text).join("\n");
  if (/纯音乐[，,、\s]*请(?:您)?欣赏/.test(joined)) return true;
  if (/没有填词的纯音乐/.test(joined)) return true;

  return lines.every(line => CREDIT_LINE_PATTERN.test(line.text));
}

interface ResolvedPick {
  /** 整份歌词只是署名 /「纯音乐，请欣赏」占位内容 */
  isPlaceholder: boolean;
  lyrics: ResolvedLyricText;
  parsed: LyricLine[];
}

/**
 * 拉取一个候选的歌词并解析成行；失败或解析不出歌词行时返回 null。
 * `resolveCache` 复用同一首歌已拉取过的结果，避免重复请求。
 */
async function resolvePickedLyrics(
  scored: ScoredCandidate,
  resolveCache?: Map<string, ResolvedLyricText | null>,
): Promise<ResolvedPick | null> {
  const cacheKey = getResolveCacheKey(scored.candidate);
  let lyrics: ResolvedLyricText | null;

  if (resolveCache?.has(cacheKey)) {
    lyrics = resolveCache.get(cacheKey) ?? null;
  } else {
    lyrics = await resolveCandidateLyrics(scored.candidate);
    resolveCache?.set(cacheKey, lyrics);
  }

  if (!lyrics) return null;

  const parsed = parseLrcToLines(lyrics.lyrics);
  if (!parsed.length) return null;

  return { isPlaceholder: isPlaceholderLyrics(parsed), lyrics, parsed };
}

/**
 * 从单个搜索阶段的候选里挑一首。
 * 歌名命中（相似度 ≥ 0.8）的候选中取前 5，再按时长最接近（≤ 15 秒）选择，
 * 第一个能拉到歌词的就返回；都没有则返回 null，交给下一个阶段。
 *
 * `resolveCache` 复用同一首歌已拉取过的歌词，避免「网易云先选一次、合并后再选一次」
 * 对同一批候选重复请求。
 */
async function pickFromStage(
  candidates: LyricsCandidate[],
  hints: LyricsMatchHints,
  label: string,
  isStageOriginal = false,
  resolveCache?: Map<string, ResolvedLyricText | null>,
  placeholders?: PickedLyrics[],
): Promise<PickedLyrics | null> {
  const ranked = rankCandidates(candidates, hints);
  logScoredCandidates(label, ranked);
  if (!ranked.length) return null;

  const ordered = orderCandidates(ranked, hints.duration);

  for (const scored of ordered) {
    const resolved = await resolvePickedLyrics(scored, resolveCache);
    if (!resolved) continue;

    // 只有署名 /「纯音乐，请欣赏」的占位歌词：这里先跳过，继续找有没有带真正歌词的候选；
    // 同时记下来，全部阶段都没拿到正常歌词时取置信度最高的一份兜底展示（用户还想看到作者等信息）
    if (resolved.isPlaceholder) {
      placeholders?.push({ candidate: scored.candidate, lyrics: resolved.lyrics, parsed: resolved.parsed, scored });

      continue;
    }

    const reason = isStageOriginal ? "完整标题命中" : scored.durationDiff !== undefined ? "时长最接近" : "歌名相似度";

    console.info("[lyrics] 最终选择：", {
      reason,
      name: scored.candidate.name,
      duration: scored.candidate.duration,
      targetDuration: hints.duration,
      durationDiff: scored.durationDiff,
      hits: scored.hitCount,
      similarity: Number(scored.nameSimilarity.toFixed(3)),
      artistMatch: scored.artistMatch,
      versionMatch: scored.versionMatch,
      query: scored.candidate.query,
      queryType: scored.candidate.queryType,
      source: scored.candidate.source,
    });

    return { candidate: scored.candidate, lyrics: resolved.lyrics, parsed: resolved.parsed, scored };
  }

  return null;
}

/**
 * 所有阶段都没有选出合格候选时的最后兜底：
 * 从全部搜到的候选里按置信度从高到低取，拿到能解析的歌词就返回。
 *
 * 与 `pickFromStage` 的区别：
 * - 不要求歌名相似度 ≥ 0.8，也不要求时长差 ≤ 15 秒
 * - 仍排除结构上不可能有歌词的候选（伴奏版、纯标签名、slashSplit 误配）
 *
 * 宁可给一首不太确定的歌词，也不直接判定「无歌词」。
 */
async function pickFromFallbackPool(
  candidates: LyricsCandidate[],
  hints: LyricsMatchHints,
  resolveCache?: Map<string, ResolvedLyricText | null>,
): Promise<PickedLyrics | null> {
  const ranked = rankFallbackCandidates(dedupeCandidates(candidates), hints);
  logScoredCandidates("低置信兜底", ranked);
  if (!ranked.length) return null;

  for (const scored of ranked.slice(0, FALLBACK_ATTEMPTS)) {
    const resolved = await resolvePickedLyrics(scored, resolveCache);
    if (!resolved) continue;

    // 低置信兜底本身就放宽了相似度/时长/歌手限制，这里遇到的占位歌词可能是
    // 同名的另一首歌（实测 DECO*27 的 Gesture 会撞上 yandoo 的纯音乐 Gesture）。
    // 只跳过继续找真歌词，不记入占位兜底，占位兜底仅采用正常阶段命中的候选。
    if (resolved.isPlaceholder) continue;

    console.info("[lyrics] 低置信兜底选择：", {
      reason: "无合格候选，取置信度最高",
      name: scored.candidate.name,
      duration: scored.candidate.duration,
      targetDuration: hints.duration,
      durationDiff: scored.durationDiff,
      hits: scored.hitCount,
      similarity: Number(scored.nameSimilarity.toFixed(3)),
      artistMatch: scored.artistMatch,
      versionMatch: scored.versionMatch,
      query: scored.candidate.query,
      queryType: scored.candidate.queryType,
      source: scored.candidate.source,
    });

    return { candidate: scored.candidate, lyrics: resolved.lyrics, parsed: resolved.parsed, scored };
  }

  return null;
}

/** 标题翻译兜底超时：只是辅助匹配，拿不到译文就按原逻辑继续 */
const TITLE_TRANSLATE_TIMEOUT_MS = 3000;

/**
 * 给低置信兜底用的标题译文。
 * 平台条目可能只有日文原名 + 中文译名（网易云 transNames），B 站标题则是英文
 * （`Gesture` vs `ジェスチャ` / `手势`）；把标题查询词翻译成中文后再和候选别名比对。
 * 仅在候选确实带别名且标题含拉丁字母时触发，常规歌曲不会多打翻译请求。
 */
async function translateTitleForFallback(hints: LyricsMatchHints, candidates: LyricsCandidate[]) {
  if (!candidates.some(candidate => candidate.aliases?.length)) return [];

  const texts = [...new Set(buildSearchQueries(hints.title, hints.artist).map(query => query.query))].filter(text =>
    /[A-Za-z]/.test(text),
  );
  if (!texts.length) return [];

  try {
    const result = await withTimeout(window.electron.translateLyrics(texts), TITLE_TRANSLATE_TIMEOUT_MS);
    if (result === TIMEOUT || !Array.isArray(result)) return [];

    return result
      .map((text, index) => ({ source: texts[index], text: text?.trim() ?? "" }))
      .filter(item => item.text && item.text !== item.source)
      .map(item => item.text);
  } catch (error) {
    console.warn("[lyrics] 标题翻译兜底失败：", error);

    return [];
  }
}

/**
 * 将原始 LRC 文本写入 LyricsCache（与手动搜索采用同一缓存结构）。
 *
 * 空字符串不覆盖已有内容：某次抓取时翻译可能恰好拿不到（LrcLib 没有翻译、
 * 网易云偶发返回空 tlyric），如果把它写进缓存，之后每次播放都命中这份空翻译，
 * 就再也不会重新拉取了。
 */
async function cacheLyrics(bvid: string, cid: string, lyrics: string, tLyrics?: string) {
  try {
    const store = await window.electron.getStore(StoreNameMap.LyricsCache);
    const key = `${bvid}-${cid}`;
    const prev = store?.[key] || {};
    const nextTLyrics = tLyrics?.trim() ? tLyrics : (prev.tLyrics ?? "");
    await window.electron.setStore(StoreNameMap.LyricsCache, {
      ...(store || {}),
      [key]: { ...prev, lyrics, tLyrics: nextTLyrics },
    });
  } catch {
    // 缓存失败不阻塞
  }
}

/**
 * 统一出口：优先自带译文，没有非中文原文再走机器翻译，并回写缓存。
 *
 * 低置信兜底 / 占位兜底结果不写缓存：它们很可能是错的或被当成正常歌词锁定，
 * 写进去就再也不会重新搜索了；不写则下次播放重新走一遍搜索，代价与原来「无歌词」时相同。
 */
async function finalizeLyrics(
  picked: PickedLyrics | null,
  cacheKey: { bvid?: string; cid?: string },
  options: { cache?: boolean; translate?: boolean } = {},
): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  if (!picked) return null;

  let tLyrics = parseLrcToLines(picked.lyrics.tLyrics);
  if (!tLyrics.length && options.translate !== false) tLyrics = await translateLyricLines(picked.parsed);

  if (options.cache !== false && cacheKey.bvid && cacheKey.cid) {
    await cacheLyrics(cacheKey.bvid, cacheKey.cid, picked.lyrics.lyrics, serializeLrcToText(tLyrics));
  }

  return { lyrics: picked.parsed, tLyrics };
}

/**
 * B 站字幕 body 转歌词行：去掉音乐占位行和首尾的音乐符号，按时间排序
 */
export function biliSubtitleBodyToLines(body: BiliSubtitleLine[] | undefined): LyricLine[] {
  return (
    (body ?? [])
      // 音乐段即使没超过 40%，也不应该作为歌词行显示
      .filter(item => !isMusicLine(item))
      .map(item => {
        const raw = item.content ?? "";
        const cleaned = raw.replace(/^[♪♫♬♩]+|[♪♫♬♩]+$/gu, "").trim();
        return {
          time: Math.max(0, Math.round((item.from ?? 0) * 1000)),
          text: cleaned,
        };
      })
      .filter(item => item.text)
      .toSorted((a, b) => a.time - b.time)
  );
}

export async function getLyricsByBili(params: WebPlayerParams) {
  const res = await getWebPlayerInfo(params);
  // 不能直接取第一条：同一稿件常有多条 AI 字幕（识别原文 + 各语言机翻），
  // 优先 UP 主上传的字幕，其次 AI 识别原文，不用 AI 机翻
  const track = pickAutoSubtitleTrack(res?.data?.subtitle?.subtitles);
  const subTitleUrl = track ? getSubtitleTrackUrl(track) : "";

  if (subTitleUrl) {
    const getLyricsRes = await getLyric(subTitleUrl);
    const body = getLyricsRes?.body ?? [];

    // AI 生成的字幕可能整段都是「音乐」，这种情况不能算歌词，交给音乐平台兜底
    const musicRatio = getBiliMusicRatio(body);
    if (musicRatio > BILI_MUSIC_RATIO_LIMIT) {
      console.info("[lyrics] B 站字幕音乐占位比例过高，改用音乐平台兜底：", Math.round(musicRatio * 100) + "%");

      return null;
    }

    const lines = biliSubtitleBodyToLines(body);

    return lines.length ? lines : null;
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
  /** 传给 B 站播放器接口的参数；其中 params.cid 是 number。本地歌曲无 B 站身份，传空即可跳过 B 站字幕源 */
  params?: WebPlayerParams;
}

/**
 * 单个阶段的搜索与挑选：先网易云，选不出再补 LrcLib 一起合并比较。
 * 返回 null 表示该阶段没有可用歌词。
 *
 * `resolveCache` 在同一首歌被多次挑选时复用已拉到的歌词，避免重复请求网易云。
 */
async function searchAndPickStage(
  stageQueries: SearchQuery[],
  hints: LyricsMatchHints,
  label: string,
  isStageOriginal: boolean,
  resolveCache: Map<string, ResolvedLyricText | null>,
  fallbackPool?: LyricsCandidate[],
  placeholders?: PickedLyrics[],
): Promise<PickedLyrics | null> {
  const neteaseCandidates = await searchNeteaseCandidates(stageQueries);
  const neteasePick = await pickFromStage(
    neteaseCandidates,
    hints,
    `${label}-网易云`,
    isStageOriginal,
    resolveCache,
    placeholders,
  );
  if (neteasePick) return neteasePick;

  const lrclibCandidates = await searchLrclibCandidates(stageQueries);
  const merged = dedupeCandidates([...neteaseCandidates, ...lrclibCandidates]);
  fallbackPool?.push(...merged);

  return pickFromStage(merged, hints, `${label}-合并`, isStageOriginal, resolveCache, placeholders);
}

/**
 * 该阶段的命中是否足够强，可以直接返回、不再比较后续阶段：
 * 歌名完全命中且歌手对得上；候选没有歌手信息（部分 LrcLib / 测试数据）时
 * 沿用「歌名完全命中即采用」的旧行为。版本标签也必须一致。
 */
function isConfidentPick(picked: PickedLyrics) {
  const { scored } = picked;
  if (scored.nameSimilarity < 1 || !scored.versionMatch) return false;
  // 时长差放宽到 30 秒的命中不算高置信：继续比较后续阶段，可能找到时长更接近的同曲
  if (scored.durationDiff !== undefined && scored.durationDiff > MAX_DURATION_DIFF) return false;
  if (scored.artistMatch) return true;

  return scored.candidate.artists.length === 0;
}

export async function getLyricsAuto({
  params,
  keyword,
  bvid,
  cid,
  duration,
  artist,
}: GetLyricsAutoOptions): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  const title = keyword?.trim();
  if (!title) return null;

  const hints: LyricsMatchHints = { artist, duration, title };
  const queries = buildSearchQueries(title, artist);

  // 按阶段分组：1 完整标题、2 括号内文字、3 去括号后的正文（含歌手/去括号变体）、
  // 4 “/” 分隔符两边单独搜索
  const stages: SearchQuery[][] = [[], [], [], []];
  for (const query of queries) stages[stageOfQuery(query.type) - 1].push(query);

  console.info("[lyrics] 原始查询：", title);
  console.info("[lyrics] 核心歌名：", extractCoreTitle(title));
  console.info("[lyrics] 命中标签：", getMatchedTags(title));
  for (let stage = 1; stage <= 4; stage += 1) {
    const stageQueries = stages[stage - 1];
    if (!stageQueries.length) continue;

    console.info(
      `[lyrics] 阶段${stage} 查询：`,
      stageQueries.map(query => `${query.type}:${query.query}`),
    );
  }

  // B 站字幕接口慢（要先拿播放信息再下载字幕），提前发出去；
  // 同时立刻启动第一阶段的平台搜索，两者真正并行，谁快都不会互相阻塞。
  // 本地歌曲没有 B 站身份，没有 params 就直接跳过字幕源。
  const biliPromise = params?.cid
    ? getLyricsByBili(params).catch(error => {
        console.warn("[lyrics] B 站字幕获取失败，尝试音乐平台兜底", error);

        return null;
      })
    : Promise.resolve(null);

  const resolveCache = new Map<string, ResolvedLyricText | null>();
  // 各阶段搜到的全部候选：正常流程都没选出结果时，从这里按置信度取最高的兜底
  const fallbackPool: LyricsCandidate[] = [];
  // 沿途遇到的「纯音乐 / 只有署名」占位结果：没有正常歌词时取置信度最高的一份展示。
  // 只记录正常阶段（歌名命中 + 时长合格）的占位候选，低置信兜底里的不算。
  const placeholders: PickedLyrics[] = [];
  const stage1Queries = stages[0];
  const stage1Promise = stage1Queries.length
    ? searchAndPickStage(stage1Queries, hints, "阶段1", true, resolveCache, fallbackPool, placeholders)
    : Promise.resolve(null);

  // 1. B 站字幕：有字幕就最优先返回
  const biliResult = await biliPromise;
  if (biliResult?.length) return { lyrics: biliResult, tLyrics: await translateLyricLines(biliResult) };

  // 2. 阶段顺序回退。第一阶段已经和 B 站字幕并行跑完，先记录结果；
  // 高置信命中（歌名完全命中 + 歌手匹配）直接采用，低置信命中继续跑后续阶段再择优，
  // 避免第一阶段搜到的同名翻唱/搬运版本挡住后面真正的原曲。
  // 跨阶段比较不能用 hitCount：后面的阶段查询词更多，命中次数天然更高，会盖过第一阶段。
  const stageTolerance =
    typeof hints.duration === "number" && Number.isFinite(hints.duration) && hints.duration >= 300 ? 10 : 2;
  const compareStagePicks = (a: PickedLyrics, b: PickedLyrics) => {
    const aScore = a.scored;
    const bScore = b.scored;
    const aWithin = aScore.durationDiff !== undefined && aScore.durationDiff <= stageTolerance;
    const bWithin = bScore.durationDiff !== undefined && bScore.durationDiff <= stageTolerance;

    const base =
      Number(bScore.artistMatch) - Number(aScore.artistMatch) ||
      Number(bScore.versionMatch) - Number(aScore.versionMatch) ||
      bScore.nameSimilarity - aScore.nameSimilarity ||
      bScore.fullNameSimilarity - aScore.fullNameSimilarity;

    // 一个在容差内、一个在容差外：先取时长对得上的
    if (aWithin !== bWithin) return base || (aWithin ? -1 : 1);

    // 都在容差内，时长差异不具区分度，回到原查询优先级；
    // 都超出容差，时长更接近的版本更可信。
    return (
      base ||
      (aWithin
        ? bScore.queryPriority - aScore.queryPriority
        : (aScore.durationDiff ?? Number.POSITIVE_INFINITY) - (bScore.durationDiff ?? Number.POSITIVE_INFINITY)) ||
      (aScore.durationDiff ?? Number.POSITIVE_INFINITY) - (bScore.durationDiff ?? Number.POSITIVE_INFINITY) ||
      bScore.queryPriority - aScore.queryPriority
    );
  };

  let bestPick: PickedLyrics | null = null;
  const considerPick = (picked: PickedLyrics | null) => {
    if (!picked) return;
    if (!bestPick || compareStagePicks(picked, bestPick) < 0) bestPick = picked;
  };

  const stage1Pick = await stage1Promise;
  considerPick(stage1Pick);
  if (bestPick && isConfidentPick(bestPick)) return finalizeLyrics(bestPick, { bvid, cid });

  // 3. 第 2~4 阶段：按顺序回退。
  for (let stage = 2; stage <= 4; stage += 1) {
    const stageQueries = stages[stage - 1];
    if (!stageQueries.length) continue;

    const picked = await searchAndPickStage(
      stageQueries,
      hints,
      `阶段${stage}`,
      false,
      resolveCache,
      fallbackPool,
      placeholders,
    );
    considerPick(picked);
    if (bestPick && isConfidentPick(bestPick)) return finalizeLyrics(bestPick, { bvid, cid });
  }

  if (bestPick) return finalizeLyrics(bestPick, { bvid, cid });

  // 4. 所有阶段都没有合格候选：先从全部候选里按置信度取最高的，不再直接判定无歌词。
  // 跨语言标题（英文标题 vs 平台日文原名 + 中文译名）先翻译标题再比对候选别名。
  const translatedTitles = await translateTitleForFallback(hints, fallbackPool);
  const fallbackHints = translatedTitles.length ? { ...hints, translatedTitles } : hints;
  const fallbackPick = await pickFromFallbackPool(fallbackPool, fallbackHints, resolveCache);
  if (fallbackPick) return finalizeLyrics(fallbackPick, { bvid, cid }, { cache: false });

  // 5. 所有歌词源都只有署名/纯音乐占位：取置信度最高的一份展示（仍能看到作者等信息），不写缓存、不做机翻
  const placeholderPick = pickPlaceholderPick(placeholders);
  if (placeholderPick) {
    console.info("[lyrics] 无正常歌词，采用纯音乐/署名占位兜底：", {
      name: placeholderPick.candidate.name,
      duration: placeholderPick.candidate.duration,
      targetDuration: hints.duration,
      durationDiff: placeholderPick.scored.durationDiff,
      query: placeholderPick.candidate.query,
      queryType: placeholderPick.candidate.queryType,
      source: placeholderPick.candidate.source,
    });

    return finalizeLyrics(placeholderPick, { bvid, cid }, { cache: false, translate: false });
  }

  console.info("[lyrics] 所有歌词源均未命中：", title);

  return null;
}

/** 占位兜底的挑选：同一候选可能被多个阶段重复记下，先去重，再按置信度/时长最接近排序取第一个 */
function pickPlaceholderPick(placeholders: PickedLyrics[]) {
  const map = new Map<string, PickedLyrics>();
  for (const picked of placeholders) {
    const key = getResolveCacheKey(picked.candidate);
    if (map.has(key)) continue;

    map.set(key, picked);
  }

  const [best] = [...map.values()].toSorted((a, b) => compareBySelection(a.scored, b.scored));

  return best ?? null;
}
