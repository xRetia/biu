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
  /** 目标标题的机器译文（仅在标题跨语言、需要和候选别名比对时提供） */
  translatedTitles?: string[];
  /** 原始完整标题 */
  title: string;
}

export type SearchQueryType = "bracket" | "main" | "mainArtist" | "original" | "slashSplit" | "unbracketed";

export interface SearchQuery {
  query: string;
  type: SearchQueryType;
}

/** 搜索阶段：1 完整标题，2 括号内文字，3 去括号后的正文，4 “/” 分隔符两边 */
export type SearchStage = 1 | 2 | 3 | 4;

/**
 * 查询词归属的搜索阶段。
 * 阶段顺序即搜索顺序：先完整标题，再括号内歌名，最后去括号正文和分隔符两边。
 * 阶段内多个查询词并行发出，跨阶段顺序回退。
 */
export function stageOfQuery(type: SearchQueryType): SearchStage {
  if (type === "original") return 1;

  if (type === "bracket") return 2;

  if (type === "slashSplit") return 4;

  return 3;
}

export interface LyricsCandidate {
  /** 平台提供的别名 / 译名（网易云 alias、transNames），用于跨语言标题匹配 */
  aliases?: string[];
  artists: string[];
  duration?: number;
  /** 被多少个查询词搜到过；同一首歌被多个关键词命中是「匹配可信」的强信号 */
  hitCount?: number;
  /** 稳定标识：网易云为数字 id，QQ 音乐为 mid，酷狗为 FileHash */
  id: number | string;
  name: string;
  query: string;
  queryType: SearchQueryType;
  source: "kugou" | "netease" | "qqmusic";
}

export interface ScoredCandidate {
  artistMatch: boolean;
  candidate: LyricsCandidate;
  coreName: string;
  durationDiff?: number;
  /** 用完整核心名算的相似度，仅用于同分时的二级排序 */
  fullNameSimilarity: number;
  /** 被多少个查询词搜到过 */
  hitCount: number;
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
  "official video",
  "official mv",
  "music video",
  "lyric video",
  "audio",
  "full ver",
  "full version",
  "short ver",
  "off vocal",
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
  // 「原创」「原创曲」是投稿描述，不是歌名：`【洛天依原创】歌名` 的歌名在括号外
  "原创",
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
  "填词",
  "中文填词",
  "八音盒",
  "music box",
  "中译版",
  "中译",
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
  slashSplit: 0,
};

const SOURCE_PRIORITY: Record<LyricsCandidate["source"], number> = {
  netease: 3,
  qqmusic: 2,
  kugou: 1,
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

/** group 1-9 分别对应：【】〈〉《》「」『』[] （）() 〖〗 〔〕 */
const BRACKET_PATTERN =
  /【([^】]*)】|〈([^〉]*)〉|《([^》]*)》|「([^」]*)」|『([^』]*)』|[[［]([^\]］]*)[\]］]|[（(]([^）)]*)[）)]|〖([^〗]*)〗|〔([^〕]*)〕/g;

const BRACKET_META: Record<number, BracketMeta> = {
  1: { bracket: "【】", priority: 3 },
  2: { bracket: "〈〉", priority: 1 },
  3: { bracket: "《》", priority: 1 },
  4: { bracket: "「」", priority: 1 },
  5: { bracket: "『』", priority: 1 },
  6: { bracket: "[]", priority: 4 },
  7: { bracket: "()", priority: 2 },
  // 〖〗〔〕是 CJK 标题里常见的额外括号，和【】同属标签括号
  8: { bracket: "〖〗", priority: 3 },
  9: { bracket: "〔〕", priority: 3 },
};

// 明确对应的简繁/异体/日文新字体；只折叠已确认映射，不做模糊少字匹配。
// 方向不重要，只要一对字折叠到同一个值（如 桜/樱 -> 樱）。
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
  // 日文新字体 / 繁体 -> 简体（B 站标题常用简体，平台条目常用日文/繁体）
  桜: "樱",
  姫: "姬",
  絵: "绘",
  楽: "乐",
  気: "气",
  戦: "战",
  広: "广",
  島: "岛",
  浜: "滨",
  辺: "边",
  沢: "泽",
  鉄: "铁",
  館: "馆",
  変: "变",
  顕: "显",
  験: "验",
  権: "权",
  観: "观",
  歓: "欢",
  奨: "奖",
  釈: "释",
  転: "转",
  伝: "传",
  薬: "药",
  栄: "荣",
  発: "发",
  髪: "发",
  経: "经",
  結: "结",
  続: "续",
  統: "统",
  織: "织",
  問: "问",
  間: "间",
  関: "关",
  聞: "闻",
  図: "图",
  書: "书",
  車: "车",
  東: "东",
  馬: "马",
  鳥: "鸟",
  魚: "鱼",
  貝: "贝",
  見: "见",
  頁: "页",
  風: "风",
  飛: "飞",
  雲: "云",
  電: "电",
  話: "话",
  語: "语",
  読: "读",
  売: "卖",
  買: "买",
  頭: "头",
  長: "长",
  為: "为",
  無: "无",
  処: "处",
  職: "职",
  業: "业",
  団: "团",
  員: "员",
  単: "单",
  厳: "严",
  戯: "戏",
  悪: "恶",
  仮: "假",
  実: "实",
  現: "现",
  點: "点",
  燈: "灯",
  聲: "声",
  體: "体",
  顏: "颜",
  願: "愿",
  淚: "泪",
  聽: "听",
  說: "说",
  覺: "觉",
  學: "学",
  國: "国",
  會: "会",
  來: "来",
  對: "对",
  時: "时",
  樣: "样",
  麼: "么",
  臙: "胭",
  戀: "恋",
  夢: "梦",
  愛: "爱",
  萬: "万",
  與: "与",
  於: "于",
  後: "后",
};

const GLYPH_ALIAS_PATTERN = new RegExp(`[${Object.keys(GLYPH_ALIASES).join("")}]`, "g");

const FILTERABLE_TAG_SET = new Set(FILTERABLE_TAGS.map(tag => normalizeText(tag)));
const VERSION_WORD_SET = new Set(VERSION_WORDS.map(word => normalizeText(word)));

/**
 * 演唱者/虚拟歌手名：出现在标题里时通常只是说明谁唱的，不是歌名。
 * 例如 `×××イド/初音ミク` 的 `初音ミク`、`【初音ミク】你听见了吗` 的括号内容。
 * 不排除的话会拿「初音ミク」去搜歌名，搜出「初音ミクの消失」这类同歌手别的歌。
 * 只做整段相等匹配，避免误伤歌名里正常出现的人名。
 *
 * 名单是封闭的，而且与歌名空间有交集（歌名就叫 Miku、初音ミク 的情况确实存在），
 * 所以它只算「可疑」：仅在标题里还有别的歌名写法时才把命中的词剔掉；
 * 书名号里的内容本来就不参与这个过滤，别无其他歌名时也放行（见 buildSearchQueries）。
 */
const PERFORMER_NAMES = [
  "初音ミク",
  "初音未来",
  "hatsune miku",
  "miku",
  "ミク",
  "重音テト",
  "重音テトsv",
  "kasane teto",
  "teto",
  "テト",
  "鏡音リン",
  "鏡音レン",
  "镜音铃",
  "镜音连",
  "kagamine rin",
  "kagamine len",
  "巡音ルカ",
  "megurine luka",
  "luka",
  "kaito",
  "meiko",
  "gumi",
  "可不",
  "kafu",
  "星界",
  "音街ウナ",
  "音街una",
  "una",
  "花隈千冬",
  "雨衣",
  "ilo",
  "洛天依",
  "言和",
  "乐正绫",
  "心华",
  "乐正龙牙",
  "徵羽摩柯",
  "墨清弦",
  "赤羽",
  "诗岸",
  "海伊",
  "苍穹",
  "星尘",
  "v flower",
  "vflower",
  "flower",
  "歌愛ユキ",
  "kaai yuki",
  "結月ゆかり",
  "結月缘",
  "yukari",
  "ずんだもん",
  "東北ずん子",
  "東北きりたん",
] as const;

