/** AMLL TTML 里的时间：`1.372`、`00:29.231`、`3.456s`，返回毫秒 */
function ttmlTime(value: string): number | null {
  const text = value.trim().replace(/s$/, "");
  if (!text) return null;
  const parts = text.split(":");
  let total = 0;
  for (const part of parts) {
    const value = Number.parseFloat(part);
    if (!Number.isFinite(value)) return null;
    total = total * 60 + value;
  }
  return Math.max(0, Math.round(total * 1000));
}

const xmlEntities: Record<string, string> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };

function decodeXmlEntities(text: string) {
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&(amp|apos|gt|lt|quot);/g, (_, name: string) => xmlEntities[name] ?? "");
}

function readAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([A-Za-z0-9:_-]+)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

function roleOf(attrs: Record<string, string>) {
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "role" || key.endsWith(":role")) return value;
  }
  return "";
}

/**
 * 解析 AMLL TTML（Apple Music 风格逐字歌词）：
 * `<p>` 为一行、`<span begin end>` 为一个词；`x-translation` 是译文，
 * `x-roman`（音译）与 `x-bg`（背景和声）跳过。
 */
export function parseTtml(xml: string): { lines: LyricLine[]; tLines: LyricLine[] } {
  const lines: LyricLine[] = [];
  const tLines: LyricLine[] = [];

  let line: { begin: number; end: number; translation: string; words: LyricWord[] } | null = null;
  let word: LyricWord | null = null;
  const roles: string[] = [];

  const skipping = () => roles.some(role => role === "x-roman" || role === "x-bg" || role === "x-translation");
  const tokenPattern = /<(\/?)([A-Za-z0-9:_-]+)([^>]*)>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenPattern.exec(xml)) !== null) {
    const [, closing, tagName, rawAttrs, text] = match;
    const tag = (tagName ?? "").toLowerCase();

    if (text !== undefined) {
      if (!line) continue;
      const value = decodeXmlEntities(text);
      if (roles.length && roles[roles.length - 1] === "x-translation") {
        line.translation += value;
        continue;
      }
      if (skipping()) continue;
      if (word) {
        word.text += value;
      } else if (line.words.length) {
        if (!value.trim()) {
          if (!line.words[line.words.length - 1].text.endsWith(" ")) line.words[line.words.length - 1].text += " ";
        } else {
          line.words[line.words.length - 1].text += value;
        }
      }
      continue;
    }

    if (!tag) continue;
    if (closing) {
      if (tag === "p") {
        if (line) {
          const words = line.words.filter(item => item.text.trim() !== "");
          const content = words
            .map(item => item.text)
            .join("")
            .trim();
          if (content) {
            const at = line.begin >= 0 ? line.begin : (words[0]?.start ?? 0);
            const quote: LyricLine = { time: at, text: content };
            if (words.length) quote.words = words;
            lines.push(quote);
            const translation = line.translation.trim();
            if (translation) tLines.push({ time: at, text: translation });
          }
        }
        line = null;
        word = null;
        roles.length = 0;
        continue;
      }
      if (tag === "span") {
        if (roles.length) roles.pop();
        word = null;
      }
      continue;
    }

    if (tag === "p") {
      const attrs = readAttributes(rawAttrs);
      line = {
        begin: ttmlTime(attrs.begin ?? "") ?? -1,
        end: ttmlTime(attrs.end ?? "") ?? -1,
        translation: "",
        words: [],
      };
      roles.length = 0;
      word = null;
      continue;
    }

    if (tag === "span" && line) {
      const attrs = readAttributes(rawAttrs);
      const role = roleOf(attrs);
      roles.push(role);
      if (skipping()) continue;

      const start = ttmlTime(attrs.begin ?? "");
      const end = ttmlTime(attrs.end ?? "");
      if (start !== null && end !== null) {
        word = { start, end, text: "" };
        line.words.push(word);
      }
    }
  }

  return { lines, tLines };
}
