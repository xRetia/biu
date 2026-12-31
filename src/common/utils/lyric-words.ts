/** 酷狗 KRC 的 XOR 密钥：文件头 "krc1" 之后的 zlib 流逐字节与它异或 */
const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

function base64ToBytes(value: string): Uint8Array | null {
  try {
    const binary = atob(value.replace(/\s+/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/**
 * 解码酷狗 KRC：base64 → 校验 "krc1" 文件头 → 逐字节 XOR → zlib 解压 → UTF-8 文本。
 * 解码失败（数据损坏或运行环境不支持 DecompressionStream）返回 null，调用方回退到普通 LRC。
 */
export async function decodeKrcText(content: string): Promise<string | null> {
  if (!content?.trim() || typeof DecompressionStream === "undefined") return null;

  try {
    const raw = base64ToBytes(content);
    if (!raw || raw.length < 5) return null;
    if (String.fromCharCode(raw[0], raw[1], raw[2], raw[3]) !== "krc1") return null;

    const body = new Uint8Array(raw.length - 4);
    for (let i = 0; i < body.length; i += 1) {
      body[i] = raw[i + 4] ^ KRC_KEY[i % KRC_KEY.length];
    }

    const stream = new DecompressionStream("deflate");
    const writer = stream.writable.getWriter();
    const written = writer.write(body).then(() => writer.close());
    written.catch(() => {});

    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          size += value.length;
        }
      }
    } finally {
      reader.releaseLock();
    }

    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.length;
    }
    return new TextDecoder().decode(merged).replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
}

const krcLinePattern = /^\[(\d+),(\d+)\](.*)$/;
// 词文本一直取到下一个 `<偏移,时长,0>` 标记为止：歌词里的 "<3" 这类字符不会被当成标记截断
const krcWordPattern = /<(\d+),(\d+),\d+>((?:(?!<\d+,\d+,\d+>).)*)/g;
const krcLanguagePattern = /^\[language:([^\]]*)\]/;

interface KrcLanguage {
  content?: Array<{ type?: number; lyricContent?: string[][] }>;
}

/** 解析 KRC 的 [language:] 标签：base64 JSON 里 type 1 是翻译（type 0 是音译） */
function parseKrcTranslations(value: string): string[] {
  const bytes = base64ToBytes(value);
  if (!bytes) return [];
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as KrcLanguage;
    const translation = parsed.content?.find(item => item.type === 1);
    return translation?.lyricContent?.map(parts => parts.join("")) ?? [];
  } catch {
    return [];
  }
}

/**
 * 解析 KRC 文本：一行一句，`[行起,行时长]` 之后每个词带 `<词偏移,词时长,0>`（毫秒），
 * 词偏移相对行起。返回歌词行与按行对齐的翻译行。
 */
export function parseKrc(text: string): { lines: LyricLine[]; tLines: LyricLine[] } {
  const timed: LyricLine[] = [];
  let translations: string[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;

    const language = krcLanguagePattern.exec(line);
    if (language) {
      translations = parseKrcTranslations(language[1]);
      continue;
    }

    const match = krcLinePattern.exec(line);
    if (!match) continue;

    const lineStart = Number(match[1]);
    const body = match[3];
    const words: LyricWord[] = [];

    krcWordPattern.lastIndex = 0;
    let wordMatch: RegExpExecArray | null;
    while ((wordMatch = krcWordPattern.exec(body)) !== null) {
      if (!wordMatch[3]) continue;
      const start = lineStart + Number(wordMatch[1]);
      words.push({ start, end: start + Number(wordMatch[2]), text: wordMatch[3] });
    }

    const textContent = words.length
      ? words
          .map(word => word.text)
          .join("")
          .trim()
      : body.replace(/<[^>]*>/g, "").trim();
    const result: LyricLine = { time: lineStart, text: textContent };
    if (words.length) result.words = words;
    timed.push(result);
  }

  // 翻译与文件里的定时行按序号对齐（空行也占一个序号）
  const lines: LyricLine[] = [];
  const tLines: LyricLine[] = [];
  timed.forEach((line, index) => {
    if (!line.text) return;
    lines.push(line);
    const translation = (translations[index] ?? "").trim();
    if (translation) tLines.push({ time: line.time, text: translation });
  });

  return { lines, tLines };
}

const yrcLinePattern = /^\[(\d+),(\d+)\]/;
// 词文本取到下一个 `(词起,词时长,0)` 标记为止：歌词里的括号不会被当成标记截断
const yrcWordPattern = /\((\d+),(\d+),\d+\)((?:(?!\(\d+,\d+,\d+\)).)*)/g;

/**
 * 解析网易云 YRC 逐字歌词：`[行起,行时长](词起,词时长,0)词…`，单位毫秒。
 * 纯空白词归给前一个词（作为词尾空格）；元信息行（JSON 等）没有时间头，会被跳过。
 */
export function parseYrc(text: string): LyricLine[] {
  const lines: LyricLine[] = [];

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const match = yrcLinePattern.exec(line);
    if (!match) continue;

    const body = line.slice(match[0].length);
    const words: LyricWord[] = [];

    yrcWordPattern.lastIndex = 0;
    let wordMatch: RegExpExecArray | null;
    while ((wordMatch = yrcWordPattern.exec(body)) !== null) {
      const start = Number(wordMatch[1]);
      const content = wordMatch[3];
      if (!content.trim()) {
        if (words.length) words[words.length - 1].text += " ";
        continue;
      }
      words.push({ start, end: start + Number(wordMatch[2]), text: content });
    }

    if (!words.length) continue;
    const textContent = words
      .map(word => word.text)
      .join("")
      .trim();
    if (!textContent) continue;
    lines.push({ time: Number(match[1]), text: textContent, words });
  }

  return lines.sort((a, b) => a.time - b.time);
}

/**
 * 一行歌词在 pos 时唱到的比例（按字符数加权，0~1）：
 * 用于桌面歌词把渐变色带按每个字的真实时间推进，而不是按整行时间匀速铺满。
 */
export function wordSungFraction(words: LyricWord[], posMs: number): number {
  let total = 0;
  let sung = 0;

  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const count = Array.from(word.text).length;
    if (!count) continue;

    total += count;
    const nextStart = i + 1 < words.length ? words[i + 1].start : Number.POSITIVE_INFINITY;
    let end = word.end > word.start ? word.end : nextStart;
    if (Number.isFinite(nextStart)) end = Math.min(end, nextStart);
    if (!Number.isFinite(end) || end <= word.start) end = word.start + Math.max(100, 60 * count);

    if (posMs >= end) {
      sung += count;
    } else if (posMs > word.start) {
      sung += ((posMs - word.start) / (end - word.start)) * count;
    }
  }

  return total > 0 ? Math.min(1, Math.max(0, sung / total)) : 0;
}
