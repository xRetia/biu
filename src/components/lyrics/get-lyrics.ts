import { parseKrc, parseYrc } from "@/common/utils/lyric-words";
import { canReuseCachedLyrics, getLyricBindingKey } from "@/common/utils/lyrics-binding";
import {
  broadcastLyricsCacheRefresh,
  readLyricsCacheByKey,
  updateLyricsCacheByKey,
  updateLyricsCacheEntry,
} from "@/common/utils/lyrics-cache";
import { parseTtml } from "@/common/utils/ttml";
import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo, type WebPlayerParams } from "@/service/web-player";

import { isKana } from "./kana";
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
const wordTimeTagPattern = /<(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?>/g;
const hanCharPattern = /\p{Script=Han}/u;
const lyricKeyCharPattern = /[\p{L}\p{N}]/u;

/** 酷狗 KRC（客户端未公开接口 + 逆向格式）逐字歌词开关，由设置项驱动，默认关闭 */
let kugouKrcEnabled = false;

export function isKugouKrcEnabled() {
  return kugouKrcEnabled;
}

/** 当前逐字升级覆盖的来源集；用于判断旧缓存是否需要在设置变化后重试 */
export function wordUpgradeSourceKey() {
  return kugouKrcEnabled ? "netease+amll+kugou" : "netease+amll";
}

export function setKugouKrcEnabled(enabled: boolean) {
  kugouKrcEnabled = enabled;
}

function clockToMs(minutes: string, seconds: string, fraction?: string) {
  const min = Number(minutes);
  const sec = Number(seconds);
  const millis = fraction ? Number(fraction.padEnd(3, "0")) : 0;
  if (!Number.isFinite(min) || !Number.isFinite(sec) || !Number.isFinite(millis)) return null;
  return Math.max(0, min * 60 * 1000 + sec * 1000 + millis);
}

function padClock(value: number, width: number) {
  return String(value).padStart(width, "0");
}

function formatLrcClock(ms: number) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor(total / 1000) % 60;
  const millis = total % 1000;
  return `${padClock(minutes, 2)}:${padClock(seconds, 2)}.${padClock(millis, 3)}`;
}

/** 转义增强 LRC 文本里的 XML 实体字符，避免歌词里的字面 `<00:01>` 被当成词时间标签 */
function escapeLrcText(text: string) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 还原 escapeLrcText 的转义（在词/行文本切分之后调用，不能先还原再解析标签） */
function decodeLrcText(text: string) {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * 序列化成 LRC 文本；带逐字时间的行写成增强 LRC（`[行时间]<词起>词<词止>…`），
 * 这样缓存、桌面歌词和手动选词都只需存一份字符串，解析回来逐字时间不丢。
 */
export function serializeLrcToText(lines: LyricLine[]) {
  return lines
    .map(line => {
      const tag = `[${formatLrcClock(line.time)}]`;
      if (!line.words?.length) return `${tag}${escapeLrcText(line.text)}`;

      const body = line.words
        .map(word => {
          const close = word.end > word.start ? `<${formatLrcClock(word.end)}>` : "";
          return `<${formatLrcClock(word.start)}>${escapeLrcText(word.text)}${close}`;
        })
        .join("");
      return `${tag}${body}`;
    })
    .join("\n");
}

/**
 * 歌词原文以汉字为主（中文歌）时跳过机器翻译，避免把歌词“翻译”成没意义的转述。
 * 注意日语同样大量用汉字，且 CJK 区间包含平/片假名与日文标点：假名占比 ≥ 15% 必须按日语放行机翻，
 * 汉字也只按 Script=Han 统计（不含假名、谚文、日文标点）。
 */
function isMostlyChinese(text: string) {
  const chars = Array.from(text.replace(/\s/g, ""));
  if (!chars.length) return false;

  const kanaCount = chars.filter(char => isKana(char)).length;
  if (kanaCount / chars.length >= 0.15) return false;

  const hanCount = chars.filter(char => hanCharPattern.test(char)).length;

  return hanCount / chars.length > 0.3;
}

/**
 * 歌词源没有自带翻译时，用 Bing 机器翻译兜底生成一行对一行的译文；
 * 失败或结果过少时返回空数组，不影响原歌词展示
 */
export async function translateLyricLines(lines: LyricLine[]): Promise<LyricLine[]> {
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

/** 同上下文无 Web Locks 时的兜底串行队列 */
const pendingCacheKeyTasks = new Map<string, Promise<unknown>>();

function withLyricsTranslationLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks?.request) {
    return navigator.locks.request(`biu:translate:${key}`, task) as Promise<T>;
  }

  const prev = pendingCacheKeyTasks.get(key) ?? Promise.resolve();
  const next = prev.then(task, task);
  pendingCacheKeyTasks.set(key, next);
  const cleanup = () => {
    if (pendingCacheKeyTasks.get(key) === next) pendingCacheKeyTasks.delete(key);
  };
  next.then(cleanup, cleanup);
  return next;
}

/**
 * 为已有原文但缺译文的歌词补齐机器翻译并写回缓存（跨窗口单飞）：
 * 用 Web Locks 串行化同一缓存 key 的补翻，第一个窗口翻完写盘后，其他窗口进锁先读缓存直接拿结果，
 * 不会重复打机器翻译接口；写盘后广播 `lyricsCacheRefresh` 通知歌词条/覆盖窗刷新。
 */
