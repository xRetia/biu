/**
 * 歌词自动匹配的纯逻辑：
 * - 原始完整歌名永远是 q0，兜底 query 只用于 q0 失败/低置信时
 * - 标签过滤只发生在括号段和标题末尾独立标签段
 * - 歌名命中后先取相似度 Top5，再按时长差选择
 */

export interface LyricsMatchHints {
  /** 歌手 / UP 主名称 */
  artist?: string;
  /** 目标时长（秒） */
  duration?: number;
  /** 原始完整标题 */
  title: string;
}

export type SearchQueryType = "bracket" | "main" | "mainArtist" | "original" | "unbracketed";

export interface SearchQuery {
  query: string;
  type: SearchQueryType;
}

export interface LyricsCandidate {
  artists: string[];
  duration?: number;
  id: number;
  lyrics?: string;
  name: string;
  query: string;
  queryType: SearchQueryType;
  source: "lrclib" | "netease";
  tLyrics?: string;
}

export interface ScoredCandidate {
  artistMatch: boolean;
  candidate: LyricsCandidate;
  coreName: string;
  durationDiff?: number;
  nameSimilarity: number;
  queryPriority: number;
  sourcePriority: number;
  versionMatch: boolean;
}

/** 可过滤标签：只从括号段或标题末尾独立标签段删除，不做全局替换 */
const FILTERABLE_TAGS = [
  "hi-res",
  "hires",
  "4k",
  "8k",
  "1080p",
  "720p",
  "2160p",
  "60fps",
  "mv",
  "feat",
  "prod",
  "日推",
  "日推歌单",
  "循环歌单",
  "歌单",
  "官方",
  "高清",
  "超清",
  "无损",
  "本家投稿",
  "投稿",
  "画质",
  "录音棚",
  "百万豪装录音棚",
  "大声听",
  "高音质",
  "中字",
  "字幕",
  "双语",
  "动态歌词",
  "歌词版",
  "试听",
  "合集",
  "剪辑",
  "混剪",
  "片段",
  "音源",
] as const;

/** 版本词：决定歌词版本，不参与普通标签过滤 */
const VERSION_WORDS = [
  "live",
  "remix",
  "伴奏",
  "纯音乐",
  "女声",
  "男声",
  "dj版",
  "dj",
  "翻唱",
  "cover",
  "完整版",
  "现场",
  "现场版",
  "钢琴版",
  "吉他版",
  "acoustic",
  "instrumental",
  "remaster",
  "remastered",
  "demo",
  "慢速",
  "加速",
  "8d",
  "环绕",
] as const;

const QUERY_PRIORITY: Record<SearchQueryType, number> = {
  original: 5,
  bracket: 4,
  main: 3,
  unbracketed: 2,
  mainArtist: 1,
};

const SOURCE_PRIORITY: Record<LyricsCandidate["source"], number> = {
  netease: 2,
  lrclib: 1,
};

interface BracketMeta {
  bracket: string;
  priority: number;
}

interface BracketSegment {
  bracket: string;
  content: string;
  end: number;
  priority: number;
  start: number;
}

/** group 1-7 分别对应：【】〈〉《》「」『』[] （）() */
const BRACKET_PATTERN =
  /【([^】]*)】|〈([^〉]*)〉|《([^》]*)》|「([^」]*)」|『([^』]*)』|[[［]([^\]］]*)[\]］]|[（(]([^）)]*)[）)]/g;

const BRACKET_META: Record<number, BracketMeta> = {
  1: { bracket: "【】", priority: 3 },
  2: { bracket: "〈〉", priority: 1 },
  3: { bracket: "《》", priority: 1 },
  4: { bracket: "「」", priority: 1 },
  5: { bracket: "『』", priority: 1 },
  6: { bracket: "[]", priority: 4 },
  7: { bracket: "()", priority: 2 },
};

const FILTERABLE_TAG_SET = new Set(FILTERABLE_TAGS.map(tag => normalizeText(tag)));
const VERSION_WORD_SET = new Set(VERSION_WORDS.map(word => normalizeText(word)));

