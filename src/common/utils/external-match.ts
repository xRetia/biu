/** 外部歌单歌曲与 B 站稿件的匹配打分 */

/** 高质音乐投稿来源空间（Rhea_music，投稿标题基本为「歌名 + 歌手」） */
export const RHEA_MUSIC_MID = 213052172;

/** 匹配成功阈值：低于该分数视为搜索不到或匹配度过低 */
export const MATCH_SCORE_THRESHOLD = 0.68;
/** 标题相似度硬门槛：歌手命中可补分，但标题太弱（如「等晴天」对「晴天」）不能仅靠歌手补过阈值 */
export const MIN_TITLE_SCORE = 0.7;
/** B 站搜索分区黑名单（音MAD/现场/翻唱/科普/运动）：仅在同分排序时降级，不直接扣分以免误杀现场版 */
const BLACKLIST_ZONE_IDS = new Set(["26", "29", "31", "201", "238"]);

/** 标题相似度与歌手相似度在总分中的权重 */
const TITLE_WEIGHT = 0.7;
const ARTIST_WEIGHT = 0.3;
/** 版本标签不一致时的惩罚因子（仅当候选额外带伴奏/翻唱等标签时降权） */
const VERSION_MISMATCH_FACTOR = 0.6;
/** 时长差异过大时的惩罚因子（避免匹配到合集/剪辑/现场长版本） */
const DURATION_MISMATCH_FACTOR = 0.6;
/** 歌手未命中且时长也不接近时的惩罚因子（无歌手佐证时要求时长贴合） */
const ARTIST_ABSENT_DURATION_FACTOR = 0.8;
/** 候选标题写出明确的其他歌手时的惩罚因子 */
const ARTIST_CONFLICT_FACTOR = 0.6;
/** 歌手未命中时，候选标题相对歌名过长（混入歌词/文案）的惩罚因子 */
const NOISY_TITLE_FACTOR = 0.8;
/** 标题包含但没有歌手/版本等额外信息佐证时的部分相似度系数 */
const CONTAINMENT_PARTIAL_FACTOR = 0.85;

/** 中文版本标签（直接全文检测，中文词误伤概率低） */
const CHINESE_VERSION_TAGS: Array<[string, RegExp]> = [
  ["instrumental", /伴奏|消音|カラオケ|纯音乐|无人声|吉他独奏|吉他弹唱|独奏|演奏|翻奏|钢琴曲/i],
  [
    "cover",
    /翻唱|歌ってみた|中文填词|填词|中文版|粤语版|英文版|日文版|韩文版|国语版|女声版|男声版|女生版|男生版|翻自/i,
  ],
  ["variant", /烟嗓版|戏腔版|方言版|合唱版|独唱版|对唱版|男版|女版|国粤双语版|双语版|重制版|重置版|改编版/i],
  [
    "remix",
    /dj[^】\])）]{0,12}版|dj版|串烧|mashup|nightcore|加速版|降速版|降调|升调|8bit|8d(?:环绕)?|环绕(?:音|版|音乐)?|slowed|reverb|sped\s*up|dj\s*remix|[+-]?\d+\s*key|升key|降key|变调|和声修复|音色|single\s*mix|\bmix\b|\bradio\s*edit\b|\bextended\s*(?:mix|version)\b|\bai\b/i,
  ],
  ["piano", /钢琴版|吉他版|指弹|八音盒|music\s?box/i],
  ["live", /现场版|现场|演唱会|ライブ/i],
  ["tutorial", /鼓谱|吉他谱|钢琴谱|简谱|五线谱|谱例|教程|教学|指法|乐谱/i],
];

/** 英文版本标签（括号内必定检测；含中日文标题时额外检测正文中的英文标签） */
const EN_VERSION_TAGS: Array<[string, RegExp]> = [
  ["live", /\blive\b/i],
  ["instrumental", /instrumental|off\s*vocal|karaoke|\binst\.?\b/i],
  ["cover", /\bcover\b/i],
  ["remix", /\bremix\b/i],
  ["piano", /\bpiano\b/i],
  ["demo", /\bdemo\b/i],
  ["acoustic", /\bacoustic\b/i],
];

/** 常见中日英歌手/角色别名：避免「初音ミク / 初音未来」这类写法差异造成漏配或歌手冲突 */
const ARTIST_ALIAS_GROUPS: readonly string[][] = [
  ["初音ミク", "初音未来", "初音未來", "Hatsune Miku"],
  ["鏡音リン", "鏡音铃", "镜音リン", "镜音铃", "Kagamine Rin"],
  ["鏡音レン", "鏡音连", "镜音レン", "镜音连", "Kagamine Len"],
  ["巡音ルカ", "巡音流歌", "巡音流華", "Megurine Luka"],
  ["GUMI", "Megpoid"],
  ["MEIKO", "メイコ"],
  ["KAITO", "カイト"],
  ["重音テト", "重音teto", "重音Teto", "Kasane Teto"],
  ["Soda纯白", "Soda純白", "纯白", "純白"],
];