export function ensureLyricsTranslation(
  key: string,
  lines: LyricLine[],
  options?: { bvid?: string; localKey?: string },
): Promise<LyricLine[]> {
  if (!key || !lines.length || isMostlyChinese(lines.map(line => line.text).join(""))) {
    return Promise.resolve([]);
  }

  return withLyricsTranslationLock(key, async () => {
    const cached = await readLyricsCacheByKey(key).catch(() => undefined);
    const sameSource = (text: string) => {
      const parsed = parseLrcToLines(text);
      return (
        parsed.length === lines.length &&
        parsed.every((line, i) => line.time === lines[i].time && line.text === lines[i].text)
      );
    };
    // 等待跨窗口锁的期间，用户可能撤销了视频提取，或选了时间戳相同的另一份原文。
    if (cached?.lyrics !== undefined && !sameSource(cached.lyrics)) return [];
    const cachedT = cached?.tLyrics ? parseLrcToLines(cached.tLyrics) : [];
    const timeSet = new Set(lines.map(line => line.time));
    if (cachedT.length && cachedT.every(item => timeSet.has(item.time))) {
      return cachedT;
    }

    const translated = await translateLyricLines(lines);
    if (!translated.length) return [];

    const tLyricsText = serializeLrcToText(translated);
    let stale = false;
    const stored = await updateLyricsCacheByKey(key, previous => {
      if ((cached?.lyrics && !previous?.lyrics) || (previous?.lyrics !== undefined && !sameSource(previous.lyrics))) {
        stale = true;
        return previous;
      }
      if (previous?.tLyrics) return previous;
      if (previous?.lyrics) {
        return { ...previous, tLyrics: tLyricsText };
      }

      return { ...previous, lyrics: serializeLrcToText(lines), tLyrics: tLyricsText };
    }).catch(() => undefined);

    if (stale) return [];
    if (stored?.tLyrics) broadcastLyricsCacheRefresh(options?.bvid, options?.localKey);

    return translated;
  });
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

/** 解析增强 LRC 的逐字时间标签；没有逐字标签返回 null */
function parseWordTimes(body: string, lineTime: number): LyricWord[] | null {
  const marks: Array<{ start: number; end: number; time: number }> = [];
  wordTimeTagPattern.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = wordTimeTagPattern.exec(body)) !== null) {
    const time = clockToMs(match[1], match[2], match[3]);
    if (time !== null) marks.push({ start: match.index, end: match.index + match[0].length, time });
  }
  if (!marks.length) return null;

  const words: LyricWord[] = [];
  const lead = body.slice(0, marks[0].start);
  if (lead.trim()) words.push({ start: lineTime, end: 0, text: lead });

  marks.forEach((mark, index) => {
    const nextStart = index + 1 < marks.length ? marks[index + 1].start : body.length;
    const text = body.slice(mark.end, nextStart);
    const prev = words[words.length - 1];

    if (!text) {
      // 单独的结束时间标签：闭合前一个词
      if (prev && prev.end <= prev.start) prev.end = Math.max(mark.time, prev.start);
      return;
    }
    if (!text.trim() && prev) {
      // 纯空白归给前一个词（与 YRC 的约定一致）
      if (prev.end <= prev.start) prev.end = Math.max(mark.time, prev.start);
      prev.text += " ";
      return;
    }
    if (prev && prev.end <= prev.start) prev.end = Math.max(mark.time, prev.start);
    words.push({ start: mark.time, end: 0, text });
  });

  return words.length ? words : null;
}

/** 补全逐字行的词尾时间：未闭合的词结束在下个词（或下一行）开始处，最多顺延 6 秒 */
function finalizeWordEnds(lines: LyricLine[]) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const words = line.words;
    if (!words?.length) continue;

    words.sort((a, b) => a.start - b.start);
    let lineEnd = line.time + 6000;
    if (i + 1 < lines.length) lineEnd = Math.min(lineEnd, lines[i + 1].time);
    lineEnd = Math.max(lineEnd, words[0].start);

    words.forEach((word, index) => {
      if (word.end > word.start) return;
      const nextStart = index + 1 < words.length ? words[index + 1].start : lineEnd;
      word.end = Math.max(nextStart, word.start);
    });
  }
}

export function parseLrcToLines(raw?: string | null) {
  if (!raw) return [] as LyricLine[];

  const result: LyricLine[] = [];
  for (const line of raw.split(/\r?\n/)) {
    timeTagPattern.lastIndex = 0;
    const stamps: Array<{ time: number; end: number }> = [];
    let match: RegExpExecArray | null;
    while ((match = timeTagPattern.exec(line)) !== null) {
      const time = clockToMs(match[1], match[2], match[3]);
      if (time !== null) stamps.push({ time, end: match.index + match[0].length });
    }
    if (!stamps.length) continue;

    const body = line.slice(stamps[stamps.length - 1].end);
    const wordTemplate = parseWordTimes(body, stamps[0].time);
    const words = wordTemplate?.map(word => ({ ...word, text: decodeLrcText(word.text) }));
    const text = words
      ? words
          .map(word => word.text)
          .join("")
          .trim()
      : decodeLrcText(body).trim();
    if (!text) continue;

    for (const stamp of stamps) {
      if (words) {
        result.push({
          time: stamp.time,
          text,
          words: words.map(word => ({ ...word })),
        });
      } else {
        result.push({ time: stamp.time, text });
      }
    }
  }

  result.sort((a, b) => a.time - b.time);
  finalizeWordEnds(result);
  return result;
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

function mapQQMusicCandidates(songs: QQMusicSong[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (songs ?? [])
    .filter((song): song is QQMusicSong & { mid: string } => Boolean(song.mid))
    .map(song => ({
      artists: (song.singer ?? []).map(singer => singer.name).filter((name): name is string => Boolean(name)),
      duration: song.interval && song.interval > 0 ? song.interval : undefined,
      id: song.mid,
      // QQ 音乐搜索结果的 name 会丢掉括号里的版本信息（Live / 伴奏 / Cover 等），title 才是完整标题
      name: song.title || song.name || "",
      query: query.query,
      queryType: query.type,
      source: "qqmusic" as const,
    }))
    .filter(candidate => Boolean(candidate.name));
}

function splitKugouArtistName(song: KugouSong) {
  const raw = song.SingerName?.trim() ?? "";
  if (raw)
    return raw
      .split(/[、/]/)
      .map(name => name.trim())
      .filter(Boolean);

  const filename = song.FileName?.trim() ?? "";
  const separatorIndex = filename.indexOf(" - ");

  return separatorIndex > 0 ? [filename.slice(0, separatorIndex).trim()].filter(Boolean) : [];
}

function getKugouSongName(song: KugouSong) {
  const name = song.SongName?.trim();
  if (name) return name;

  const filename = song.FileName?.trim() ?? "";
  const separatorIndex = filename.indexOf(" - ");

  return separatorIndex >= 0 ? filename.slice(separatorIndex + 3).trim() : filename;
}

function mapKugouCandidates(songs: KugouSong[] | undefined, query: SearchQuery): LyricsCandidate[] {
  return (songs ?? [])
    .filter((song): song is KugouSong & { FileHash: string } => Boolean(song.FileHash))
    .map(song => ({
      artists: splitKugouArtistName(song),
      duration: song.Duration && song.Duration > 0 ? song.Duration : undefined,
      id: song.FileHash,
      name: getKugouSongName(song),
      query: query.query,
      queryType: query.type,
      source: "kugou" as const,
    }))
    .filter(candidate => Boolean(candidate.name));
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

interface NeteaseCandidateSearch {
  candidates: LyricsCandidate[];
  /** 至少一次查询因网络或接口异常失败，候选可能不完整 */
  failed: boolean;
}

/**
 * 网易云搜索：按 SEARCH_CONCURRENCY 并发执行。
 * 实测 4 个关键词串行约 625ms、并行约 170ms。
 */
async function searchNeteaseCandidatesWithStatus(queries: SearchQuery[]): Promise<NeteaseCandidateSearch> {
  let failed = false;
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
      failed = true;
      console.warn("[lyrics] 网易云搜索失败：", query.query, error);

      return [];
    }
  });

  return { candidates: dedupeCandidates(results.flat()), failed };
}