// 明确对应的简繁/异体字形；只折叠已确认映射，不做模糊少字匹配。
const GLYPH_ALIASES: Record<string, string> = {
  线: "線",
  裡: "里",
  裏: "里",
  麪: "面",
  麵: "面",
  鬍: "胡",
  鬚: "须",
  須: "须",
  牀: "床",
  峯: "峰",
};

/** 全角转半角 + 小写 + 只保留字母/数字（含中日韩文字） */
function normalizeText(value?: string) {
  return (value ?? "")
    .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .replace(/[线裡裏麪麵鬍鬚須牀峯]/g, char => GLYPH_ALIASES[char] ?? char);
}

function parseBracketSegments(title: string): BracketSegment[] {
  return [...title.matchAll(BRACKET_PATTERN)]
    .map(match => {
      const groupIndex = match.slice(1).findIndex(Boolean);
      const content = groupIndex >= 0 ? match[groupIndex + 1]?.trim() || "" : "";
      const meta = BRACKET_META[groupIndex + 1] ?? { bracket: "", priority: 9 };

      return {
        bracket: meta.bracket,
        content,
        end: (match.index ?? 0) + match[0].length,
        priority: meta.priority,
        start: match.index ?? 0,
      };
    })
    .filter(segment => segment.content);
}

function removeBracketSegments(title: string, segments: BracketSegment[]) {
  let result = "";
  let cursor = 0;

  for (const segment of segments) {
    result += `${title.slice(cursor, segment.start)} `;
    cursor = segment.end;
  }

  return `${result}${title.slice(cursor)}`;
}

function isMeaningfulBracketContent(content?: string) {
  const value = content?.trim();
  if (!value || value.length < 2 || value.length > 30) return false;
  if (/^\d+(?:[.\-_]\d+)*$/.test(value)) return false;

  return normalizeText(value).length > 0;
}

function isFilterableTagContent(content?: string) {
  const normalized = normalizeText(content);
  if (!normalized) return false;
  if (FILTERABLE_TAG_SET.has(normalized)) return true;

  return FILTERABLE_TAGS.some(tag => {
    const normalizedTag = normalizeText(tag);
    return normalizedTag.length >= 2 && normalized.includes(normalizedTag);
  });
}

function isVersionWordContent(content?: string) {
  const normalized = normalizeText(content);
  if (!normalized) return false;
  if (VERSION_WORD_SET.has(normalized)) return true;

  return VERSION_WORDS.some(word => {
    const normalizedWord = normalizeText(word);
    return normalizedWord.length >= 2 && normalized.includes(normalizedWord);
  });
}

/** 标题中命中的可过滤标签，用于日志 */
export function getMatchedTags(title: string) {
  const normalized = normalizeText(title);

  return FILTERABLE_TAGS.filter(tag => {
    const normalizedTag = normalizeText(tag);
    return normalizedTag.length >= 2 && normalized.includes(normalizedTag);
  });
}

/** 只删除末尾的独立标签段，例如 "歌名 4K 高清" -> "歌名" */
function removeTrailingTagSegments(title: string) {
  let result = title.trim();

  while (result) {
    const match = result.match(/(?:[\s\-–—|｜/／_·・~～]+)([^\s\-–—|｜/／_·・~～]+)$/);
    if (!match) break;

    const tail = match[1];
    const normalizedTail = normalizeText(tail);
    if (!FILTERABLE_TAG_SET.has(normalizedTail) && !(/[\p{Script=Han}]/u.test(tail) && isFilterableTagContent(tail)))
      break;

    result = result.slice(0, match.index ?? 0).trim();
  }

  const parts = result.split(/\s+/).filter(Boolean);
  return parts.length > 0 &&
    parts.every(
      part =>
        FILTERABLE_TAG_SET.has(normalizeText(part)) || (/[\p{Script=Han}]/u.test(part) && isFilterableTagContent(part)),
    )
    ? ""
    : result;
}