/** 标题中的质量/字幕/载体等装饰词：判断候选比歌名多出来的部分是否只是噪声 */
const META_WORDS_RAW = [
  "现场版",
  "演唱会",
  "伴奏版",
  "伴奏",
  "消音",
  "翻唱版",
  "翻唱",
  "翻自",
  "歌ってみた",
  "中文填词",
  "填词",
  "中文版",
  "粤语版",
  "英文版",
  "日文版",
  "韩文版",
  "国语版",
  "台语版",
  "闽南语版",
  "女声版",
  "男声版",
  "女生版",
  "男生版",
  "童声版",
  "完整版",
  "完整",
  "高清版",
  "高清",
  "超清",
  "无损音质",
  "高音质版",
  "高音质",
  "无损",
  "纯享版",
  "纯享",
  "纯音乐",
  "钢琴版",
  "吉他版",
  "指弹",
  "八音盒",
  "musicbox",
  "dj版",
  "串烧",
  "加速版",
  "降速版",
  "降调",
  "升调",
  "8bit",
  "slowed",
  "reverb",
  "nightcore",
  "mashup",
  "acoustic",
  "instrumental",
  "karaoke",
  "offvocal",
  "off vocal",
  "inst",
  "demo",
  "cover",
  "remix",
  "live",
  "ライブ",
  "カラオケ",
  "官方版",
  "官方mv",
  "官方",
  "正式版",
  "字幕版",
  "中文字幕",
  "中日字幕",
  "中字",
  "动态歌词",
  "歌词版",
  "歌词",
  "4k修复",
  "4k",
  "8k",
  "1080p",
  "2160p",
  "hi-res",
  "hires",
  "hd",
  "修复版",
  "修复",
  "mv",
  "pv",
  "op",
  "ed",
  "主题曲",
  "片头曲",
  "片尾曲",
  "插曲",
  "ver",
  "version",
  "feat",
  "ft",
  "prod",
  "studio",
  "remaster",
  "remastered",
  "mono",
  "stereo",
  "album",
  "single",
  "edit",
  "新歌",
  "新曲",
  "热歌",
  "爆火",
  "授权代发",
  "代发",
  "搬运",
  "转载",
  "试听",
  "推荐",
  "超燃",
  "高燃",
  "神曲",
  "原创",
  "オリジナル",
  "original",
  "音乐",
  "歌曲",
  "歌单",
  "必听",
  "循环",
  "宝藏",
  "精选",
  "好听",
  "音质",
  "歌词",
  "歌詞",
  "动态歌词",
  "動態歌詞",
  "滚动歌词",
  "字幕",
  "中文字幕",
  "中文字幕",
  "lyrics",
  "lyric",
  "lyricsvideo",
  "video",
  "動態",
  "动态",
  "滚动",
  "录音棚",
  "录音室",
  "百万",
  "豪装",
  "专业",
  "大声",
];

/** 归一化与文本特征缓存：大歌单匹配时同一候选标题会重复计算数千次 */
const normalizeCache = new Map<string, string>();
const bigramCache = new Map<string, Set<string>>();
const versionTagsCache = new Map<string, Set<string>>();
const candidateNamesCache = new Map<string, string[]>();
const textFeatureCache = new Map<string, TextFeature>();
const CACHE_LIMIT = 30000;

interface TextFeature {
  norm: string;
  grams: Set<string>;
  /** 按常见分隔符切分后的归一化片段（用于「歌名 - 歌手」等格式） */
  segments: Set<string>;
}

const HTML_TAG_REGEX = /<\/?[a-zA-Z][^>]*>/g;
const BRACKET_CONTENT_REGEX = /[【[（(]([^】\]）)]*)[】\]）)]/g;
const CANDIDATE_SEPARATOR_REGEX = /\s*[-–—|｜丨/／:：]\s*/;
const HAS_CJK_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
/** 录音棚类前缀按整段去除，避免把「在…听」拆成单字后误伤其他歌名（如「在晴天」） */
const STUDIO_PREFIX_REGEX =
  /(?:在)?(?:百万)?(?:豪装)?(?:专业)?(?:大型)?(?:顶级)?(?:录音棚|录音室)(?:大声|专业)?(?:听|试听|演唱|唱|音乐)?/g;
/** 尾部「XX版」的通用版本标记（完整版/高清版等质量或正式版本除外） */
const GENERIC_VERSION_SUFFIX_REGEX = /版$/u;
const QUALITY_VERSION_SUFFIX_REGEX = /(?:完整|高清|超清|无损音质|无损|高音质|纯享|修复|原|正式|官方)版$/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripHtmlTags(text: string): string {
  return (text ?? "").replace(HTML_TAG_REGEX, "");
}

function normalizeCacheSet(cache: Map<string, unknown>, key: string, value: unknown) {
  if (cache.size >= CACHE_LIMIT) cache.clear();
  cache.set(key, value);
}

/**
 * 归一化标题：先去掉 HTML 标签（B 站搜索标题带 `<em class="keyword">` 高亮）、
 * 全角转半角、转小写、去除空白与标点，仅保留字母、数字与中日韩文字。
 */
export function normalizeTitle(text: string): string {
  const raw = text ?? "";
  const cached = normalizeCache.get(raw);
  if (cached !== undefined) return cached;

  const result = stripHtmlTags(raw)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

  normalizeCacheSet(normalizeCache, raw, result);
  return result;
}

function charBigrams(text: string): Set<string> {
  const cached = bigramCache.get(text);
  if (cached) return cached;

  const chars = Array.from(text);
  const grams = new Set<string>();
  if (chars.length <= 1) {
    chars.forEach(char => grams.add(char));
  } else {
    for (let i = 0; i < chars.length - 1; i += 1) {
      grams.add(chars[i] + chars[i + 1]);
    }
  }

  normalizeCacheSet(bigramCache, text, grams);
  return grams;
}

function getTextFeature(raw: string): TextFeature {
  const cached = textFeatureCache.get(raw);
  if (cached) return cached;

  const norm = normalizeTitle(raw);
  const grams = charBigrams(norm);
  const segments = new Set<string>();
  const cleaned = stripHtmlTags(raw);
  cleaned.split(CANDIDATE_SEPARATOR_REGEX).forEach(part => {
    const segment = normalizeTitle(part);
    if (segment) segments.add(segment);
  });
  for (const match of cleaned.matchAll(BRACKET_CONTENT_REGEX)) {
    const segment = normalizeTitle(match[1] ?? "");
    if (segment) segments.add(segment);
  }

  const feature: TextFeature = { norm, grams, segments };
  normalizeCacheSet(textFeatureCache, raw, feature);
  return feature;
}