async function searchNeteaseCandidates(queries: SearchQuery[]) {
  return (await searchNeteaseCandidatesWithStatus(queries)).candidates;
}

/** QQ 音乐搜索：按 SEARCH_CONCURRENCY 并发执行 */
async function searchQQMusicCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await window.electron.searchQQMusicSongs({
        keyword: query.query,
        limit: 20,
        page: 1,
      });

      return mapQQMusicCandidates(res?.data?.song?.list, query);
    } catch (error) {
      console.warn("[lyrics] QQ 音乐搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
}

/** 酷狗搜索：按 SEARCH_CONCURRENCY 并发执行 */
async function searchKugouCandidates(queries: SearchQuery[]) {
  const results = await mapWithConcurrency(queries, SEARCH_CONCURRENCY, async query => {
    try {
      const res = await window.electron.searchKugouSongs({
        keyword: query.query,
        limit: 20,
        page: 1,
      });

      return mapKugouCandidates(res?.data?.lists, query);
    } catch (error) {
      console.warn("[lyrics] 酷狗搜索失败：", query.query, error);

      return [];
    }
  });

  return dedupeCandidates(results.flat());
}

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

export interface ResolvedLyricText {
  lyrics: string;
  tLyrics: string;
  /** 逐字升级是否已确认完成；false 表示其中一次网络请求超时/失败，不应缓存 wordsChecked */
  wordUpgradeConclusive?: boolean;
}

const SOURCE_LABELS: Record<LyricsCandidate["source"], string> = {
  netease: "网易云",
  qqmusic: "QQ 音乐",
  kugou: "酷狗",
};

/** QQ 音乐歌词接口返回的文本可能带有 HTML 实体（如 &apos;），统一还原 */
export function decodeLyricEntities(text: string) {
  return text
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&(?:quot|#34|#x22);/gi, '"')
    .replace(/&(?:lt|#60|#x3c);/gi, "<")
    .replace(/&(?:gt|#62|#x3e);/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&(?:amp|#38|#x26);/gi, "&");
}

/** 歌词是否已带逐字时间 */
export function hasWordTiming(lines: LyricLine[]) {
  return lines.some(line => Boolean(line.words?.length));
}

/** 歌词文本用于跨来源比较：小写、全角转半角、去掉空白和标点 */
function lyricTextKey(text: string) {
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const folded = code >= 0xff01 && code <= 0xff5e ? String.fromCodePoint(code - 0xfee0) : char;
    const lower = folded.toLowerCase();
    if (lyricKeyCharPattern.test(lower)) out += lower;
  }
  return out;
}

/** 逐字歌词与已有歌词是否在唱同一首：行多时至少三分之一的行文字相同，行少时至少一半 */
function lyricsAgree(wordLines: LyricLine[], baseLines: LyricLine[]) {
  if (!baseLines.length) return true;
  const keys = new Set(baseLines.map(line => lyricTextKey(line.text)).filter(Boolean));
  let worded = 0;
  let matched = 0;
  for (const line of wordLines) {
    const key = lyricTextKey(line.text);
    if (!key) continue;
    worded += 1;
    if (keys.has(key)) matched += 1;
  }
  if (!worded) return false;
  return worded < 6 ? matched * 2 >= worded : matched * 3 >= worded;
}

/**
 * 把已有翻译对齐到逐字歌词行上：先按相同文字配对，用配对的时间差中位数校正两个来源的偏移，
 * 文字对不上的再按校正后的时间就近取（1.5 秒内）。返回的时间是逐字歌词行的时间。
 */
function alignTranslations(wordLines: LyricLine[], baseLines: LyricLine[], tLyrics: LyricLine[]): LyricLine[] {
  if (!wordLines.length || !baseLines.length || !tLyrics.length) return [];

  const translationAt = new Map<number, string>();
  for (const item of tLyrics) {
    if (item.text.trim()) translationAt.set(item.time, item.text.trim());
  }
  const baseTranslations = baseLines.map(line => translationAt.get(line.time) ?? "");
  const baseKeys = baseLines.map(line => lyricTextKey(line.text));

  const paired = new Map<number, number>();
  const offsets: number[] = [];
  const used = new Set<number>();
  wordLines.forEach((line, wordIndex) => {
    const key = lyricTextKey(line.text);
    if (!key) return;
    const baseIndex = baseKeys.findIndex((baseKey, index) => baseKey === key && !used.has(index));
    if (baseIndex < 0) return;
    used.add(baseIndex);
    paired.set(wordIndex, baseIndex);
    offsets.push(line.time - baseLines[baseIndex].time);
  });
  offsets.sort((a, b) => a - b);
  const offset = offsets.length ? offsets[Math.floor(offsets.length / 2)] : 0;

  const result: LyricLine[] = [];
  wordLines.forEach((line, wordIndex) => {
    const baseIndex = paired.get(wordIndex);
    let text = baseIndex !== undefined ? baseTranslations[baseIndex] : "";
    if (!text) {
      let best = -1;
      let bestGap = 1500;
      baseLines.forEach((base, index) => {
        if (!baseTranslations[index]) return;
        const gap = Math.abs(base.time - (line.time - offset));
        if (gap < bestGap) {
          best = index;
          bestGap = gap;
        }
      });
      if (best >= 0) text = baseTranslations[best];
    }
    if (text) result.push({ time: line.time, text });
  });
  return result;
}

/** 网易云歌词里若有 YRC 逐字歌词，转成内部行结构，并把翻译对齐到逐字行的时间上 */
function neteaseWordLyrics(res?: GetLyricsByNeteaseResponse): ResolvedLyricText | null {
  const yrc = res?.yrc?.lyric?.trim() || "";
  if (!yrc) return null;

  const lines = parseYrc(yrc);
  if (!lines.length || !hasWordTiming(lines)) return null;

  const baseLines = parseLrcToLines(res?.lrc?.lyric?.trim() || "");
  const tLines = parseLrcToLines(res?.tlyric?.lyric?.trim() || "");
  const aligned = alignTranslations(lines, baseLines, tLines);

  return {
    lyrics: serializeLrcToText(lines),
    tLyrics: aligned.length ? serializeLrcToText(aligned) : res?.tlyric?.lyric?.trim() || "",
  };
}

/** 网易云歌词响应转内部文本：优先 YRC 逐字歌词，否则普通 LRC */
export function resolveNeteaseLyricsResponse(res?: GetLyricsByNeteaseResponse): ResolvedLyricText | null {
  const worded = neteaseWordLyrics(res);
  if (worded) return worded;

  const lyrics = res?.lrc?.lyric?.trim() || res?.klyric?.lyric?.trim() || "";
  if (!lyrics) return null;

  return { lyrics, tLyrics: res?.tlyric?.lyric?.trim() || "" };
}

/** 酷狗 KRC 逐字歌词转成内部行结构 */
function kugouWordLyrics(res?: GetLyricsByKugouResponse): ResolvedLyricText | null {
  const krc = res?.krc?.trim() || "";
  if (!krc) return null;

  const parsed = parseKrc(krc);
  if (!parsed.lines.length || !hasWordTiming(parsed.lines)) return null;

  return {
    lyrics: serializeLrcToText(parsed.lines),
    tLyrics: parsed.tLines.length ? serializeLrcToText(parsed.tLines) : "",
  };
}

/** 酷狗歌词响应转内部文本：有 KRC 时优先逐字歌词，否则普通 LRC（供手动搜索预览复用） */
export function resolveKugouLyricsResponse(res?: GetLyricsByKugouResponse): ResolvedLyricText | null {
  const worded = kugouWordLyrics(res);
  if (worded) return worded;

  const lyrics = res?.lyric?.trim() || "";

  return lyrics ? { lyrics, tLyrics: "" } : null;
}

/** 逐字歌词升级时单次请求超时：找不到就保持原歌词，不拖慢显示 */
const WORD_LOOKUP_TIMEOUT_MS = 3000;
const TTML_LOOKUP_TIMEOUT_MS = 3000;
const KRC_LOOKUP_TIMEOUT_MS = 3000;
/** 逐字升级的总预算：只是锦上添花，不能把首屏歌词拖到十几秒 */
const WORD_UPGRADE_TOTAL_TIMEOUT_MS = 6000;
const KRC_UPGRADE_TOTAL_TIMEOUT_MS = 4000;

export interface WordUpgradeResult {
  lyrics: LyricLine[];
  tLyrics: LyricLine[];
}

export interface WordUpgradeOutcome {
  result: WordUpgradeResult | null;
  /** true 表示搜索与请求都已成功完成，确认没有可用的逐字歌词；false 表示超时/网络失败无法判定 */
  conclusive: boolean;
}

/** 按网易云歌曲 ID 取 AMLL TTML 逐字歌词（公开数据），校验文字一致后对齐翻译 */
async function ttmlWordLyricsWithStatus(
  id: number,
  baseLines: LyricLine[],
  tLyrics: LyricLine[],
): Promise<WordUpgradeOutcome> {
  if (!Number.isFinite(id) || id <= 0 || !window.electron.getAmllTtml) return { conclusive: true, result: null };
  try {
    const xml = await withTimeout(window.electron.getAmllTtml({ id }), TTML_LOOKUP_TIMEOUT_MS);
    if (xml === TIMEOUT) return { conclusive: false, result: null };
    if (!xml) return { conclusive: true, result: null };

    const parsed = parseTtml(xml);
    if (!parsed.lines.length || !hasWordTiming(parsed.lines)) return { conclusive: true, result: null };
    if (baseLines.length && !lyricsAgree(parsed.lines, baseLines)) return { conclusive: true, result: null };

    let tLines = parsed.tLines;
    if (!tLines.length && baseLines.length && tLyrics.length) {
      const aligned = alignTranslations(parsed.lines, baseLines, tLyrics);
      if (aligned.length) tLines = aligned;
    }
    return { conclusive: true, result: { lyrics: parsed.lines, tLyrics: tLines } };
  } catch {
    return { conclusive: false, result: null };
  }
}

/** 行级歌词尝试用酷狗 KRC 升级为逐字歌词（仅在设置开启时可用）：
 * 先试「歌手 - 歌名」，再试歌名；文字对不上（别的歌或版本）就不要。
 */
async function findKugouWordLyricsWithStatus(
  lines: LyricLine[],
  tLyrics: LyricLine[],
  options: { artist?: string; duration?: number; title?: string },
): Promise<WordUpgradeOutcome> {
  const title = options.title?.trim();
  if (!title || !kugouKrcEnabled || hasWordTiming(lines)) return { conclusive: true, result: null };

  let conclusive = true;
  const artist = options.artist?.trim();
  // 酷狗搜索对带括号/斜杠的完整 B 站标题也能命中；多试几种写法，候选由后面的文字一致性校验兜底。
  // 每个关键词最多 3 秒，但整次升级有总预算：请求卡住时不能把首屏歌词一直挡在后面。
  const keywords = [...new Set(buildSearchQueries(title, artist).map(query => query.query))];
  const deadline = Date.now() + KRC_UPGRADE_TOTAL_TIMEOUT_MS;
  for (const keyword of keywords) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      conclusive = false;
      break;
    }
    try {
      const res = await withTimeout(
        window.electron.getKugouLyrics({
          allowKrc: true,
          duration: options.duration,
          hash: "",
          keyword,
        }),
        Math.min(KRC_LOOKUP_TIMEOUT_MS, remaining),
      );
      if (res === TIMEOUT) {
        conclusive = false;
        continue;
      }

      const krcText = res?.krc?.trim() || "";
      if (!krcText) continue;

      const parsed = parseKrc(krcText);
      if (!parsed.lines.length || !hasWordTiming(parsed.lines) || !lyricsAgree(parsed.lines, lines)) continue;

      const aligned = alignTranslations(parsed.lines, lines, tLyrics);
      return {
        conclusive: true,
        result: { lyrics: parsed.lines, tLyrics: aligned.length ? aligned : parsed.tLines },
      };
    } catch {
      // 网络失败时保持原歌词，但不能据此认为已经确认没有逐字版本
      conclusive = false;
    }
  }
  return { conclusive, result: null };
}

/**
 * 行级歌词升级为逐字歌词：
 * 1. 搜索网易候选，逐个尝试 YRC 与 AMLL TTML（公开数据，按网易云 ID 取）；
 * 2. 仍没有且设置允许时，再尝试酷狗 KRC（非官方逆向接口）。
 * 所有来源都要求与现有歌词文字足够一致才采用，已有翻译按文字/时间对齐。
 */
async function findWordLyricsUpgradeWithStatus(
  lines: LyricLine[],
  tLyrics: LyricLine[],
  options: { artist?: string; duration?: number; title?: string },
): Promise<WordUpgradeOutcome> {
  const title = options.title?.trim();
  if (!title || hasWordTiming(lines)) return { conclusive: true, result: null };

  let conclusive = true;
  const artist = options.artist?.trim() || undefined;
  const hints: LyricsMatchHints = { artist, duration: options.duration, title };
  const queries = buildSearchQueries(title, artist);
  const deadline = Date.now() + WORD_UPGRADE_TOTAL_TIMEOUT_MS;

  if (queries.length) {
    try {
      const search = await withTimeout(searchNeteaseCandidatesWithStatus(queries), WORD_LOOKUP_TIMEOUT_MS);
      if (search === TIMEOUT) {
        conclusive = false;
      } else {
        if (search.failed) conclusive = false;
        const ordered = orderCandidates(rankCandidates(search.candidates, hints), hints.duration).slice(0, 3);
        for (const scored of ordered) {
          const remaining = deadline - Date.now();
          if (remaining <= 0) {
            conclusive = false;
            break;
          }
          const id = Number(scored.candidate.id);
          if (!Number.isFinite(id) || id <= 0) continue;

          try {
            const res = await withTimeout(
              window.electron.getNeteaseLyrics({ id }),
              Math.min(WORD_LOOKUP_TIMEOUT_MS, remaining),
            );
            if (res === TIMEOUT) {
              conclusive = false;
            } else {
              const worded = neteaseWordLyrics(res);
              if (worded) {
                const wordLines = parseLrcToLines(worded.lyrics);
                if (wordLines.length && hasWordTiming(wordLines) && lyricsAgree(wordLines, lines)) {
                  const aligned = alignTranslations(wordLines, lines, tLyrics);
                  const tLines = aligned.length ? aligned : parseLrcToLines(worded.tLyrics);
                  return { conclusive: true, result: { lyrics: wordLines, tLyrics: tLines } };
                }
              }
            }
          } catch {
            // 继续尝试该候选的 AMLL / 下一个候选
            conclusive = false;
          }

          const ttmlRemaining = deadline - Date.now();
          if (ttmlRemaining <= 0) {
            conclusive = false;
            break;
          }
          const ttml = await withTimeout(ttmlWordLyricsWithStatus(id, lines, tLyrics), ttmlRemaining);
          if (ttml === TIMEOUT) {
            conclusive = false;
          } else if (ttml.result) {
            return { conclusive: true, result: ttml.result };
          } else if (!ttml.conclusive) {
            conclusive = false;
          }
        }
      }
    } catch {
      // 网络失败时继续尝试酷狗 KRC，但结果不足以判定没有逐字歌词
      conclusive = false;
    }
  }

  const kugou = await findKugouWordLyricsWithStatus(lines, tLyrics, options);
  if (kugou.result) return kugou;
  return { conclusive: conclusive && kugou.conclusive, result: null };
}

/** 旧缓存里的行级歌词尝试升级为逐字歌词（歌词缓存后台升级复用） */
export async function upgradeCachedLyricsToWords(
  lines: LyricLine[],
  tLyrics: LyricLine[],
  options: { artist?: string; duration?: number; title?: string },
): Promise<WordUpgradeResult | null> {
  return (await upgradeCachedLyricsToWordsWithStatus(lines, tLyrics, options)).result;
}

/** 同上，同时返回本次检查是否足以确认没有逐字版本（超时/网络失败时不应写入 wordsChecked） */
export function upgradeCachedLyricsToWordsWithStatus(
  lines: LyricLine[],
  tLyrics: LyricLine[],
  options: { artist?: string; duration?: number; title?: string },
): Promise<WordUpgradeOutcome> {
  return findWordLyricsUpgradeWithStatus(lines, tLyrics, options);
}

async function resolveCandidateLyrics(candidate: LyricsCandidate): Promise<ResolvedLyricText | null> {
  try {
    if (candidate.source === "netease") {
      const id = Number(candidate.id);
      const res = await window.electron.getNeteaseLyrics({ id });
      const base = resolveNeteaseLyricsResponse(res);
      const baseLines = base ? parseLrcToLines(base.lyrics) : [];

      if (!baseLines.length || !hasWordTiming(baseLines)) {
        const ttml = await ttmlWordLyricsWithStatus(id, baseLines, base ? parseLrcToLines(base.tLyrics) : []);
        if (ttml.result) {
          return {
            lyrics: serializeLrcToText(ttml.result.lyrics),
            tLyrics: ttml.result.tLyrics.length ? serializeLrcToText(ttml.result.tLyrics) : base?.tLyrics || "",
          };
        }
        if (base && !ttml.conclusive) return { ...base, wordUpgradeConclusive: false };
      }
      return base;
    }

    if (candidate.source === "qqmusic") {
      const res = await window.electron.getQQMusicLyrics({ mid: String(candidate.id) });
      const lyrics = decodeLyricEntities(res?.lyric?.trim() || "");
      if (!lyrics) return null;

      return { lyrics, tLyrics: decodeLyricEntities(res?.trans?.trim() || "") };
    }

    const res = await window.electron.getKugouLyrics({
      duration: candidate.duration,
      hash: String(candidate.id),
      keyword: candidate.name,
      ...(kugouKrcEnabled ? { allowKrc: true } : {}),
    });
    if (kugouKrcEnabled) {
      const worded = kugouWordLyrics(res);
      if (worded) return worded;
    }
    const lyrics = res?.lyric?.trim() || "";

    return lyrics ? { lyrics, tLyrics: "" } : null;
  } catch (error) {
    console.warn(`[lyrics] 获取${SOURCE_LABELS[candidate.source]}歌词失败：`, candidate.name, error);

    return null;
  }
}

/** 拉歌词缓存的 key：与 dedupeCandidates 保持同一套身份，避免重复请求 */
function getResolveCacheKey(candidate: LyricsCandidate) {
  const hasId = typeof candidate.id === "string" ? Boolean(candidate.id) : candidate.id > 0;
  if (hasId) return `${candidate.source}:${candidate.id}`;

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
 * 低置信兜底最多尝试的候选数：每个候选都要拉一次歌词。
 * 合并网易云、QQ 音乐、酷狗后候选池变大，多平台候选可能排在正确候选前面，
 * 多试几个候选可以覆盖到后面平台的候选，又不至于把请求拖得过长。
 */
const FALLBACK_ATTEMPTS = 5;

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

/** 将一首歌的歌词、翻译和来源身份原子地合并进缓存，避免来源标记落后于正文。 */
async function cacheLyrics(
  bvid: string,
  cid: string,
  lyrics: string,
  tLyrics: string,
  source?: MusicLyrics["externalSource"],
  externalBindingKey?: string,
  wordsChecked?: boolean,
) {
  try {
    const next = await updateLyricsCacheEntry(bvid, cid, previous => {
      // 用户手动选择的版本比后台自动匹配更可信，自动刷新不得覆盖。
      if (previous?.externalSource === "user" && source !== "user") return previous;
      const sameLyricIdentity =
        previous?.lyrics === lyrics &&
        previous?.externalSource === source &&
        previous?.externalBindingKey === externalBindingKey;
      return {
        ...previous,
        lyrics,
        // 仅在歌词和来源身份均未变化时保留已有翻译；新来源绝不继承旧翻译。
        tLyrics: tLyrics.trim() ? tLyrics : sameLyricIdentity ? (previous?.tLyrics ?? "") : "",
        externalSource: source,
        externalBindingKey,
        // 不能把上一份歌词的“已检查逐字”状态带到新歌词上：确认检查过才标 true，
        // 本次无法判定（超时/网络失败）且旧条目有标记时显式清掉，下次加载才能重试。
        ...(wordsChecked
          ? { wordsChecked: true, wordsCheckedWith: wordUpgradeSourceKey() }
          : previous?.wordsChecked
            ? { wordsChecked: false, wordsCheckedWith: undefined }
            : {}),
      };
    });
    // 自动匹配的结果也要通知覆盖窗：桌面歌词可能已经先按自己的搜索结果上屏
    if (next) broadcastLyricsCacheRefresh(bvid);
  } catch {
    // 缓存失败不阻塞
  }
}

/** B 站字幕结果写缓存：仅在确认检查过逐字升级（且没有逐字版本）时标记 wordsChecked，临时失败留给下次重试。 */
async function cacheBiliLyrics(
  bvid: string | undefined,
  cid: string | undefined,
  lyrics: LyricLine[],
  tLyrics: LyricLine[],
  externalBindingKey: string | undefined,
  wordsChecked: boolean,
) {
  if (!bvid || !cid) return;
  await cacheLyrics(
    bvid,
    cid,
    serializeLrcToText(lyrics),
    serializeLrcToText(tLyrics),
    "bilibili",
    externalBindingKey,
    wordsChecked && !hasWordTiming(lyrics),
  );
}

/**
 * 统一出口：优先自带译文，没有非中文原文再走机器翻译，并回写缓存。
 *
 * 低置信兜底 / 占位兜底结果不写缓存：它们很可能是错的或被当成正常歌词锁定，
 * 写进去就再也不会重新搜索了；不写则下次播放重新走一遍搜索，代价与原来「无歌词」时相同。
 */
async function finalizeLyrics(
  picked: PickedLyrics | null,
  cacheKey: { bvid?: string; cid?: string; externalBindingKey?: string },
  options: { cache?: boolean; translate?: boolean } = {},
): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  if (!picked) return null;

  let lyrics = picked.parsed;
  let lyricsText = picked.lyrics.lyrics;
  let tLyrics = parseLrcToLines(picked.lyrics.tLyrics);

  // 行级歌词：非网易候选先试网易 YRC / AMLL；网易候选自身已在 resolveCandidateLyrics 试过 YRC/AMLL，
  // 这里直接补酷狗 KRC（开启时），避免网易有 LRC 但没有 YRC 的歌漏掉酷狗逐字来源。
  let wordsUpgradeConclusive = picked.lyrics.wordUpgradeConclusive ?? true;
  if (options.translate !== false && !hasWordTiming(lyrics)) {
    const optionsForUpgrade = {
      artist: picked.candidate.artists[0],
      duration: picked.candidate.duration,
      title: picked.candidate.name,
    };
    const outcome =
      picked.candidate.source === "netease"
        ? await findKugouWordLyricsWithStatus(lyrics, tLyrics, optionsForUpgrade)
        : await findWordLyricsUpgradeWithStatus(lyrics, tLyrics, optionsForUpgrade);
    if (outcome.result) {
      lyrics = outcome.result.lyrics;
      lyricsText = serializeLrcToText(outcome.result.lyrics);
      if (outcome.result.tLyrics.length) tLyrics = outcome.result.tLyrics;
    } else {
      wordsUpgradeConclusive = wordsUpgradeConclusive && outcome.conclusive;
    }
  }

  if (!tLyrics.length && options.translate !== false) tLyrics = await translateLyricLines(lyrics);

  if (options.cache !== false && cacheKey.bvid && cacheKey.cid) {
    await cacheLyrics(
      cacheKey.bvid,
      cacheKey.cid,
      lyricsText,
      serializeLrcToText(tLyrics),
      picked.candidate.source,
      cacheKey.externalBindingKey,
      !hasWordTiming(lyrics) && wordsUpgradeConclusive,
    );
  }

  return { lyrics, tLyrics };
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
 * 2. 原始完整歌名（网易云 / QQ 音乐 / 酷狗）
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
  /** 外部歌单绑定原平台歌词时跳过 B 站字幕优先，先按原平台歌曲信息搜索 */
  skipBili?: boolean;
  /** 外部原曲绑定身份，防止自动搜索结果误命中别的绑定缓存 */
  externalBindingKey?: string;
}

/**
 * 单个阶段的搜索与挑选：并行搜网易云、QQ 音乐、酷狗并合并比较。
 * 返回 null 表示该阶段没有可用歌词，候选会进入低置信兜底池。
 *
 * `resolveCache` 在同一首歌被多次挑选时复用已拉到的歌词，避免重复请求音乐平台。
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
  const [neteaseCandidates, qqMusicCandidates, kugouCandidates] = await Promise.all([
    searchNeteaseCandidates(stageQueries),
    searchQQMusicCandidates(stageQueries),
    searchKugouCandidates(stageQueries),
  ]);
  const platformCandidates = dedupeCandidates([...neteaseCandidates, ...qqMusicCandidates, ...kugouCandidates]);
  const platformPick = await pickFromStage(
    platformCandidates,
    hints,
    `${label}-音乐平台`,
    isStageOriginal,
    resolveCache,
    placeholders,
  );
  if (platformPick) return platformPick;

  fallbackPool?.push(...platformCandidates);

  return null;
}

/**
 * 该阶段的命中是否足够强，可以直接返回、不再比较后续阶段：
 * 歌名完全命中且歌手对得上；候选没有歌手信息（测试数据）时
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

async function runLyricsAuto({
  params,
  keyword,
  bvid,
  cid,
  duration,
  artist,
  skipBili,
  externalBindingKey,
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
  // 本地歌曲没有 B 站身份、外部歌单绑定原平台歌词时都跳过 B 站字幕源。
  const biliPromise =
    !skipBili && params?.cid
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

  // 1. B 站字幕：有字幕就最优先返回；字幕只有行级时间，再试着用网易 YRC / AMLL / 酷狗 KRC 升级逐字歌词
  const biliResult = await biliPromise;
  if (biliResult?.length) {
    const outcome = await findWordLyricsUpgradeWithStatus(biliResult, [], {
      artist,
      duration,
      title,
    });
    if (outcome.result) {
      const tLyrics = outcome.result.tLyrics.length
        ? outcome.result.tLyrics
        : await translateLyricLines(outcome.result.lyrics);
      await cacheBiliLyrics(bvid, cid, outcome.result.lyrics, tLyrics, externalBindingKey, false);
      return { lyrics: outcome.result.lyrics, tLyrics };
    }
    const tLyrics = await translateLyricLines(biliResult);
    await cacheBiliLyrics(bvid, cid, biliResult, tLyrics, externalBindingKey, outcome.conclusive);
    return { lyrics: biliResult, tLyrics };
  }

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
  if (bestPick && isConfidentPick(bestPick)) return finalizeLyrics(bestPick, { bvid, cid, externalBindingKey });

  // 3. 第 2~4 阶段：并行回退。各阶段查询互不依赖，串行只会把 QQ 搜索的固定等待叠加三四次。
  const laterStages = [2, 3, 4].filter(stage => stages[stage - 1].length);
  const laterPicks = await Promise.all(
    laterStages.map(stage =>
      searchAndPickStage(stages[stage - 1], hints, `阶段${stage}`, false, resolveCache, fallbackPool, placeholders),
    ),
  );
  for (const picked of laterPicks) considerPick(picked);
  if (bestPick && isConfidentPick(bestPick)) return finalizeLyrics(bestPick, { bvid, cid, externalBindingKey });

  if (bestPick) return finalizeLyrics(bestPick, { bvid, cid, externalBindingKey });

  // 4. 所有阶段都没有合格候选：先从全部候选里按置信度取最高的，不再直接判定无歌词。
  // 跨语言标题（英文标题 vs 平台日文原名 + 中文译名）先翻译标题再比对候选别名。
  const translatedTitles = await translateTitleForFallback(hints, fallbackPool);
  const fallbackHints = translatedTitles.length ? { ...hints, translatedTitles } : hints;
  const fallbackPick = await pickFromFallbackPool(fallbackPool, fallbackHints, resolveCache);
  if (fallbackPick) return finalizeLyrics(fallbackPick, { bvid, cid, externalBindingKey }, { cache: false });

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

/**
 * 跨窗口单飞：主窗口和桌面歌词可能同时开始取同一首歌的歌词。
 * 用 Web Locks 把同一 bvid-cid 的加载串行化，后进入的窗口先重读缓存，
 * 直接复用前一个窗口的结果，避免两边各自搜索、各自写缓存导致歌词不一致。
 */
export async function getLyricsAuto(
  options: GetLyricsAutoOptions,
): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  const { bvid, cid } = options;
  const key = bvid && cid ? `${bvid}-${cid}|${options.externalBindingKey ?? ""}` : "";
  const locks = globalThis.navigator?.locks;
  if (!key || !locks) return runLyricsAuto(options);

  const result = await locks.request(`biu:lyrics-fetch:${key}`, async () => {
    const cached = await readLyricsCacheByKey(`${bvid}-${cid}`);
    if (canReuseCachedLyrics(cached, options.externalBindingKey)) {
      const lyrics = parseLrcToLines(cached.lyrics);
      if (lyrics.length) {
        return { lyrics, tLyrics: parseLrcToLines(cached.tLyrics) };
      }
    }
    return runLyricsAuto(options);
  });
  return result as { lyrics: LyricLine[]; tLyrics: LyricLine[] } | null;
}

/** 按原平台歌曲 ID 直接拉取歌词（网易云 id / QQ mid / 酷狗 hash） */
async function resolveExactBoundLyrics(binding: ExternalPlaylistLyricBinding): Promise<ResolvedLyricText | null> {
  if (!binding.sourceId || binding.source === "manual") return null;

  try {
    if (binding.source === "netease") {
      const id = Number(binding.sourceId);
      if (!Number.isFinite(id)) return null;
      const res = await window.electron.getNeteaseLyrics({ id });

      return resolveNeteaseLyricsResponse(res);
    }

    if (binding.source === "qqmusic") {
      const res = await window.electron.getQQMusicLyrics({ mid: binding.sourceId });
      const lyrics = decodeLyricEntities(res?.lyric?.trim() || "");
      if (!lyrics) return null;
      return { lyrics, tLyrics: decodeLyricEntities(res?.trans?.trim() || "") };
    }

    if (binding.source === "kugou") {
      const res = await window.electron.getKugouLyrics({
        duration: binding.duration,
        hash: binding.sourceId,
        keyword: binding.title,
        ...(kugouKrcEnabled ? { allowKrc: true } : {}),
      });
      if (kugouKrcEnabled) {
        const worded = kugouWordLyrics(res);
        if (worded) return worded;
      }
      const lyrics = res?.lyric?.trim() || "";
      return lyrics ? { lyrics, tLyrics: "" } : null;
    }

    return null;
  } catch (error) {
    console.warn("[lyrics] 获取外部歌单绑定歌词失败：", binding.title, error);
    return null;
  }
}

/**
 * 外部歌单绑定歌曲的歌词入口：
 * 1. 有原平台歌曲 ID 时直接拉原平台歌词（最精确）；
 * 2. 没有 ID 或直接拉取失败时，用原歌名/歌手搜索音乐平台歌词，并跳过 B 站字幕优先；
 * 3. 音乐平台都没有时再用 B 站字幕兜底。
 */
export async function getExternalPlaylistBoundLyrics({
  binding,
  ...options
}: GetLyricsAutoOptions & {
  binding: ExternalPlaylistLyricBinding;
}): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  const externalBindingKey = getLyricBindingKey(binding);
  const exact = await resolveExactBoundLyrics(binding);
  if (exact) {
    const lyrics = parseLrcToLines(exact.lyrics);
    if (lyrics.length) {
      let tLyrics = parseLrcToLines(exact.tLyrics);
      if (!tLyrics.length) tLyrics = await translateLyricLines(lyrics);
      if (options.bvid && options.cid) {
        await cacheLyrics(
          options.bvid,
          options.cid,
          exact.lyrics,
          serializeLrcToText(tLyrics),
          binding.source,
          externalBindingKey,
        );
      }
      return { lyrics, tLyrics };
    }
  }

  const searched = await getLyricsAuto({
    ...options,
    artist: binding.artist || undefined,
    duration: binding.duration ?? options.duration,
    // 主搜索词保持原歌名 binding.title（翻译名已在候选评分内作为补充写法参与），避免原语言候选歌名失配
    keyword: binding.title || options.keyword,
    skipBili: true,
    externalBindingKey,
  });
  if (searched?.lyrics.length) return searched;

  try {
    const biliLyrics = options.params ? await getLyricsByBili(options.params) : null;
    if (biliLyrics?.length) {
      const tLyrics = await translateLyricLines(biliLyrics);
      if (options.bvid && options.cid) {
        await cacheLyrics(
          options.bvid,
          options.cid,
          serializeLrcToText(biliLyrics),
          serializeLrcToText(tLyrics),
          "bilibili",
          externalBindingKey,
        );
      }
      return { lyrics: biliLyrics, tLyrics };
    }
  } catch (error) {
    console.warn("[lyrics] 外部歌单歌曲 B 站字幕兜底失败：", error);
  }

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