/** 用于比较的核心歌名：去掉标签/版本括号，保留有意义的别名括号 */
export function extractCoreTitle(title?: string) {
  const raw = title?.trim();
  if (!raw) return "";

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const outsideNormalized = normalizeText(outside);

  // 整个标题几乎都在括号里（如《4K》《正式别名》）。
  // 有正式书名号时只取正式括号内容，忽略【Hi-res】[MV] 这类标签括号。
  if (outsideNormalized.length < 2) {
    const formalContents = segments
      .filter(segment => segment.priority === 1 && isMeaningfulBracketContent(segment.content))
      .map(segment => segment.content);
    const meaningfulContents = segments
      .filter(segment => isMeaningfulBracketContent(segment.content))
      .filter(
        segment =>
          segment.priority === 1 ||
          (!isFilterableTagContent(segment.content) && !isVersionWordContent(segment.content)),
      )
      .map(segment => segment.content);
    const contents = formalContents.length ? meaningfulContents : segments.map(segment => segment.content);

    return normalizeText(contents.join(" ")) || normalizeText(raw);
  }

  const keptContents = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content))
    .filter(segment => !isVersionWordContent(segment.content))
    .map(segment => segment.content)
    .join(" ");

  const core = removeTrailingTagSegments(`${outside} ${keptContents}`);
  const normalized = normalizeText(core);

  return normalized.length >= 2 ? normalized : normalizeText(raw);
}

/**
 * 生成查询词：
 * q0 原始完整标题（始终第一个）
 * q1 括号内有效文字（非标签、非版本词优先）
 * q2 去掉括号段后的主标题
 * q3 去掉括号符号、保留内部有效文字
 * q4 主标题 + 歌手
 */
export function buildSearchQueries(title?: string, artist?: string): SearchQuery[] {
  const raw = title?.trim();
  if (!raw) return [];

  const queries: SearchQuery[] = [];
  const push = (value?: string, type: SearchQueryType = "bracket") => {
    const text = value?.trim().replace(/\s+/g, " ");
    const normalized = normalizeText(text);

    if (!text || text.length < 2 || !normalized) return;

    // 原始完整查询永远保留；它和去括号后的 q1 归一化结果可能相同，但不能互相去重
    if (type !== "original") {
      const existing = queries.find(query => query.type !== "original" && normalizeText(query.query) === normalized);
      if (existing) {
        if (QUERY_PRIORITY[type] > QUERY_PRIORITY[existing.type]) existing.type = type;

        return;
      }
    }

    queries.push({ query: text, type });
  };

  // q0：正常搜索永远先用完整原始标题
  push(raw, "original");

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const titleIsBracketOnly = normalizeText(outside).length < 2;

  // q1：括号内有意义的文字；标题只有括号内容时，正式书名号里的标签/版本词可保留，
  // 其他括号里的标签、版本词不单独优先搜
  const bracketCandidates = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .filter(segment => !isVersionWordContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .toSorted((a, b) => a.priority - b.priority || a.start - b.start);

  bracketCandidates.forEach(segment => push(segment.content, "bracket"));

  // q2：去掉所有括号段后的主标题
  const mainTitle = removeTrailingTagSegments(outside);
  if (normalizeText(mainTitle).length >= 2) push(mainTitle, "main");

  // q3：去掉括号符号但保留内部有效文字（标签段整体丢弃）
  let unbracketed = "";
  let cursor = 0;

  for (const segment of segments) {
    unbracketed += raw.slice(cursor, segment.start);
    unbracketed +=
      !isFilterableTagContent(segment.content) && isMeaningfulBracketContent(segment.content)
        ? ` ${segment.content} `
        : " ";
    cursor = segment.end;
  }
  unbracketed += raw.slice(cursor);

  const unbracketedTitle = removeTrailingTagSegments(unbracketed);
  if (normalizeText(unbracketedTitle).length >= 2) push(unbracketedTitle, "unbracketed");

  // 主歌名：去掉连字符分隔的歌手/归属信息，例如 "力量 - 王力宏" -> "力量"。
  // q0 的完整标题仍保留，这里只多生成一个纯主歌名的兜底查询，不改搜索顺序。
  const songNameOnly = removeTrailingTagSegments(outside.replace(/\s*[-–—\uff0d]\s*[^–—\uff0d-]*$/, "").trim());

  // 主歌名：去掉 feat./ft./prod. 参与者标注，例如 "说话 feat. 周杰伦" -> "说话"。
  const featRemoved = outside.replace(/\s+(?:feat\.?|ft\.?|prod\.?)\s+[\p{L}\p{N}].*$/iu, "").trim();

  for (const name of [songNameOnly, featRemoved]) {
    if (name && name !== mainTitle && name.length < mainTitle.length && normalizeText(name).length >= 2) {
      push(name, "main");
    }
  }

  // q4：主标题 + 歌手；歌名在括号里时退回括号内歌名
  const primaryTitle = mainTitle || bracketCandidates[0]?.content || "";
  if (artist?.trim() && normalizeText(primaryTitle).length >= 2) {
    push(`${primaryTitle} ${artist.trim()}`, "mainArtist");
  }

  return queries;
}

function createBigrams(value: string) {
  const bigrams = new Set<string>();

  if (value.length === 1) {
    bigrams.add(value);

    return bigrams;
  }

  for (let index = 0; index < value.length - 1; index += 1) {
    bigrams.add(value.slice(index, index + 2));
  }

  return bigrams;
}

function diceCoefficient(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const aBigrams = createBigrams(a);
  const bBigrams = createBigrams(b);
  let intersection = 0;

  aBigrams.forEach(bigram => {
    if (bBigrams.has(bigram)) intersection += 1;
  });

  return (2 * intersection) / (aBigrams.size + bBigrams.size);
}

/** 歌名相似度：完全相等 1；包含关系 0.8~1；其他用 bigram Dice */
function nameSimilarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;

  if (shorter.length >= 2 && longer.includes(shorter)) {
    return 0.8 + 0.2 * (shorter.length / longer.length);
  }

  return diceCoefficient(a, b);
}