const META_WORDS = Array.from(new Set(META_WORDS_RAW.map(word => normalizeTitle(word)).filter(Boolean))).sort(
  (a, b) => b.length - a.length,
);
const META_WORDS_REGEX = new RegExp(META_WORDS.map(escapeRegExp).join("|"), "g");

function stripMetaWords(text: string, artistNorms: readonly string[]): string {
  let rest = text;
  for (const artistNorm of artistNorms) {
    if (artistNorm.length >= 2 && rest.includes(artistNorm)) {
      rest = rest.split(artistNorm).join("");
    }
  }
  return rest.replace(STUDIO_PREFIX_REGEX, "").replace(META_WORDS_REGEX, "");
}

function diceFromFeatures(a: TextFeature, b: TextFeature): number {
  if (!a.grams.size || !b.grams.size) return 0;
  const [small, large] = a.grams.size <= b.grams.size ? [a.grams, b.grams] : [b.grams, a.grams];
  let intersection = 0;
  small.forEach(gram => {
    if (large.has(gram)) intersection += 1;
  });
  return (2 * intersection) / (a.grams.size + b.grams.size);
}

/** 通用文本相似度（归一化 + bigram Dice，包含关系仅在多余部分是版本/歌手等噪声时才给满分） */
function textSimilarityFromFeatures(a: TextFeature, b: TextFeature): number {
  const left = a.norm;
  const right = b.norm;
  if (!left || !right) return 0;
  if (left === right) return 1;

  const dice = diceFromFeatures(a, b);
  const [shorterFeature, longerFeature] = left.length <= right.length ? [a, b] : [b, a];
  const shorter = shorterFeature.norm;
  const longer = longerFeature.norm;
  if (shorter.length >= 2 && longer.includes(shorter)) {
    if (longerFeature.segments.has(shorter)) return 1;
    const index = longer.indexOf(shorter);
    const extra = longer.slice(0, index) + longer.slice(index + shorter.length);
    if (!stripMetaWords(extra, [])) return 1;
    const coverage = shorter.length / longer.length;
    return Math.max(dice, coverage * CONTAINMENT_PARTIAL_FACTOR);
  }
  return dice;
}

/**
 * 两个文本的相似度：一方完整包含另一方时，只有多余部分是歌手/版本/装饰词（或独立片段）才给满分，
 * 否则按 bigram Dice 与长度覆盖率打分，避免「晴天」误命中「等晴天」、「那天下雨了」误命中「下雨了」。
 */
export function textSimilarity(a: string, b: string): number {
  return textSimilarityFromFeatures(getTextFeature(a), getTextFeature(b));
}

/** 匹配候选：B 站稿件标题、投稿者与稿件标识 */
export interface SongMatchCandidate {
  title: string;
  artist?: string;
  bvid?: string;
  aid?: number;
  duration?: number;
  play?: number;
  /** B 站稿件封面图 URL */
  cover?: string;
  /** B 站搜索分区 id（接口返回字符串） */
  typeid?: string;
  /** 高置信来源候选（指定合集内筛选后的条目）：跳过版本标签/时长惩罚，信任标题匹配 */
  trusted?: boolean;
  /** 来源展示名（如「星光note」「WangYe推歌」等） */
  sourceLabel?: string;
}

/** 匹配歌曲线索 */
export interface ExternalSongQuery {
  title: string;
  /** 翻译名/别名（跨语言匹配用） */
  translatedTitle?: string;
  artist?: string;
  duration?: number;
}

/** 打分详情：用于同分时排序 */
interface ScoredExternalSong {
  score: number;
  titleScore: number;
  artistHit: boolean;
  /** 候选没有额外版本标签（伴奏/翻唱/Live 等） */
  versionMatch: boolean;
  /** 目标歌曲带的版本标签在候选中都有（目标 Live 时候选也是 Live） */
  versionComplete: boolean;
  /** 候选来自 B 站黑名单分区 */
  zoneBlacklisted: boolean;
  durationDiff?: number;
}

function getBracketContents(text: string): string[] {
  const matches: string[] = [];
  for (const match of text.matchAll(BRACKET_CONTENT_REGEX)) {
    const content = (match[1] ?? "").trim();
    if (content) matches.push(content);
  }
  return matches;
}

/** 去掉标题括号内容得到核心标题；去掉后为空则返回原标题 */
function getCoreTitle(title: string): string {
  const stripped = title
    .replace(BRACKET_CONTENT_REGEX, " ")
    .replace(/\s+/g, " ")
    .replace(/^[《「『【[]+|[》」』】\]]+$/g, "")
    .trim();
  return stripped || title.trim();
}

/** 歌手名对应的已知中日英别名（归一化后匹配） */
function getArtistAliasNames(name: string): string[] {
  const compact = normalizeTitle(name);
  const group = ARTIST_ALIAS_GROUPS.find(aliases => aliases.some(alias => normalizeTitle(alias) === compact));
  return group ? group.filter(alias => alias !== name) : [];
}

/** 拆分多歌手（"周杰伦 / 费玉清"、"A、B"、"A feat. B" 等）并展开括号内外的别名 */
function getArtistNames(artist?: string): string[] {
  if (!artist) return [];
  const names = new Set<string>();
  const addName = (raw?: string) => {
    const text = (raw ?? "").trim();
    if (!text) return;
    names.add(text);
    for (const alias of getArtistAliasNames(text)) names.add(alias);
    const bracketMatch = text.match(/^(.+?)\s*[（(]([^）)]+)[）)]\s*$/);
    if (bracketMatch) {
      addName(bracketMatch[1]);
      addName(bracketMatch[2]);
      return;
    }
    const withoutSuffix = text.replace(/\s*(?:official|official channel|官方|官号|频道)\s*$/i, "").trim();
    if (withoutSuffix && withoutSuffix !== text) names.add(withoutSuffix);
  };

  for (const part of artist.split(/\s*(?:\/|／|、|,|，|&|＆|;|；|\bfeat\b\.?|\bft\b\.?|\bwith\b)\s*/i)) {
    addName(part);
  }
  return [...names];
}