const PERFORMER_NAME_SET = new Set(PERFORMER_NAMES.map(name => normalizeText(name)));

function isPerformerName(value?: string) {
  const normalized = normalizeText(value);

  return Boolean(normalized) && PERFORMER_NAME_SET.has(normalized);
}

/** 标题段是否就是歌手/UP 主名（容忍 `Noir` vs `Noir_诺亚尔` 这类后缀） */
function matchesArtistName(value: string | undefined, artist: string | undefined) {
  const normalized = normalizeText(value);
  const artistNormalized = normalizeText(artist);
  if (!normalized || !artistNormalized) return false;
  if (normalized === artistNormalized) return true;
  if (normalized.length < 3) return false;

  return artistNormalized.includes(normalized) || normalized.includes(artistNormalized);
}

/** 全角转半角 + 大小写折叠 + 只保留字母/数字（含中日韩文字） */
function normalizeText(value?: string) {
  return (
    (value ?? "")
      // B 站标题里的假名/浊点常是 NFD（`か` + U+3099），平台是 NFC（`が`）；
      // NFKC 同时折叠全角、数学字母（𝟰𝗞 -> 4K）等兼容字符，不归一化会导致同一首歌名字对不上。
      .normalize("NFKC")
      .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
      .replace(/\u3000/g, " ")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .replace(GLYPH_ALIAS_PATTERN, char => GLYPH_ALIASES[char] ?? char)
  );
}

/** 单个 CJK 字符也算合法歌名（「心」「愛」「唱」），单个拉丁字符不算 */
const SINGLE_CJK_PATTERN = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;

/**
 * 查询词是否值得发出去。
 * 常规要求至少 2 个字符，避免「a」「4」这类查询返回海量无关结果；
 * 但单个 CJK 字符是完整歌名，必须保留，否则「心」这类标题一条查询都生成不出来。
 */
function isQueryableText(text: string) {
  if (!text) return false;

  return text.length >= 2 || SINGLE_CJK_PATTERN.test(text);
}

/** 保留分隔符的归一化，用于判断拉丁标签的词边界 */
function normalizeTagText(value?: string) {
  return (value ?? "")
    .normalize("NFKC")
    .replace(/[\uFF01-\uFF5E]/g, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, " ")
    .toLowerCase();
}

/**
 * 这些短拉丁词常作为子串出现在无关英文单词里，必须整词匹配：
 * feat -> feather / feature，prod -> producer / prodigy，
 * live -> alive / deliver，cover -> recover / undercover，demo -> demons，dj -> adjust。
 * 其余标签（4k / 60fps / hi-res / remaster ...）保持子串匹配，
 * 否则 4K60FPS、Hi-Res Audio、Remastered 这类连写标签会漏判。
 * 中日韩标签天然没有词边界，不在此表内，仍按子串匹配。
 */
const WORD_BOUNDARY_PATTERNS: Record<string, string> = {
  "8d": "8d",
  cover: "cover",
  demo: "demo",
  dj: "dj",
  feat: "feat(?:uring)?",
  live: "live",
  prod: "prod",
};

/** 用 Set 判断是否走词边界分支，避免 `in` 命中对象原型链上的键 */
const WORD_BOUNDARY_TAG_SET = new Set(Object.keys(WORD_BOUNDARY_PATTERNS));

const WORD_BOUNDARY_REGEXPS = new Map<string, RegExp>();

function getWordBoundaryRegexp(normalizedTag: string) {
  const cached = WORD_BOUNDARY_REGEXPS.get(normalizedTag);
  if (cached) return cached;

  const regexp = new RegExp(`(?<![a-z0-9])${WORD_BOUNDARY_PATTERNS[normalizedTag]}(?![a-z0-9])`);
  WORD_BOUNDARY_REGEXPS.set(normalizedTag, regexp);

  return regexp;
}

/**
 * 判断一段文字里是否出现某个标签。
 * 中日韩标签没有词边界概念，按子串匹配；
 * 少数易混的短拉丁词按整词匹配，避免 live 命中 alive、prod 命中 producer。
 */
function containsTag(content: string | undefined, tag: string) {
  const normalizedTag = normalizeText(tag);
  if (!normalizedTag) return false;
  if (!WORD_BOUNDARY_TAG_SET.has(normalizedTag)) return normalizeText(content).includes(normalizedTag);

  return getWordBoundaryRegexp(normalizedTag).test(normalizeTagText(content));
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

  return FILTERABLE_TAGS.some(tag => containsTag(content, tag));
}

function isVersionWordContent(content?: string) {
  const normalized = normalizeText(content);
  if (!normalized) return false;
  if (VERSION_WORD_SET.has(normalized)) return true;

  return VERSION_WORDS.some(word => containsTag(content, word));
}