function extractVersionTags(title?: string) {
  const normalized = normalizeText(title);
  const tags = new Set<string>();
  if (!normalized) return tags;

  VERSION_WORDS.forEach(word => {
    const normalizedWord = normalizeText(word);
    if (normalizedWord && normalized.includes(normalizedWord)) tags.add(normalizedWord);
  });

  return tags;
}

function versionsMatch(target: Set<string>, candidate: Set<string>) {
  if (!target.size && !candidate.size) return true;
  if (!target.size || !candidate.size) return false;

  return [...target].some(tag => candidate.has(tag));
}

function artistMatches(targetArtist: string | undefined, artists: string[]) {
  const target = normalizeText(targetArtist);
  if (!target) return false;

  return artists.some(artist => {
    const name = normalizeText(artist);

    return Boolean(name) && (name.includes(target) || target.includes(name));
  });
}

function isValidDuration(value?: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function getDurationDiff(candidateDuration?: number, targetDuration?: number) {
  if (!isValidDuration(candidateDuration) || !isValidDuration(targetDuration)) return undefined;

  return Math.abs(candidateDuration - targetDuration);
}

function scoreCandidate(candidate: LyricsCandidate, hints: LyricsMatchHints): ScoredCandidate {
  const coreName = extractCoreTitle(candidate.name);

  return {
    artistMatch: artistMatches(hints.artist, candidate.artists),
    candidate,
    coreName,
    durationDiff: getDurationDiff(candidate.duration, hints.duration),
    nameSimilarity: nameSimilarity(extractCoreTitle(hints.title), coreName),
    queryPriority: QUERY_PRIORITY[candidate.queryType],
    sourcePriority: SOURCE_PRIORITY[candidate.source],
    versionMatch: versionsMatch(extractVersionTags(hints.title), extractVersionTags(candidate.name)),
  };
}

function compareScored(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    Number(b.artistMatch) - Number(a.artistMatch) ||
    Number(b.versionMatch) - Number(a.versionMatch) ||
    b.queryPriority - a.queryPriority ||
    b.sourcePriority - a.sourcePriority
  );
}