/** 歌名候选写法：完整标题、翻译名、去【】标签、核心标题、去括号内版本信息以及 feat 之外的歌名 */
function extractSongNames(song: { title: string; translatedTitle?: string }): string[] {
  const names = new Set<string>();
  const push = (value?: string) => {
    const trimmed = (value ?? "").trim();
    if (trimmed) names.add(trimmed);
  };
  push(song.title);
  push(getCoreTitle(song.title));
  const translatedTitle = song.translatedTitle?.trim();
  if (translatedTitle && !detectVersionTags(translatedTitle).size && !/版\s*$/i.test(translatedTitle)) {
    if (stripMetaWords(normalizeTitle(translatedTitle), [])) {
      push(translatedTitle);
      push(getCoreTitle(translatedTitle));
    }
  }
  const withoutFeat = song.title.replace(/\s*(?:[（(]?\s*(?:\bfeat\b\.?|\bft\b\.?)\s+[^）)]*[）)]?)\s*$/i, "").trim();
  push(withoutFeat);
  push(getCoreTitle(withoutFeat));
  const withoutBrackets = song.title.replace(/[【[（(][^】\]）)]*[】\]）)]/g, " ").trim();
  push(withoutBrackets);
  for (const content of getBracketContents(song.title)) {
    // 括号里的版本标签（伴奏/Live/烟嗓版等）、feat 名单（Studio/Remastered 等）不作为歌名；
    // 翻译名/别名等有效内容才作为补充写法
    if (/^\s*(?:feat\.?|ft\.?|with|prod\.?|by)\b/i.test(content)) continue;
    if (detectVersionTags(content).size || /版\s*$/i.test(content)) continue;
    if (!stripMetaWords(normalizeTitle(content), [])) continue;
    push(content);
  }
  return [...names];
}

interface CandidateArtistHint {
  compact: string;
  lower: string;
  /** 由位置推断的歌手线索仅在相邻片段确为目标歌名时有效 */
  forTitle?: string;
}