/** 标题中命中的可过滤标签，用于日志 */
export function getMatchedTags(title: string) {
  return FILTERABLE_TAGS.filter(tag => containsTag(title, tag));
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
      .filter(segment => !isPerformerBracketSegment(segment))
      .filter(
        segment =>
          segment.priority === 1 ||
          (!isFilterableTagContent(segment.content) && !isVersionWordContent(segment.content)),
      )
      .map(segment => segment.content);
    const contents = formalContents.length
      ? meaningfulContents
      : segments.filter(segment => !isPerformerBracketSegment(segment)).map(segment => segment.content);

    return normalizeText(contents.join(" ")) || normalizeText(raw);
  }

  const keptContents = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content))
    .filter(segment => !isVersionWordContent(segment.content))
    .filter(segment => !isPerformerBracketSegment(segment))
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

    if (!text || !isQueryableText(normalized) || !normalized) return;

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
  const titleIsBracketOnly = !isQueryableText(normalizeText(outside));

  // q1：括号内有意义的文字；标题只有括号内容时，正式书名号里的标签/版本词可保留，
  // 其他括号里的标签、版本词不单独优先搜
  const querableBrackets = segments
    .filter(segment => isMeaningfulBracketContent(segment.content))
    .filter(segment => !isFilterableTagContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .filter(segment => !isVersionWordContent(segment.content) || (titleIsBracketOnly && segment.priority === 1))
    .toSorted((a, b) => a.priority - b.priority || a.start - b.start);

  // q2：去掉所有括号段后的主标题
  const mainTitle = removeTrailingTagSegments(outside);

  // 与演唱者同名的括号（【初音ミク】你听见了吗）默认只当演唱者，不进歌名查询；
  // 但名单命中只是「可疑歌名」而不是「绝不可能是歌名」：标题里没有别的可用歌名写法时
  // （歌名恰好与歌者同名，如标题就是【Miku】），仍把它当歌名查询兜底。
  const nonPerformerBrackets = querableBrackets.filter(segment => !isPerformerBracketSegment(segment));
  const bracketCandidates =
    nonPerformerBrackets.length || isQueryableText(normalizeText(mainTitle)) ? nonPerformerBrackets : querableBrackets;

  bracketCandidates.forEach(segment => push(segment.content, "bracket"));

  if (isQueryableText(normalizeText(mainTitle))) push(mainTitle, "main");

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
  if (isQueryableText(normalizeText(unbracketedTitle))) push(unbracketedTitle, "unbracketed");

  // 主歌名：去掉 feat./ft./prod. 参与者标注，例如 "说话 feat. 周杰伦" -> "说话"。
  const featRemoved = outside.replace(CREDIT_SUFFIX_PATTERN, "").trim();

  // 连字符分隔的标题（`歌手 - 歌名` 或 `歌名 - 歌手`）不猜哪边是歌名：
  // 两边都生成查询，靠歌手名/演唱者名/标签过滤掉非歌名的那一边。
  // `Noir - SUP3RN0V4` 与 `TAK - ‘mirror mirror’` 的方向是相反的，猜方向必然错一半。
  const hyphenParts = outside
    .split(/\s+[-–—－]\s+/)
    .map(part => removeTrailingTagSegments(part.replace(/[\s\-–—－]+$/u, "").trim()))
    .filter(Boolean);

  const extraNames = new Set<string>([featRemoved]);
  if (hyphenParts.length > 1) {
    for (const part of hyphenParts) extraNames.add(part);
  }
  // 单段标题保持原行为：只把连字符前的部分当主歌名兜底
  if (hyphenParts.length === 1) {
    extraNames.add(outside.replace(/\s*[-–—－]\s*[^–—－-]*$/, "").trim());
  }

  for (const name of extraNames) {
    if (!name || name === mainTitle || name.length >= mainTitle.length) continue;
    if (!isQueryableText(normalizeText(name))) continue;
    if (isFilterableTagContent(name) || isVersionWordContent(name)) continue;
    if (isPerformerName(name) || matchesArtistName(name, artist)) continue;

    push(name, "main");
  }

  // 长标题常用空格分隔附加信息（`千本樱 初音ミク 中日双语附罗马音 …`）：
  // 第一段通常就是歌名，补一条短查询；歌手段、演唱者段、标签段不单独搜。
  // 含 “/” 的标题交给阶段4 拆分，避免同一段被 main 抢占导致 slashSplit 丢失。
  const firstToken = /[／/]/.test(outside) ? "" : removeTrailingTagSegments(outside.trim().split(/\s+/)[0] ?? "");
  if (
    firstToken &&
    firstToken !== mainTitle &&
    firstToken.length < mainTitle.length &&
    isQueryableText(normalizeText(firstToken)) &&
    !isFilterableTagContent(firstToken) &&
    !isVersionWordContent(firstToken) &&
    !isPerformerName(firstToken) &&
    !matchesArtistName(firstToken, artist)
  ) {
    push(firstToken, "main");
  }

  // q4：主标题 + 歌手；歌名在括号里时退回括号内歌名
  const primaryTitle = mainTitle || bracketCandidates[0]?.content || "";
  const cleanedArtist = getQueryableArtist(artist);
  if (cleanedArtist && isQueryableText(normalizeText(primaryTitle))) {
    push(`${primaryTitle} ${cleanedArtist}`, "mainArtist");
  }

  // B 站稿件的标题常常只写歌名，作者/曲名线索只在 UP 主名里
  // （如 `Nemuinu_official` → `Nemuinu`）；带 B 站常见括号或分隔符时，
  // 补一条 UP 主名查询，让《你听见了吗。？》这类平台条目能被找回。
  if (cleanedArtist && primaryTitle && /[【】/／|｜]/.test(raw) && isQueryableText(normalizeText(cleanedArtist))) {
    push(cleanedArtist, "mainArtist");
  }

  // 歌名 + 歌手：歌名带 “/ 演唱者” 时，整串搜不到平台条目（`0好感度 /重音テト`），
  // 但 `0好感度 sasaki` 能搜到原曲；这里用拆出来的歌名再配一次歌手。
  const titleOnlyForArtist = splitSlashParts(outside)
    .map(part => removeTrailingTagSegments(part.replace(/[\s\-–—|｜/／]+$/u, "").trim()))
    .find(part => part && !isPerformerName(part) && !matchesArtistName(part, artist));
  if (cleanedArtist && titleOnlyForArtist && isQueryableText(normalizeText(titleOnlyForArtist))) {
    push(`${titleOnlyForArtist} ${cleanedArtist}`, "mainArtist");
  }

  // 阶段4：标题里的 “/” 分隔符两边单独搜索。
  // 例：`オーソドキシー / 無來【本家投稿】` -> `オーソドキシー`、`無來`
  // 只在真的含分隔符时才拆，避免给普通标题多生成一条等于主标题的冗余查询。
  const slashSources = [outside, ...bracketCandidates.map(segment => segment.content)];
  const slashParts = new Set<string>();

  for (const source of slashSources) {
    if (!/[／/]/.test(source)) continue;

    for (const part of splitSlashParts(source)) {
      const cleaned = removeTrailingTagSegments(part.replace(/[\s\-–—|｜/／]+$/u, "").trim());
      if (!isQueryableText(normalizeText(cleaned))) continue;
      if (isFilterableTagContent(cleaned) || isVersionWordContent(cleaned)) continue;
      // 分隔符另一边是歌手/演唱者名时不单独搜，否则会搜出歌手的所有歌
      if (isPerformerName(cleaned)) continue;
      if (matchesArtistName(cleaned, artist)) continue;

      slashParts.add(cleaned);
    }
  }

  slashParts.forEach(part => push(part, "slashSplit"));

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

/**
 * 比较用的歌名候选写法：
 * - 括号外的正文（`【GUMI】コンパクトミラ（便携化妆镜）` → `コンパクトミラ`）
 * - "歌手 - 歌名" 用分隔符切开后、且不是歌手名的那几段（`ゆーり - ウレシイ差分` → `ウレシイ差分`）
 * - 正式别名括号的内容（`《歌姬失格》` → `歌姬失格`）
 * 正文为空时，退而使用所有括号内容。
 *
 * 【】[] 里通常是演唱者/UP 主/标签，（）里常是中文译名或 feat. 名，
 * 这些只当补充信息，不能作为独立写法 —— 否则「Happy」能靠 HAPPY SABUN 的子串拿到高分，
 * 「【AI爱莉】便携化妆镜」也能靠中文译名拿到满分。
 */
const TITLE_SPLIT_PATTERN = /\s+[-–—|｜/／]\s+/;

/**
 * “/” 分隔符两边：半角 / 只在至少一侧有空格时拆，避免拆坏 AC/DC；
 * 全角 ／ 直接拆。查询词生成和候选打分必须用同一套规则，否则搜到的候选会被相似度过滤掉。
 */
const SLASH_SPLIT_PATTERN = /\s*／\s*|\s+\/\s*|\s*\/\s+/;

function splitSlashParts(value?: string): string[] {
  return (value ?? "")
    .split(SLASH_SPLIT_PATTERN)
    .map(part => part.trim())
    .filter(Boolean);
}

/**
 * 标题末尾的参与者标注：`歌名 feat. 歌手` / `歌名 prod. 制作人`。
 *
 * 真实标题里标注的写法很杂：
 * - `feat. 周杰伦` / `feat 周杰伦` / `featuring 周杰伦`
 * - `ft.重音テト`（点后没有空格，常见于日文标题）
 * - 用全角空格（U+3000）分隔的 `ft.重音テト`
 *
 * 所以标注词后面允许「点 + 可选空白」或「至少一个空白」，
 * 而不是要求固定的 `空格 + 标注 + 空格`。`producer` 这类词没有点也没有
 * 空白分隔，不会被误当成标注。
 */
const CREDIT_SUFFIX_PATTERN = /\s+(?:feat(?:uring)?|ft|prod)(?:\.\s*|\s+)[\p{L}\p{N}].*$/iu;

/** priority 1 的括号（《》〈〉「」『』）是正式歌名引用 */
const FORMAL_BRACKET_PRIORITY = 1;

/**
 * 书名号里写的是歌名本身（《Miku》），即使与演唱者同名也要保留；
 * 其他括号里的演唱者名（【初音ミク】你听见了吗）才需要排除。
 */
function isPerformerBracketSegment(segment: BracketSegment) {
  return segment.priority !== FORMAL_BRACKET_PRIORITY && isPerformerName(segment.content);
}

/** 单字歌名（如 Ado 的《唱》）必须保留，不能因为长度被丢掉 */
const MIN_TITLE_VARIANT_LENGTH = 1;

/** 正文写法达到这个分数后，不再用括号里的译名/原名参与比较 */
const SECONDARY_VARIANT_SKIP_THRESHOLD = 0.8;

function getTitleVariants(title?: string, artist?: string, options: { includeHead?: boolean } = {}): string[] {
  const raw = title?.trim();
  if (!raw) return [];

  const segments = parseBracketSegments(raw);
  const outside = removeBracketSegments(raw, segments);
  const outsideNormalized = normalizeText(outside);
  const variants = new Set<string>();
  const artistNormalized = normalizeText(artist);

  const isArtistSegment = (part: string) => {
    if (isPerformerName(part)) return true;
    if (!artistNormalized) return false;

    const normalized = normalizeText(part);
    if (!normalized) return false;
    if (normalized === artistNormalized) return true;

    // `MIMI feat. ヰ世界情緒`：剥掉参与者标注后只剩歌手名，整段都是歌手信息
    const withoutCredit = normalizeText(part.replace(CREDIT_SUFFIX_PATTERN, ""));
    if (withoutCredit && withoutCredit !== normalized) {
      if (withoutCredit === artistNormalized || artistNormalized.includes(withoutCredit)) return true;
    }

    // 容忍 `Noir` vs `Noir_诺亚尔` 这类带后缀的 UP 主名；
    // 只在段足够长时启用包含判断，避免把歌名里的短词误当成歌手
    if (normalized.length >= 3 && (artistNormalized.includes(normalized) || normalized.includes(artistNormalized))) {
      return true;
    }

    return false;
  };

  const addPartVariant = (part: string) => {
    const normalized = normalizeText(part);
    if (normalized.length < MIN_TITLE_VARIANT_LENGTH) return;
    // 歌手 / 参与者段不能当成歌名，否则歌手同名歌曲会拿满分
    if (isArtistSegment(part)) return;

    variants.add(normalized);
  };

  /**
   * 分隔段各自剥离参与者标注。
   * `歌手 - 歌名 feat. 嘉宾` 的第二段只有剥掉 feat. 之后才等于平台收录的歌名，
   * 否则整段带着「feat嘉宾」参与相似度比较，正确候选会被拉低到门槛以下。
   */
  const addSegmentVariants = (segment: string) => {
    addPartVariant(segment);

    const withoutCredit = segment.replace(CREDIT_SUFFIX_PATTERN, "");
    if (withoutCredit !== segment) addPartVariant(withoutCredit);
  };

  if (outsideNormalized.length >= MIN_TITLE_VARIANT_LENGTH) {
    variants.add(outsideNormalized);

    for (const part of outside.split(TITLE_SPLIT_PATTERN)) {
      addSegmentVariants(part);
    }

    // “/” 分隔符两边也要能对上，否则阶段4搜到的候选会被相似度过滤掉
    for (const part of splitSlashParts(outside)) {
      addSegmentVariants(part);
    }

    // `千本桜 feat. 初音ミク` 去掉参与者标注后才是平台收录的歌名。
    // 短歌名（3 个汉字）对上长标题时会被占比门槛拦掉，所以写法侧也要剥一次。
    const withoutCredit = outside.replace(CREDIT_SUFFIX_PATTERN, "");
    if (withoutCredit !== outside) addPartVariant(withoutCredit);

    // 长标题里的歌名头部（`千本樱 初音ミク 中日双语…` -> `千本樱`）。
    // 只对目标标题启用：候选名的首段可能是任意短词，加进来会误配。
    if (options.includeHead) {
      const head = getHeadTitleVariant(raw, artist);
      if (head) variants.add(head);
    }
  }

  // 正式别名括号的内容就是歌名本身，始终参与比较
  for (const segment of segments) {
    if (segment.priority !== FORMAL_BRACKET_PRIORITY) continue;
    if (!isMeaningfulBracketContent(segment.content)) continue;

    const normalized = normalizeText(segment.content);
    if (normalized.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(normalized);
  }

  // 版本标签括号（如 `(Best Friend Remix)`、`(Live版)`）也参与比较：
  // 候选名把版本信息写在括号里时，不能因为括号被移除就丢掉版本差异。
  for (const segment of segments) {
    if (!isMeaningfulBracketContent(segment.content)) continue;
    if (!isVersionWordContent(segment.content)) continue;
    if (isFilterableTagContent(segment.content)) continue;
    if (isPerformerBracketSegment(segment)) continue;

    const normalized = normalizeText(segment.content);
    if (normalized.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(normalized);
  }

  // 正文为空时，其余括号内容也作为歌名（如《4K》、【MV】这类整首标题都在括号里的情况）
  if (!variants.size) {
    for (const segment of segments) {
      if (!isMeaningfulBracketContent(segment.content)) continue;

      const normalized = normalizeText(segment.content);
      if (normalized.length >= MIN_TITLE_VARIANT_LENGTH) variants.add(normalized);
    }
  }

  return [...variants];
}

/** 歌名相似度：完全相等 1；包含关系 0.8~1；其他用 bigram Dice */
function nameSimilarity(a: string, b: string) {
  if (!a || !b) return 0;
  if (a === b) return 1;

  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;

  // 短串至少要占长串三分之一，否则 "Happy" 这种短词出现在长标题里就能白拿 0.8 分
  if (shorter.length >= 2 && longer.includes(shorter) && shorter.length * 3 >= longer.length) {
    return 0.8 + 0.2 * (shorter.length / longer.length);
  }

  return diceCoefficient(a, b);
}

/**
 * 次优先写法：圆括号里的原名/译名（`晴天 (Sunny Day)` 的 `Sunny Day`）。
 * 平台常用英文名收录同一首歌，所以它要参与比较；
 * 但它单独作为主写法会引入误判（「Happy」靠 HAPPY SABUN 拿分），
 * 因此只在正文写法都没对上、且括号内容与候选名精确相等时才使用。
 */
function getSecondaryTitleVariants(title?: string, artist?: string): string[] {
  const raw = title?.trim();
  if (!raw) return [];

  const artistNormalized = normalizeText(artist);

  return (
    parseBracketSegments(raw)
      .filter(segment => segment.priority !== FORMAL_BRACKET_PRIORITY)
      .filter(segment => isMeaningfulBracketContent(segment.content))
      .filter(segment => !isFilterableTagContent(segment.content))
      .filter(segment => !isVersionWordContent(segment.content))
      .map(segment => normalizeText(segment.content))
      .filter(normalized => normalized.length >= MIN_TITLE_VARIANT_LENGTH)
      // 括号里是演唱者名时不能当歌名
      .filter(normalized => !PERFORMER_NAME_SET.has(normalized))
      // 括号里是歌手名时不能当歌名，否则同名于歌手的歌曲会拿满分
      .filter(normalized => !artistNormalized || normalized !== artistNormalized)
  );
}

/**
 * 次优先写法只接受精确相等：别名/译名是同一首歌的另一个完整名字，不是它的片段。
 * allowSecondary 为 false（候选歌手对不上）时不启用次优先，
 * 避免「【AI爱莉】便携化妆镜」这类翻唱候选靠括号里的中文译名拿满分。
 */
function titleSimilarity(
  title: string | undefined,
  candidateName: string | undefined,
  artist?: string,
  options: { allowSecondary?: boolean; candidateAliases?: string[]; translatedTitles?: string[] } = {},
) {
  const titleVariants = [
    ...getTitleVariants(title, artist, { includeHead: true }),
    ...(options.translatedTitles ?? []).flatMap(translated => getTitleVariants(translated, artist)),
  ];
  const candidateVariants = [
    ...getTitleVariants(candidateName),
    ...(options.candidateAliases ?? []).flatMap(alias => getTitleVariants(alias)),
  ];
  if (!titleVariants.length || !candidateVariants.length) return 0;

  let best = 0;
  for (const a of titleVariants) {
    for (const b of candidateVariants) best = Math.max(best, nameSimilarity(a, b));
  }

  // 候选名括号里的译名/原名与目标主写法精确相等（`Execution Clap（处刑鼓掌）`）：
  // 同一首歌的不同语言标题不能因为候选正文是英文就判为不匹配。
  const titleVariantSet = new Set(titleVariants);
  for (const variant of getSecondaryTitleVariants(candidateName)) {
    if (titleVariantSet.has(variant)) return 1;
  }

  // 平台别名/译名与标题括号里的歌名精确相等（`【病名为爱】…` vs transNames `病名为爱`）：
  // 别名来自平台自身，可信度高于普通候选名，不受 allowSecondary 限制。
  const candidateAliasSet = new Set((options.candidateAliases ?? []).flatMap(alias => getTitleVariants(alias)));
  if (candidateAliasSet.size) {
    for (const variant of getSecondaryTitleVariants(title, artist)) {
      if (candidateAliasSet.has(variant)) return 1;
    }
  }

  // 正文写法已经命中，或不允许次优先时，直接用正文分数
  if (best >= SECONDARY_VARIANT_SKIP_THRESHOLD || !options.allowSecondary) return best;

  const candidateSet = new Set(candidateVariants);
  for (const variant of getSecondaryTitleVariants(title, artist)) {
    // 必须精确相等：「晴天 (Sunny Day)」→ Sunny Day 成立，
    // 「ウレシイ差分（HAPPY SABUN）」→ Happy 不成立
    if (candidateSet.has(variant)) return 1;
  }

  return best;
}

function extractVersionTags(title?: string) {
  const tags = new Set<string>();
  if (!normalizeText(title)) return tags;

  VERSION_WORDS.forEach(word => {
    if (containsTag(title, word)) tags.add(normalizeText(word));
  });

  return tags;
}

function versionsMatch(target: Set<string>, candidate: Set<string>) {
  if (!target.size && !candidate.size) return true;
  if (!target.size || !candidate.size) return false;

  return [...target].some(tag => candidate.has(tag));
}

/**
 * 纯伴奏类版本标记。这类版本没有人声歌词，不能作为正常歌曲的歌词来源
 * （平台有时会给伴奏条目也挂上歌词，或者只有间奏占位）。
 * 目标标题本身就要伴奏版时不排除。
 */
const INSTRUMENTAL_VERSION_TAGS = ["伴奏", "instrumental", "offvocal", "karaoke", "カラオケ"].map(tag =>
  normalizeText(tag),
);

/** 候选是否是被排除的纯伴奏版本 */
function isUnwantedInstrumental(targetVersions: Set<string>, candidateName: string) {
  const candidateVersions = extractVersionTags(candidateName);
  const wantsInstrumental = INSTRUMENTAL_VERSION_TAGS.some(tag => targetVersions.has(tag));
  if (wantsInstrumental) return false;

  return INSTRUMENTAL_VERSION_TAGS.some(tag => candidateVersions.has(tag));
}

/**
 * 翻唱 / 中文填词 / 八音盒等版本：歌词和原曲不是同一份（填词版整首词都换了），
 * 目标标题没有声明是这类版本时不能拿来当目标歌的歌词。
 */
const COVER_VERSION_TAGS = ["翻唱", "cover", "填词", "中文填词", "八音盒", "music box", "中译版", "中译"].map(tag =>
  normalizeText(tag),
);

function isUnwantedCoverVersion(targetVersions: Set<string>, candidateName: string) {
  const candidateVersions = extractVersionTags(candidateName);
  const wantsCover = COVER_VERSION_TAGS.some(tag => targetVersions.has(tag));
  if (wantsCover) return false;

  return COVER_VERSION_TAGS.some(tag => candidateVersions.has(tag));
}

/**
 * slashSplit 的前缀校验：候选正名必须是查询词开头。
 * 例外：候选名括号里写着这个查询词（`Execution Clap（处刑鼓掌）`），说明平台把中译名
 * 放在括号里，正名是英文；这种候选应该放行，否则跨语言标题永远搜不到。
 */
function isSlashSplitCandidate(candidate: LyricsCandidate, coreName: string) {
  const queryCore = normalizeText(candidate.query);
  if (!queryCore) return false;
  if (coreName.startsWith(queryCore)) return true;

  return getSecondaryTitleVariants(candidate.name).some(
    variant => variant === queryCore || variant.startsWith(queryCore),
  );
}

function artistMatches(targetArtist: string | undefined, artists: string[]) {
  const target = normalizeText(targetArtist);
  if (!target) return false;

  return artists.some(artist => {
    const name = normalizeText(artist);

    return Boolean(name) && (name.includes(target) || target.includes(name));
  });
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 歌手名是否直接写在标题里：B 站很多稿件由搬运/翻译账号上传（`阿赫official`、
 * `苏维埃冰棺中的伊利亚`），UP 主名不是原曲作者，但标题里经常写着制作人/歌手名
 * （`【初音ミク】…【DECO*27】`、`【中日字幕/はろける】…`）。
 * 演唱者名（初音ミク、重音テト 等）不算：几乎每首歌的候选都带它们。
 */
function artistMentionedInTitle(title: string | undefined, artist?: string) {
  const raw = artist?.trim();
  if (!raw || !title) return false;
  if (isPerformerName(raw)) return false;

  const normalized = normalizeText(raw);
  if (!normalized || normalized.length < 2) return false;

  // 短拉丁名按整词匹配，避免 `bk` 命中 book、`dj` 命中 adjust 这类子串误伤
  if (/^[a-z0-9]+$/.test(normalized)) {
    if (normalized.length < 3) return false;

    // 驼峰/分隔词取首字母缩写（AnythingBecomeMoe → ABM）对比标题里的简称
    const words = raw
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .split(/[\s_-]+/)
      .filter(Boolean);
    if (words.length >= 2 && words.every(word => /^[A-Za-z][A-Za-z0-9]*$/.test(word))) {
      const initials = words
        .map(word => word[0])
        .join("")
        .toLowerCase();
      if (
        initials.length >= 2 &&
        new RegExp(`(?<![a-z0-9])${escapeRegExp(initials)}(?![a-z0-9])`).test(normalizeTagText(title))
      ) {
        return true;
      }
    }

    const ascii = normalizeTagText(raw).trim();
    if (!ascii) return false;

    const pattern = new RegExp(`(?<![a-z0-9])${escapeRegExp(ascii).replace(/\s+/g, "\\s+")}(?![a-z0-9])`);
    return pattern.test(normalizeTagText(title));
  }

  return normalizeText(title).includes(normalized);
}

/**
 * 标题里明确列出的演唱者中有几个出现在候选歌手列表里。
 * 单个演唱者几乎每首歌都会出现，不具区分度；标题同时写了两位以上演唱者时
 * （`【初音ミク、鏡音リン、GUMI】`），候选把这些人声都列出来才是原曲而不是翻唱。
 */
function countTitlePerformerMatches(title: string | undefined, artists: string[]) {
  if (!title) return 0;

  const normalizedTitle = normalizeText(title);
  const matched = new Set<string>();
  for (const artist of artists) {
    if (!isPerformerName(artist)) continue;
    const normalized = normalizeText(artist);
    if (normalized && normalizedTitle.includes(normalized)) matched.add(normalized);
  }

  return matched.size;
}

function isValidDuration(value?: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function getDurationDiff(candidateDuration?: number, targetDuration?: number) {
  if (!isValidDuration(candidateDuration) || !isValidDuration(targetDuration)) return undefined;

  return Math.abs(candidateDuration - targetDuration);
}

/**
 * UP 主名转搜索用歌手名：B 站账号常带平台后缀（`sasaki__official`、`MIMI_music`、
 * `r-906_arukuremu`），直接用整串搜不到平台条目，去掉后缀再搜。
 */
function getQueryableArtist(artist?: string) {
  const raw = artist?.trim();
  if (!raw) return "";

  const cleaned = raw
    .replace(/[_\-–—\s]+(official|music|channel|ch|jp|p|officialchannel|_official)$/i, "")
    .replace(/[_]+/g, " ")
    .trim();

  return cleaned || raw;
}

/**
 * 标题里的「歌名头部」：正文第一个空格前的片段。
 * 长标题常是 `千本樱 初音ミク 中日双语附罗马音 …`，歌名只占开头一段，
 * 用整串算相似度会被后面的描述词稀释到 0.1，必须单独取出来比。
 * 第一段是歌手/演唱者名时不返回，避免拿歌手名去匹配。
 */
function getHeadTitleVariant(title?: string, artist?: string) {
  const raw = title?.trim();
  if (!raw) return "";

  const outside = removeBracketSegments(raw, parseBracketSegments(raw));
  const head = removeTrailingTagSegments(outside.trim().split(/\s+/)[0] ?? "");
  const normalized = normalizeText(head);
  if (!normalized || !isQueryableText(normalized)) return "";
  if (isPerformerName(head) || matchesArtistName(head, artist)) return "";

  return normalized;
}

/**
 * 跨语言标题的强匹配：平台原曲名是英文（`Execution Clap`），B 站标题是中文
 * （`处刑鼓掌 / Kasane teto`）。标题里的“/”拆出来的中文查询词能搜到它，
 * 歌手和时长也都对得上，就按同一首歌处理。
 *
 * 只对 slashSplit 查询生效，且必须同时满足歌手匹配 + 时长差 ≤5 秒，
 * 避免把同一位制作人的其他歌也当成目标。
 */
const CROSS_LANGUAGE_DURATION_TOLERANCE = 5;

function isCrossLanguageSlashMatch(scored: ScoredCandidate) {
  return (
    scored.candidate.queryType === "slashSplit" &&
    scored.artistMatch &&
    scored.durationDiff !== undefined &&
    scored.durationDiff <= CROSS_LANGUAGE_DURATION_TOLERANCE
  );
}

/**
 * 标题括号里写着制作人/社团名（`『像素下坠』【NONEP】`），平台条目是外文原名
 * （`Pixel Down` / NONEP）：候选歌手与括号内容精确相等且时长对得上，视为同一首。
 *
 * 演唱者名（初音ミク 等）不算：几乎每首歌的候选歌手都含它，会把无关歌曲拉进来。
 */
/**
 * 制作人括号匹配的相似度：能过歌名命中门槛（0.8），但低于真正歌名匹配（1），
 * 避免同一制作人的其他歌靠时长更接近抢走正确候选。
 */
const PRODUCER_BRACKET_SIMILARITY = 0.85;

function hasProducerBracketMatch(title: string, candidateArtists: string[], durationDiff?: number) {
  if (durationDiff === undefined || durationDiff > MAX_DURATION_DIFF) return false;

  const artistSet = new Set(candidateArtists.map(name => normalizeText(name)).filter(Boolean));

  return (
    parseBracketSegments(title)
      // 书名号（《》等）里是歌名，不是制作人；否则《Sucker》会把歌手叫 Sucker 的候选错当匹配
      .filter(segment => segment.priority !== FORMAL_BRACKET_PRIORITY)
      .filter(segment => isMeaningfulBracketContent(segment.content))
      .filter(segment => !isPerformerName(segment.content))
      .some(segment => artistSet.has(normalizeText(segment.content)))
  );
}

function scoreCandidate(candidate: LyricsCandidate, hints: LyricsMatchHints): ScoredCandidate {
  const coreName = extractCoreTitle(candidate.name);

  const artistMatch =
    artistMatches(hints.artist, candidate.artists) ||
    candidate.artists.some(artist => artistMentionedInTitle(hints.title, artist)) ||
    countTitlePerformerMatches(hints.title, candidate.artists) >= 2;

  // 阶段2 的括号查询词本身就是「标题里的候选歌名」：用它搜到的候选如果和这个查询词一致，
  // 说明平台收录的就是括号里的名字。主标题写法（如「第一季片头曲完整版」）反而对不上，
  // 只看主标题会把正确候选误杀。
  //
  // 但括号内容也可能是描述词（`原创曲`），所以要求查询词出现在候选歌名**开头**：
  // 真歌名会作为平台标题的开头（`Dive Back In Time`），描述词只会出现在末尾
  // （`我命不由天 - 原创曲`）。与 slashSplit 的前缀规则保持一致。
  const bracketQuery = candidate.queryType === "bracket" ? normalizeText(candidate.query) : "";
  const bracketQuerySimilarity =
    bracketQuery && coreName.startsWith(bracketQuery) ? nameSimilarity(bracketQuery, coreName) : 0;
  const durationDiff = getDurationDiff(candidate.duration, hints.duration);
  const crossLanguageMatch =
    candidate.queryType === "slashSplit" &&
    artistMatch &&
    durationDiff !== undefined &&
    durationDiff <= CROSS_LANGUAGE_DURATION_TOLERANCE;
  const producerBracketMatch = hasProducerBracketMatch(hints.title, candidate.artists, durationDiff);

  return {
    artistMatch,
    candidate,
    coreName,
    durationDiff,
    // 主分：标题各写法与候选各写法的最优相似度；
    // 副分：完整核心名相似度，用于同分时区分「正式别名」这类更贴合的候选。
    fullNameSimilarity: nameSimilarity(extractCoreTitle(hints.title), coreName),
    hitCount: candidate.hitCount ?? 1,
    // 别名/译名兜底只在歌手对得上时启用，避免翻唱版抢走原曲歌词。
    // 制作人括号匹配只是次级信号（同一制作人有很多首歌），分数低于真正歌名匹配。
    nameSimilarity: Math.max(
      titleSimilarity(hints.title, candidate.name, hints.artist, {
        allowSecondary: artistMatch,
        candidateAliases: candidate.aliases,
        translatedTitles: hints.translatedTitles,
      }),
      bracketQuerySimilarity,
      crossLanguageMatch ? 1 : 0,
      producerBracketMatch ? PRODUCER_BRACKET_SIMILARITY : 0,
    ),
    queryPriority: QUERY_PRIORITY[candidate.queryType],
    sourcePriority: SOURCE_PRIORITY[candidate.source],
    versionMatch: versionsMatch(extractVersionTags(hints.title), extractVersionTags(candidate.name)),
  };
}

function compareScored(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    // 歌手对得上时优先：同名翻唱/填词很多，歌手信息是最强的区分信号
    Number(b.artistMatch) - Number(a.artistMatch) ||
    // 版本标签（Remix / Live 等）对不上时不能靠命中次数盖过
    Number(b.versionMatch) - Number(a.versionMatch) ||
    // 歌名相似度相同时，被更多查询词搜到的候选更可信
    b.hitCount - a.hitCount ||
    b.fullNameSimilarity - a.fullNameSimilarity ||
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
  const targetVersions = extractVersionTags(hints.title);

  return candidates
    .map(candidate => scoreCandidate(candidate, hints))
    .filter(scored => {
      if (scored.nameSimilarity < 0.8) return false;

      // 目标不是伴奏版时，纯伴奏候选直接排除：它没有人声歌词
      if (isUnwantedInstrumental(targetVersions, scored.candidate.name)) return false;

      // 目标不是翻唱/填词版时，这类版本的歌词不是原曲歌词
      if (isUnwantedCoverVersion(targetVersions, scored.candidate.name)) return false;

      // 阶段4 的 “/” 拆分查询只用来找歌名：拆分片段必须出现在候选歌名的开头。
      // 歌姬名/歌手名只会出现在候选名的中间或 feat./& 之后
      // （`スプリットダンス / 初音ミク・重音テト`），以它搜到的往往是这位歌手的别的歌。
      // 用结构判断而不是歌姬名单，避免把「歌名里带人名」的正常歌曲误杀。
      if (
        scored.candidate.queryType === "slashSplit" &&
        !isSlashSplitCandidate(scored.candidate, scored.coreName) &&
        !isCrossLanguageSlashMatch(scored)
      ) {
        return false;
      }

      // 只有"纯标签名"（MV、录音棚等）才需要主标题完全等于它；
      // 歌名里带 feat./prod. 这类词但仍有实际歌名的候选不能误杀。
      if (isTagOnlyName(scored.coreName)) {
        return normalizedTitle === scored.coreName;
      }

      return true;
    })
    .toSorted(compareScored);
}

/**
 * 低置信兜底排序：所有阶段都没有合格候选时使用。
 *
 * 不设歌名相似度门槛、也不看时长差，只排除结构上不可能提供歌词的候选
 * （伴奏版、纯标签名、slashSplit 误配），其余按置信度从高到低排列。
 * 调用方取最前面的候选尝试拉歌词：宁可给一个不确定的匹配，也不直接判定无歌词。
 *
 * 歌手匹配的候选优先尝试：合并多平台后同名但歌手不匹配的候选变多
 * （如酷狗里同名不同歌的作品），不能因为歌名更相似就抢先于歌手对得上的候选；
 * 没有歌手匹配的候选仍保留在后面兜底。
 */
/** 低置信兜底的最低歌名相似度：低于这个值说明只是沾了点边，不能当歌词用 */
const FALLBACK_MIN_SIMILARITY = 0.65;

/**
 * 兜底阶段的时长上限：正常阶段是 ±15 秒，兜底放宽到 90 秒以覆盖
 * 视频带长 intro/outro 的情况（Still Shining 差 57 秒），
 * 但 170 秒这种明显不是同一首的直接排除。
 */
const FALLBACK_MAX_DURATION_DIFF = 90;

/** 同歌手 + 时长差在这个范围内，允许跨语言标题（`mirror mirror` vs `ミラーミラー`） */
const FALLBACK_ARTIST_DURATION_TOLERANCE = 20;

/**
 * 同歌手且时长几乎相同（≤5 秒）时的强匹配：
 * `0好感度` 与平台原名 `0ハート (feat. 重音テト) [Full Ver.]` 是同一首，
 * 但中文译名和日文原名没有任何字面重合，只能靠歌手 + 时长确认。
 */
const FALLBACK_ARTIST_EXACT_TOLERANCE = 5;

/**
 * 标题/候选名里的参与者集合：feat./ft. 后面的名字，以及标题里单独成段的演唱者名。
 * 跨语言译名（`0好感度` vs `0ハート`、`mirror mirror` vs `ミラーミラー`）字面可能毫无重合，
 * 但演唱者/合作者往往原样保留，这是判断「同一首」最可靠的结构信号。
 */
const FEAT_CREDIT_PATTERN = /(?:feat(?:uring)?|ft)\.?\s*([^)\]】）]*)/i;

function getParticipants(value?: string) {
  const participants = new Set<string>();
  const raw = value?.trim();
  if (!raw) return participants;

  const feat = raw.match(FEAT_CREDIT_PATTERN);
  if (feat?.[1]) {
    for (const part of feat[1].split(/[,，、&/／]+/)) {
      const normalized = normalizeText(part);
      if (normalized) participants.add(normalized);
    }
  }

  const outside = removeBracketSegments(raw, parseBracketSegments(raw));
  for (const part of splitSlashParts(outside)) {
    if (isPerformerName(part)) participants.add(normalizeText(part));
  }

  return participants;
}

function sharesParticipant(a: Set<string>, b: Set<string>) {
  for (const name of a) {
    if (b.has(name)) return true;
  }

  return false;
}

export function rankFallbackCandidates(candidates: LyricsCandidate[], hints: LyricsMatchHints) {
  const normalizedTitle = normalizeText(hints.title);
  const targetVersions = extractVersionTags(hints.title);
  const targetParticipants = getParticipants(hints.title);

  /**
   * 同一首歌的跨语言写法，满足其一即可：
   * 1. 双方都带参与者标注（feat./演唱者）且有交集，时长差 ≤20 秒
   *    （`0好感度` vs `0ハート (feat. 重音テト)`、`mirror mirror` vs `ミラーミラー`）
   * 2. 候选是「括号里的拉丁标题」搜到的日文原名，且时长几乎相同（≤5 秒）
   *    （`CHU-CHU DRAIN` vs `チューチュードレイン`）
   *
   * 两种情况都要求歌手对得上。没有参与者标注、也不是拉丁括号命中的候选
   * （同歌手同时长的另一首歌）不会被放宽。
   */
  const isLatinQuery = (query?: string) => Boolean(query) && /^[\x20-\x7E]+$/.test(query!) && /[a-z]/i.test(query!);

  const isCrossLanguageSameSong = (scored: ScoredCandidate) => {
    if (scored.durationDiff === undefined) return false;

    if (targetParticipants.size && sharesParticipant(targetParticipants, getParticipants(scored.candidate.name))) {
      return scored.durationDiff <= FALLBACK_ARTIST_DURATION_TOLERANCE;
    }

    return (
      scored.candidate.queryType === "bracket" &&
      isLatinQuery(scored.candidate.query) &&
      scored.durationDiff <= FALLBACK_ARTIST_EXACT_TOLERANCE
    );
  };

  return candidates
    .map(candidate => {
      const scored = scoreCandidate(candidate, hints);

      // 跨语言译名（`0好感度` vs `0ハート`、`mirror mirror` vs `ミラーミラー`）：
      // 歌名文字对不上，但歌手、参与者（feat.）和时长都能对上时视为同一首。
      if (scored.artistMatch && isCrossLanguageSameSong(scored)) {
        scored.nameSimilarity = 1;
      }

      return scored;
    })
    .filter(scored => {
      const artistConfirmed = scored.artistMatch && isCrossLanguageSameSong(scored);

      // 兜底也不能只看「沾边」：至少要有像样的歌名相似度，
      // 否则「×××イド」和「初音ミクの消失」靠「初音ミク」几个字就能撞上。
      // 同歌手 + 时长几乎一致的跨语言译名例外（`0好感度` vs `0ハート`）。
      if (scored.nameSimilarity < FALLBACK_MIN_SIMILARITY && !artistConfirmed) return false;

      // 时长差过大的不可能是同一首（视频 intro/outro 一般不会超过 90 秒）
      if (scored.durationDiff !== undefined && scored.durationDiff > FALLBACK_MAX_DURATION_DIFF) return false;

      // 目标不是伴奏版时，伴奏候选没有人声歌词
      if (isUnwantedInstrumental(targetVersions, scored.candidate.name)) return false;

      // 目标不是翻唱/填词版时，这类版本的歌词不是原曲歌词
      if (isUnwantedCoverVersion(targetVersions, scored.candidate.name)) return false;

      if (
        scored.candidate.queryType === "slashSplit" &&
        !isSlashSplitCandidate(scored.candidate, scored.coreName) &&
        !isCrossLanguageSlashMatch(scored)
      ) {
        return false;
      }

      if (isTagOnlyName(scored.coreName)) {
        return normalizedTitle === scored.coreName;
      }

      return true;
    })
    .toSorted((a, b) => Number(b.artistMatch) - Number(a.artistMatch) || compareBySelection(a, b));
}

export function compareBySelection(a: ScoredCandidate, b: ScoredCandidate) {
  return (
    b.nameSimilarity - a.nameSimilarity ||
    // 与 compareScored 一致：歌手对得上时优先于命中次数
    Number(b.artistMatch) - Number(a.artistMatch) ||
    // 版本标签对不上时优先选版本一致的候选
    Number(b.versionMatch) - Number(a.versionMatch) ||
    // 歌名相同时，被更多查询词搜到的候选更可信
    b.hitCount - a.hitCount ||
    b.fullNameSimilarity - a.fullNameSimilarity ||
    b.queryPriority - a.queryPriority ||
    b.sourcePriority - a.sourcePriority ||
    (a.durationDiff ?? Number.POSITIVE_INFINITY) - (b.durationDiff ?? Number.POSITIVE_INFINITY)
  );
}

/** 时长差上限：超过这个值的候选视为不同版本/不同歌曲，不参与选择 */
export const MAX_DURATION_DIFF = 15;

/**
 * 歌名命中且歌手匹配时放宽的时长上限：官方 MV 经常比平台音源多十几秒
 * intro/outro（`ワンダー` 198s vs 180s），不能因为差 18 秒就丢掉正确条目。
 */
const STRONG_MATCH_DURATION_DIFF = 30;

/**
 * 歌名不完全一致且歌手对不上时的时长容差：
 * 类似「好感度 (I need you)」对「0好感度」这种部分匹配的歌曲，时差大说明多半不是同一首。
 * 超过这个容差就降级到低置信兜底，让歌手匹配的跨语言候选（0好感度 vs 0ハート）有机会胜出。
 */
const PARTIAL_MATCH_MAX_DURATION_DIFF = 5;

/**
 * 歌名相似度 Top5 -> 时长差排序。
 * 歌手匹配的候选优先于仅时长接近的候选；时长差在 2 秒内的候选视为同档优先，
 * 短歌容差 2 秒，长歌 10 秒。普通候选时长差超过 15 秒排除，歌名命中且歌手
 * 匹配时放宽到 30 秒，只保留「时长未知」的候选可试。
 *
 * 多个平台合并后候选变多，同名候选可能同时被多个查询词命中而挤占 Top5。
 * 这里先按「时长是否有效」收敛候选池，再做 Top5 截断：时差明显的同名候选
 * 不会把时长对得上的原曲挤出正常选择；只有没有任何有效时长候选时才退回
 * 全局 Top5，保持原行为。
 *
 * 歌名不是完全一致又对不上歌手时，只接受 5 秒内的时长差（如「好感度」对「0好感度」），
 * 否则降级到低置信兜底；完全同名或歌手匹配的候选仍沿用 15/30 秒容差。
 */
export function orderCandidates(scored: ScoredCandidate[], targetDuration?: number) {
  if (!isValidDuration(targetDuration)) return scored.slice(0, 5);

  const withDuration = scored.filter(item => item.durationDiff !== undefined);
  const tolerance = targetDuration >= 300 ? 10 : 2;
  const valid = withDuration.filter(item => {
    const diff = item.durationDiff as number;

    if (diff <= MAX_DURATION_DIFF) {
      if (!item.artistMatch && item.nameSimilarity < 0.999 && diff > PARTIAL_MATCH_MAX_DURATION_DIFF) return false;

      return true;
    }

    return item.artistMatch && item.nameSimilarity >= 0.9 && diff <= STRONG_MATCH_DURATION_DIFF;
  });

  if (!withDuration.length) {
    // 没有一条带时长的候选：维持原行为，取排序前 5
    return scored.slice(0, 5);
  }
  // 带时长的候选全都超出容差：只剩「时长未知」的候选可试；未知不等于错误
  if (!valid.length) return scored.filter(item => item.durationDiff === undefined).slice(0, 5);

  // 有候选带时长时，优先在时长有效的候选里挑，Top5 只截这里；时差明显的
  // 同名候选（哪怕命中次数更高）不占名额
  const durationPool = valid.slice(0, 5);
  const artistMatched = durationPool.filter(item => item.artistMatch);
  const durationPoolUsed = artistMatched.length ? artistMatched : durationPool;
  const noDuration = scored.filter(item => item.durationDiff === undefined);
  const topSimilarity = Math.max(...durationPoolUsed.map(item => item.nameSimilarity));
  const similarityPool = durationPoolUsed.filter(item => item.nameSimilarity >= topSimilarity - 0.001);
  const withinTolerance = similarityPool.filter(item => (item.durationDiff as number) <= tolerance);
  const basePool = withinTolerance.length ? withinTolerance : similarityPool;
  const minDiff = Math.min(...basePool.map(item => item.durationDiff as number));
  const near = basePool.filter(item => (item.durationDiff as number) <= minDiff + 2);
  const nearSet = new Set(near);

  // 剩余有效候选按时长差排列，再接「时长未知」候选；整体截断在 10 个内，避免
  // 多平台候选池导致正常阶段逐个拉歌词的次数过多。
  const remainingValid = valid
    .filter(item => !nearSet.has(item))
    .toSorted((a, b) => (a.durationDiff as number) - (b.durationDiff as number) || compareBySelection(a, b));

  return [...near.toSorted(compareBySelection), ...remainingValid, ...noDuration].slice(0, 10);
}

function getCandidateKey(candidate: LyricsCandidate) {
  const hasId = typeof candidate.id === "string" ? Boolean(candidate.id) : candidate.id > 0;
  if (hasId) return `${candidate.source}:${candidate.id}`;

  return `${candidate.source}:${normalizeText(candidate.name)}:${normalizeText(candidate.artists.join("/"))}:${candidate.duration ?? ""}`;
}

/**
 * 合并重复候选并累计命中次数。
 * 同一首歌被多个查询词搜到时 hitCount 会大于 1，说明它在多个切词角度下都成立，
 * 比只被一个查询词搜到的候选更可信 —— 排序时据此加权。
 * 保留首个候选的其余字段（歌词、查询词等），只累加命中次数。
 */
export function dedupeCandidates(candidates: LyricsCandidate[]) {
  const map = new Map<string, LyricsCandidate>();

  for (const candidate of candidates) {
    const key = getCandidateKey(candidate);
    const existing = map.get(key);

    if (existing) {
      existing.hitCount = (existing.hitCount ?? 1) + 1;

      continue;
    }

    // 保留候选已有的命中次数：同一批候选可能被重复去重（阶段内一次、跨平台合并再一次）
    map.set(key, { ...candidate, hitCount: candidate.hitCount ?? 1 });
  }

  return [...map.values()];
}