/** 候选名去掉所有标签后是否为空；只有"纯标签名"才需要特殊处理 */
function isTagOnlyName(name: string) {
  let stripped = normalizeText(name);
  if (!stripped) return true;

  for (const tag of FILTERABLE_TAGS) {
    const normalizedTag = normalizeText(tag);
    if (normalizedTag) stripped = stripped.split(normalizedTag).join("");
  }

  return stripped.length === 0;
}

/** 先按歌名命中过滤（相似度 ≥ 0.8），再按歌名/歌手/版本/来源排序 */
export function rankCandidates(candidates: LyricsCandidate[], hints: LyricsMatchHints) {
  const normalizedTitle = normalizeText(hints.title);

  return candidates
    .map(candidate => scoreCandidate(candidate, hints))
    .filter(scored => {
      if (scored.nameSimilarity < 0.8) return false;

      // 只有"纯标签名"（MV、录音棚等）才需要主标题完全等于它；
      // 歌名里带 feat./prod. 这类词但仍有实际歌名的候选不能误杀。
      if (isTagOnlyName(scored.coreName)) {
        return normalizedTitle === scored.coreName;
      }

      return true;
    })
    .toSorted(compareScored);
}

function compareBySelection(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    Number(b.artistMatch) - Number(a.artistMatch) ||
    Number(b.versionMatch) - Number(a.versionMatch) ||
    b.queryPriority - a.queryPriority ||
    b.sourcePriority - a.sourcePriority ||
    (a.durationDiff ?? Number.POSITIVE_INFINITY) - (b.durationDiff ?? Number.POSITIVE_INFINITY)
  );
}

/**
 * 歌名相似度 Top5 -> 时长差排序。
 * 时长差在 2 秒内的候选视为同档优先；短歌容差 2 秒，长歌 10 秒，超过 30 秒排除。
 */
export function orderCandidates(scored: ScoredCandidate[], targetDuration?: number) {
  const pool = scored.slice(0, 5);

  if (!isValidDuration(targetDuration)) return pool;

  const withDuration = pool.filter(item => item.durationDiff !== undefined);
  if (!withDuration.length) return pool;

  const tolerance = targetDuration >= 300 ? 10 : 2;
  const valid = withDuration.filter(item => (item.durationDiff as number) <= 30);
  if (!valid.length) {
    return [...pool.filter(item => item.durationDiff === undefined), ...withDuration];
  }

  const withinTolerance = valid.filter(item => (item.durationDiff as number) <= tolerance);
  const durationPool = withinTolerance.length ? withinTolerance : valid;
  const minDiff = Math.min(...durationPool.map(item => item.durationDiff as number));
  const near = durationPool.filter(item => (item.durationDiff as number) <= minDiff + 2);
  const nearSet = new Set(near);

  // 有时长且在 30 秒内的候选优先尝试；无时长候选放在它们之后，
  // 只有所有有时长候选都不可用时才尝试无时长候选。
  const remainingValid = valid
    .filter(item => !nearSet.has(item))
    .toSorted((a, b) => (a.durationDiff as number) - (b.durationDiff as number) || compareBySelection(a, b));
  const noDuration = pool.filter(item => item.durationDiff === undefined);
  const invalidTimed = pool.filter(item => item.durationDiff !== undefined && (item.durationDiff as number) > 30);

  return [...near.toSorted(compareBySelection), ...remainingValid, ...noDuration, ...invalidTimed];
}

function getCandidateKey(candidate: LyricsCandidate) {
  if (candidate.id > 0) return `${candidate.source}:${candidate.id}`;

  return `${candidate.source}:${normalizeText(candidate.name)}:${normalizeText(candidate.artists.join("/"))}:${candidate.duration ?? ""}`;
}

export function dedupeCandidates(candidates: LyricsCandidate[]) {
  const map = new Map<string, LyricsCandidate>();

  for (const candidate of candidates) {
    const key = getCandidateKey(candidate);
    if (!map.has(key)) map.set(key, candidate);
  }

  return [...map.values()];
}