/** 只提取有明确署名或标题结构的线索：普通词和无标注的括号内容可能只是歌名、译名或描述 */
function extractCandidateArtistHints(title: string): CandidateArtistHint[] {
  const cleaned = stripHtmlTags(title);
  const hints: CandidateArtistHint[] = [];
  const pushHint = (raw?: string, forTitle?: string) => {
    const text = (raw ?? "").replace(/\s+/g, " ").trim();
    if (!text || text.length > 30 || forTitle === "") return;
    if (detectVersionTags(text).size || GENERIC_VERSION_SUFFIX_REGEX.test(text)) return;
    const compact = normalizeTitle(text);
    if (!stripMetaWords(compact, [])) return;
    hints.push({ compact, lower: text.normalize("NFKC").toLowerCase(), forTitle });
  };

  const fields = cleaned.replace(BRACKET_CONTENT_REGEX, " ").split(/(\s+[-–—]\s+|[|｜丨])/);
  for (let index = 2; index < fields.length; index += 2) {
    const field = fields[index].trim();
    // 「歌手 - 歌名」是常见署名格式；竖线常用来分隔装饰，不把竖线前整段当成歌手。
    if (/[-–—]/.test(fields[index - 1])) pushHint(fields[index - 2], normalizeTitle(field));
    // 「珍爱版本｜王杰 大约在冬季」：只有分隔符后「前缀 + 精确歌名」的位置才有署名线索。
    const prefix = field.match(/^(\S+)\s+(.+)$/);
    if (prefix) pushHint(prefix[1], normalizeTitle(prefix[2]));
  }

  const bookTitle = cleaned.match(/《([^》]+)》/);
  const prefixRaw = bookTitle?.index ? cleaned.slice(0, bookTitle.index) : "";
  if (bookTitle && prefixRaw) {
    const forTitle = normalizeTitle(getCoreTitle(bookTitle[1]));
    const prefix = prefixRaw.replace(BRACKET_CONTENT_REGEX, " ");
    const withoutStudio = prefix.replace(STUDIO_PREFIX_REGEX, " ");
    if (withoutStudio !== prefix) {
      const credit = withoutStudio.replace(
        /(?:无损|高音质|完整版|超清|高清|音质|音乐|歌曲|热歌|推荐|超燃|高燃|神曲|新歌|好听|现场|录音)/g,
        " ",
      );
      for (const part of credit.split(CANDIDATE_SEPARATOR_REGEX)) pushHint(part, forTitle);
    } else {
      pushHint(prefix.split(/[|｜丨]/).at(-1), forTitle);
    }
  }

  for (const match of cleaned.matchAll(
    /(?:演唱者|演唱|歌手|原唱|翻唱|唱)[：:]\s*([^\s，,。；;、/|｜丨】\]）)]{1,20})/g,
  )) {
    pushHint(match[1]);
  }

  for (const match of cleaned.matchAll(
    /(?:《([^》]+)》|「([^」]+)」|『([^』]+)』)\s*(?:[-–—]|by\s+)\s*([^\s\-–—|｜【[（(]{1,30})/gi,
  )) {
    pushHint(match[4], normalizeTitle(getCoreTitle(match[1] || match[2] || match[3])));
  }

  return hints;
}

/** 候选标题的歌名候选写法：完整标题、去标签括号、核心标题、书名号内容、分隔片段及空白分词 */
function extractCandidateNames(title: string): string[] {
  const cached = candidateNamesCache.get(title);
  if (cached) return cached;

  const cleaned = stripHtmlTags(title).trim();
  const names = new Set<string>();
  const push = (value?: string) => {
    const trimmed = (value ?? "").replace(/\s+/g, " ").trim();
    if (trimmed) names.add(trimmed);
  };

  push(cleaned);
  const withoutTagBrackets = cleaned.replace(/【[^】]*】/g, " ").trim();
  push(withoutTagBrackets);
  push(getCoreTitle(cleaned));
  push(getCoreTitle(withoutTagBrackets));

  for (const content of getBracketContents(cleaned)) {
    // 括号里的伴奏/Live/翻唱等版本词、画质字幕等装饰词不能当成歌名别名参与匹配
    if (detectVersionTags(content).size || GENERIC_VERSION_SUFFIX_REGEX.test(content)) continue;
    if (!stripMetaWords(normalizeTitle(content), [])) continue;
    push(content);
  }

  for (const match of cleaned.matchAll(/《([^》]+)》|「([^」]+)」|『([^』]+)』/g)) {
    const content = (match[1] || match[2] || match[3] || "").trim();
    if (content) {
      push(content);
      push(getCoreTitle(content));
    }
  }

  const collectSegments = (text: string) => {
    for (const part of text.split(CANDIDATE_SEPARATOR_REGEX)) {
      const segment = part.trim();
      if (!segment) continue;
      push(segment);
      const core = getCoreTitle(segment);
      if (core !== segment) push(core);
      // 中文/日文标题常用空格分隔「歌名 歌手 MV」等信息；英文歌名保持整体，不拆散单词。
      // 空格分词里的版本词/装饰词（如「(Live)」「MV」）同样不能当成歌名别名。
      if (HAS_CJK_REGEX.test(segment)) {
        for (const token of segment.split(/\s+/)) {
          if (!token) continue;
          if (detectVersionTags(token).size || GENERIC_VERSION_SUFFIX_REGEX.test(token)) continue;
          if (!stripMetaWords(normalizeTitle(token), [])) continue;
          push(token);
        }
      }
    }
  };
  collectSegments(cleaned);
  collectSegments(withoutTagBrackets);

  // 去掉常见画质/字幕/载体装饰词后的写法，处理「夜曲MV」「【4K修复】夜曲」等
  const stripDecorationWords = (text: string) => {
    const withoutBrackets = text.replace(BRACKET_CONTENT_REGEX, " ");
    const stripped = withoutBrackets
      .replace(
        /(?:4K|8K|1080P|2160P|超清|高清|无损|Hi-?Res|完整版|官方版?|中文字幕|中日字幕|中字|字幕|动态歌词|歌词版?|纯享版?|修复版?|MV|PV|高音质)/gi,
        " ",
      )
      .replace(/\s+/g, " ")
      .trim();
    if (stripped) push(stripped);
  };
  stripDecorationWords(cleaned);
  stripDecorationWords(withoutTagBrackets);

  const result = [...names].slice(0, 48);
  normalizeCacheSet(candidateNamesCache, title, result);
  return result;
}

/** 用于搜索的核心标题：去掉括号内容（版本/合作信息）与书名号，避免关键词过长搜不到；不带歌手名 */
export function buildExternalSearchKeyword(song: { title: string; artist?: string }): string {
  return (
    getCoreTitle(song.title)
      .replace(/[《》「」『』]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || song.title.trim()
  );
}

/** 主歌手名：取第一个歌手（去掉括号别名与 Official 后缀），用于关键词精准补搜 */
function getPrimaryArtist(artist?: string): string {
  const names = getArtistNames(artist);
  for (const name of names) {
    const outer = name.replace(/\s*[（(][^）)]*[）)]\s*$/, "").trim() || name;
    const cleaned = outer.replace(/\s*(?:official|official channel|官方|官号|频道)\s*$/i, "").trim();
    const candidate = cleaned || outer;
    if (normalizeTitle(candidate).length >= 2) return candidate;
  }
  return "";
}

/** 歌手分组预搜索名：保留第一个歌手的完整写法（如「邓寓君(等什么君)」），只在末尾去掉 Official */
export function getArtistGroupName(artist?: string): string {
  const first = (artist ?? "").split(/\s*(?:\/|／|、|,|，|&|＆|;|；|\bfeat\b\.?|\bft\b\.?|\bwith\b)\s*/i)[0]?.trim();
  if (!first) return "";
  const cleaned = first.replace(/\s*(?:official|official channel|官方|官号|频道)\s*$/i, "").trim();
  return cleaned || first;
}

/** 全站搜索的精准关键词：「歌名 主歌手」；无歌手信息时退回纯歌名 */
export function buildExternalSearchKeywordWithArtist(song: { title: string; artist?: string }): string {
  const keyword = buildExternalSearchKeyword(song);
  const artist = getPrimaryArtist(song.artist);
  if (!artist) return keyword;
  if (normalizeTitle(artist) === normalizeTitle(keyword)) return keyword;
  return `${keyword} ${artist}`.replace(/\s+/g, " ").trim();
}

/** 翻译名兜底关键词：「翻译名 主歌手」；没有翻译名或翻译名与原名相同时返回空 */
export function buildExternalSearchKeywordWithTranslatedTitle(song: {
  title: string;
  translatedTitle?: string;
  artist?: string;
}): string {
  const translatedTitle = song.translatedTitle?.trim();
  if (!translatedTitle) return "";
  const keyword =
    getCoreTitle(translatedTitle)
      .replace(/[《》「」『』]/g, " ")
      .replace(/\s+/g, " ")
      .trim() || translatedTitle;
  const originalKeyword = buildExternalSearchKeyword(song);
  if (normalizeTitle(keyword) === normalizeTitle(originalKeyword) || detectVersionTags(translatedTitle).size) {
    return "";
  }
  const artist = getPrimaryArtist(song.artist);
  if (!artist || normalizeTitle(artist) === normalizeTitle(keyword)) return keyword;
  return `${keyword} ${artist}`.replace(/\s+/g, " ").trim();
}

interface ArtistMatcher {
  compact: string;
  /** 纯英文/数字歌手名的词边界正则，避免 "Tilt" 命中 "Tilted" */
  boundaryPattern?: RegExp;
}

function createArtistMatcher(rawName: string): ArtistMatcher | null {
  const compact = normalizeTitle(rawName);
  if (compact.length < 2) return null;

  if (/^[a-z0-9]+$/.test(compact)) {
    const tokens = stripHtmlTags(rawName)
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z0-9]+/g);
    if (tokens?.length) {
      const pattern = tokens.map(escapeRegExp).join("[^a-z0-9]*");
      return {
        compact,
        boundaryPattern: new RegExp(`(?<![a-z0-9])${pattern}(?![a-z0-9])`, "i"),
      };
    }
  }
  return { compact };
}

function prepareArtistMatchers(artist?: string): ArtistMatcher[] {
  const matchers: ArtistMatcher[] = [];
  for (const name of getArtistNames(artist)) {
    const matcher = createArtistMatcher(name);
    if (matcher) matchers.push(matcher);
  }
  return matchers;
}

/** 标题中的版本标签（伴奏/翻唱/Remix/Live 等），结果缓存避免重复扫描 */
function hasSpecificVersionTag(text: string): boolean {
  for (const [tag, pattern] of CHINESE_VERSION_TAGS) {
    if (tag !== "variant" && pattern.test(text)) return true;
  }
  for (const [, pattern] of EN_VERSION_TAGS) {
    if (pattern.test(text)) return true;
  }
  return false;
}

function detectVersionTags(text: string): Set<string> {
  return detectVersionTagsUncached(text);
}

function detectVersionTagsUncached(text: string): Set<string> {
  const cached = versionTagsCache.get(text);
  if (cached) return cached;

  const tags = new Set<string>();
  const cleaned = stripHtmlTags(text);
  for (const [tag, pattern] of CHINESE_VERSION_TAGS) {
    if (pattern.test(cleaned)) tags.add(tag);
  }
  const brackets = stripHtmlTags(getBracketContents(cleaned).join(" "));
  if (brackets) {
    for (const [tag, pattern] of EN_VERSION_TAGS) {
      if (pattern.test(brackets)) tags.add(tag);
    }
  }
  if (HAS_CJK_REGEX.test(cleaned)) {
    for (const [tag, pattern] of EN_VERSION_TAGS) {
      if (pattern.test(cleaned)) tags.add(tag);
    }
  } else {
    // 英文标题只在结尾分隔符后的单词检测版本标签，避免 "Live Forever"、"Cover Me" 这类歌名误伤
    const suffixMatch = cleaned.match(
      /(?:^|[\s\-–—|｜/])(live|remix|acoustic|instrumental|off\s*vocal|karaoke|cover|demo|piano)$/i,
    );
    if (suffixMatch) {
      const word = suffixMatch[1].toLowerCase();
      const tag = EN_VERSION_TAGS.find(([, pattern]) => pattern.test(word))?.[0];
      if (tag) tags.add(tag);
    }
  }

  // 括号里或标题结尾以「版」结尾但没有具体版本标签（赛事版/青春版等）统一按 variant 处理；
  // 完整版/高清版/原版等质量或正式版本不算额外版本
  for (const content of getBracketContents(cleaned)) {
    if (!GENERIC_VERSION_SUFFIX_REGEX.test(content.trim())) continue;
    if (QUALITY_VERSION_SUFFIX_REGEX.test(content.trim())) continue;
    if (hasSpecificVersionTag(content)) continue;
    tags.add("variant");
  }
  const titleTail = cleaned.replace(/[\s\-–—|｜/]+$/g, "");
  if (
    GENERIC_VERSION_SUFFIX_REGEX.test(titleTail) &&
    !QUALITY_VERSION_SUFFIX_REGEX.test(titleTail) &&
    !hasSpecificVersionTag(titleTail)
  ) {
    tags.add("variant");
  }

  normalizeCacheSet(versionTagsCache, text, tags);
  return tags;
}

/** 候选标题的歌名相似度：歌名是候选子串时，多余部分是歌手/版本/装饰词才算完全命中 */
function nameSimilarity(songFeature: TextFeature, candidateFeature: TextFeature, artistNorms: string[]): number {
  const songName = songFeature.norm;
  const candidateName = candidateFeature.norm;
  if (!songName || !candidateName) return 0;
  if (songName === candidateName) return 1;

  const dice = diceFromFeatures(songFeature, candidateFeature);
  // 只有「候选标题包含歌名」才考虑包含加分；歌名比候选长（候选只是歌名的一部分）时不算命中
  if (songName.length >= 2 && candidateName.includes(songName)) {
    const index = candidateName.indexOf(songName);
    const extra = candidateName.slice(0, index) + candidateName.slice(index + songName.length);
    if (!stripMetaWords(extra, artistNorms)) return 1;
    const coverage = songName.length / candidateName.length;
    return Math.max(dice, coverage * CONTAINMENT_PARTIAL_FACTOR);
  }
  return dice;
}

interface CandidateProfile {
  candidate: SongMatchCandidate;
  names: TextFeature[];
  nameNormSet: Set<string>;
  searchCompact: string;
  searchLower: string;
  artistHints: CandidateArtistHint[];
  tags: Set<string>;
  duration?: number;
}

interface SongProfile {
  names: TextFeature[];
  nameNormSet: Set<string>;
  artists: ArtistMatcher[];
  artistNorms: string[];
  maxNameLength: number;
  tags: Set<string>;
  duration?: number;
}

function createCandidateProfile(candidate: SongMatchCandidate): CandidateProfile {
  const rawTitle = candidate.title ?? "";
  const names: TextFeature[] = [];
  const seen = new Set<string>();
  for (const name of extractCandidateNames(rawTitle)) {
    const feature = getTextFeature(name);
    if (!feature.norm || seen.has(feature.norm)) continue;
    seen.add(feature.norm);
    names.push(feature);
  }
  const searchRaw = `${stripHtmlTags(rawTitle)} ${stripHtmlTags(candidate.artist ?? "")}`;
  return {
    candidate,
    names,
    nameNormSet: seen,
    searchCompact: normalizeTitle(searchRaw),
    searchLower: searchRaw.normalize("NFKC").toLowerCase(),
    artistHints: extractCandidateArtistHints(rawTitle),
    tags: detectVersionTags(rawTitle),
    duration: candidate.duration,
  };
}

function createSongProfile(song: ExternalSongQuery): SongProfile {
  const names: TextFeature[] = [];
  const seen = new Set<string>();
  for (const name of extractSongNames(song)) {
    const feature = getTextFeature(name);
    if (!feature.norm || seen.has(feature.norm)) continue;
    seen.add(feature.norm);
    names.push(feature);
  }
  const artists = prepareArtistMatchers(song.artist);
  return {
    names,
    nameNormSet: seen,
    artists,
    artistNorms: artists.map(matcher => matcher.compact),
    maxNameLength: names.reduce((max, name) => Math.max(max, name.norm.length), 0),
    tags: detectVersionTags(song.title),
    duration: song.duration,
  };
}

function matchesArtistInText(artist: ArtistMatcher, compact: string, lower: string): boolean {
  if (artist.boundaryPattern) return artist.boundaryPattern.test(lower);
  return compact.includes(artist.compact);
}

function isArtistHit(song: SongProfile, candidate: CandidateProfile): boolean {
  if (!song.artists.length) return false;
  return song.artists.some(artist => matchesArtistInText(artist, candidate.searchCompact, candidate.searchLower));
}

/** 候选标题里明确写了别的歌手（录音棚前缀/演唱标注等）而歌手没命中时，多半是错人翻唱而非同一首歌 */
function hasArtistConflict(song: SongProfile, candidate: CandidateProfile, artistHit: boolean): boolean {
  if (artistHit || !song.artists.length || !candidate.artistHints.length) return false;
  // 位置推断的署名只对它所署的那首歌生效，不能拿标题里另一段的歌手判当前歌冲突
  const hints = candidate.artistHints.filter(
    hint => !song.nameNormSet.has(hint.compact) && (hint.forTitle === undefined || song.nameNormSet.has(hint.forTitle)),
  );
  if (!hints.length) return false;
  return !song.artists.some(artist => hints.some(hint => matchesArtistInText(artist, hint.compact, hint.lower)));
}

function scorePreparedCandidate(song: SongProfile, candidate: CandidateProfile): ScoredExternalSong {
  // 完整歌名对候选的多个歌名写法取最优相似度
  let titleScore = 0;
  for (const songName of song.names) {
    if (candidate.nameNormSet.has(songName.norm)) {
      titleScore = 1;
      break;
    }
  }
  if (titleScore < 1) {
    outer: for (const songName of song.names) {
      for (const candidateName of candidate.names) {
        const similarity = nameSimilarity(songName, candidateName, song.artistNorms);
        if (similarity > titleScore) titleScore = similarity;
        if (titleScore >= 1) break outer;
      }
    }
  }

  const artistHit = isArtistHit(song, candidate);
  let score = titleScore * TITLE_WEIGHT + (artistHit ? ARTIST_WEIGHT : 0);

  const candidateTags = candidate.tags;
  const versionMatch = !candidateTags.size || [...candidateTags].every(tag => song.tags.has(tag));
  const versionComplete = [...song.tags].every(tag => candidateTags.has(tag));
  const artistConflict = hasArtistConflict(song, candidate, artistHit);
  const zoneBlacklisted = Boolean(candidate.candidate.typeid && BLACKLIST_ZONE_IDS.has(candidate.candidate.typeid));

  let durationDiff: number | undefined;
  if (song.duration && candidate.duration) {
    durationDiff = Math.abs(song.duration - candidate.duration);
  }

  if (!candidate.candidate.trusted) {
    if (!versionMatch) {
      score *= VERSION_MISMATCH_FACTOR;
    }
    if (
      !artistHit &&
      song.artists.length &&
      stripHtmlTags(candidate.candidate.title).length > Math.max(30, song.maxNameLength * 4)
    ) {
      // 歌手完全没出现且标题混入大段歌词/宣传文案时，通常是同名翻唱/剪辑，不轻易接受
      score *= NOISY_TITLE_FACTOR;
    }
  }
  if (artistConflict) {
    // trusted 主页索引也要校验歌手冲突：高置信源同样可能收录同名不同歌
    score *= ARTIST_CONFLICT_FACTOR;
  }

  if (song.duration && candidate.duration && durationDiff !== undefined) {
    const hardTolerance = Math.max(30, song.duration * 0.12);
    if (durationDiff > hardTolerance) {
      score *= DURATION_MISMATCH_FACTOR;
    } else if (!artistHit && durationDiff > Math.max(8, song.duration * 0.05)) {
      // 歌手没命中时没有任何佐证，时长必须贴得很近，否则多半是同名不同曲/翻唱；trusted 主页源同样适用
      score *= ARTIST_ABSENT_DURATION_FACTOR;
    }
  }

  return {
    score: Math.min(1, Math.max(0, score)),
    titleScore,
    artistHit,
    versionMatch,
    versionComplete,
    zoneBlacklisted,
    durationDiff,
  };
}

export interface ExternalBestMatch {
  candidate: SongMatchCandidate;
  score: number;
  /** 标题相似度 */
  titleScore: number;
  /** 歌手是否命中候选标题或 UP 主名 */
  artistHit: boolean;
  /** 版本标签是否一致 */
  versionMatch: boolean;
  /** 目标歌曲的版本标签是否在候选中全部出现（同版本） */
  versionComplete: boolean;
  durationDiff?: number;
}

/** 同分时依次比较：歌手命中 → 版本一致 → 版本完整 → 时长接近 → 标题更短 → 播放量更高 */
function isBetterMatch(
  a: ScoredExternalSong & { candidate: SongMatchCandidate },
  b: ScoredExternalSong & { candidate: SongMatchCandidate },
): boolean {
  if (Math.abs(a.score - b.score) > 0.001) return a.score > b.score;
  if (a.artistHit !== b.artistHit) return a.artistHit;
  if (a.versionMatch !== b.versionMatch) return a.versionMatch;
  if (a.versionComplete !== b.versionComplete) return a.versionComplete;
  if (a.zoneBlacklisted !== b.zoneBlacklisted) return !a.zoneBlacklisted;

  const aDiff = a.durationDiff ?? Number.POSITIVE_INFINITY;
  const bDiff = b.durationDiff ?? Number.POSITIVE_INFINITY;
  if (aDiff !== bDiff) return aDiff < bDiff;
  if (a.candidate.title.length !== b.candidate.title.length) {
    return a.candidate.title.length < b.candidate.title.length;
  }
  return (a.candidate.play ?? 0) > (b.candidate.play ?? 0);
}

function toBestMatch(
  scored: (ScoredExternalSong & { candidate: SongMatchCandidate }) | null,
): ExternalBestMatch | null {
  if (!scored) return null;
  return {
    candidate: scored.candidate,
    score: scored.score,
    titleScore: scored.titleScore,
    artistHit: scored.artistHit,
    versionMatch: scored.versionMatch,
    versionComplete: scored.versionComplete,
    durationDiff: scored.durationDiff,
  };
}

/**
 * 预先构建候选索引：把候选标题的各种写法归一化并按字符二元组倒排，
 * 匹配时只对与歌名有相同 bigram 的候选打分，避免大歌单 × 多源索引的 O(N×M) 全量计算。
 */
export interface CandidateMatcher {
  profiles: CandidateProfile[];
  invertedIndex: Map<string, number[]>;
  candidates: SongMatchCandidate[];
}

export function createCandidateMatcher(candidates: SongMatchCandidate[]): CandidateMatcher {
  const profiles = candidates.map(candidate => createCandidateProfile(candidate));
  const invertedIndex = new Map<string, number[]>();
  profiles.forEach((profile, index) => {
    const grams = new Set<string>();
    for (const name of profile.names) {
      name.grams.forEach(gram => grams.add(gram));
    }
    grams.forEach(gram => {
      const postings = invertedIndex.get(gram);
      if (postings) postings.push(index);
      else invertedIndex.set(gram, [index]);
    });
  });
  return { profiles, invertedIndex, candidates };
}

/** 用预构建索引取最高分候选 */
export function pickBestMatchFromMatcher(song: ExternalSongQuery, matcher: CandidateMatcher): ExternalBestMatch | null {
  const profiles = matcher.profiles;
  if (!profiles.length) return null;

  const songProfile = createSongProfile(song);
  if (!songProfile.names.length) return null;

  let candidatesToCheck: Iterable<number>;
  const needsFullScan = songProfile.names.some(name => name.norm.length < 2);
  if (needsFullScan) {
    candidatesToCheck = profiles.keys();
  } else {
    const shortlist = new Set<number>();
    for (const songName of songProfile.names) {
      songName.grams.forEach(gram => {
        const postings = matcher.invertedIndex.get(gram);
        if (postings) {
          for (const index of postings) shortlist.add(index);
        }
      });
    }
    candidatesToCheck = shortlist;
  }

  let best: (ScoredExternalSong & { candidate: SongMatchCandidate }) | null = null;
  for (const index of candidatesToCheck) {
    const profile = profiles[index];
    const scored = { candidate: profile.candidate, ...scorePreparedCandidate(songProfile, profile) };
    if (!best || isBetterMatch(scored, best)) {
      best = scored;
    }
  }

  return toBestMatch(best);
}

/** 在候选列表中取匹配分数最高的一项（供小规模调用；批量匹配请先 createCandidateMatcher） */
export function pickBestMatch(song: ExternalSongQuery, candidates: SongMatchCandidate[]): ExternalBestMatch | null {
  return pickBestMatchFromMatcher(song, createCandidateMatcher(candidates));
}

/** 打分：歌名相似度为主，歌手命中（标题或 UP 主）为辅，版本/时长不符时降权 */
export function scoreExternalSong(song: ExternalSongQuery, candidate: SongMatchCandidate): number {
  const songProfile = createSongProfile(song);
  const candidateProfile = createCandidateProfile(candidate);
  return scorePreparedCandidate(songProfile, candidateProfile).score;
}

/** 生成 B 站网页版搜索链接，供未匹配歌曲手动搜索跳转 */
export function buildBiliSearchUrl(title: string, artist?: string): string {
  const keyword = `${title}${artist ? ` ${artist}` : ""}`.trim();
  return `https://search.bilibili.com/all?keyword=${encodeURIComponent(keyword)}`;
}
