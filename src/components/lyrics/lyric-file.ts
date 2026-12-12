import { parseLrcToLines } from "./get-lyrics";

/** 导入歌词文件的大小上限：正常歌词/字幕文件只有几十 KB */
export const MAX_LYRIC_FILE_BYTES = 2 * 1024 * 1024;

export const LYRIC_FILE_ACCEPT = ".lrc,.srt,.vtt,.txt";

/** `HH:MM:SS,mmm`（SRT）或 `[HH:]MM:SS.mmm`（WebVTT，小时可省略） */
const srtTimePattern = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;

function srtTimeToMs(value: string) {
  const match = srtTimePattern.exec(value);
  if (!match) return null;

  const [, hours = "0", minutes, seconds, millis] = match;

  return Number(hours) * 3600000 + Number(minutes) * 60000 + Number(seconds) * 1000 + Number(millis.padEnd(3, "0"));
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/**
 * 去掉字幕里的样式标签（`<i>`、`<font ...>`、`{\an8}`）并还原常见 HTML 实体。
 * 标签长度设了上限：文件是用户任选的，未闭合的 `<` 不能让正则回溯到卡死界面
 */
function stripSubtitleMarkup(text: string) {
  return text
    .replace(/<[^<>\n]{1,200}>/g, "")
    .replace(/\{\\[^{}\n]{0,200}\}/g, "")
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/g, (_, name: string) => HTML_ENTITIES[name])
    .trim();
}

/** 增强型 LRC 的逐字时间标签，如 `<00:12.34>`，显示时不需要 */
const wordTimeTagPattern = /<\d{1,2}:\d{2}(?:[.:]\d{1,3})?>/g;

/**
 * 解析 SRT / WebVTT 字幕为歌词行：每个字幕块取开始时间，多行文字用空格合并
 */
export function parseSrtToLines(raw: string): LyricLine[] {
  const blocks = raw.replace(/\r\n?/g, "\n").split(/\n\s*\n/);
  const result: LyricLine[] = [];

  for (const block of blocks) {
    const rows = block.split("\n");
    const timeRowIndex = rows.findIndex(row => row.includes("-->"));
    if (timeRowIndex < 0) continue;

    const time = srtTimeToMs(rows[timeRowIndex].split("-->")[0]);
    if (time === null) continue;

    const text = rows
      .slice(timeRowIndex + 1)
      .map(stripSubtitleMarkup)
      .filter(Boolean)
      .join(" ");
    if (text) result.push({ time, text });
  }

  return result.toSorted((a, b) => a.time - b.time);
}

/**
 * 按扩展名解析歌词文件；没有扩展名或 .txt 时先按 LRC 解析，没有时间标签再按 SRT 尝试
 */
export function parseLyricFile(fileName: string, raw: string): LyricLine[] {
  const ext = fileName.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  if (ext === "srt" || ext === "vtt") return parseSrtToLines(raw);

  const lrcLines = parseLrcToLines(raw.replace(wordTimeTagPattern, ""));
  if (lrcLines.length || ext === "lrc") return lrcLines;

  return parseSrtToLines(raw);
}

/**
 * 解码歌词文件：带 UTF-16 BOM 的按 UTF-16 读；否则优先严格 UTF-8（含 BOM），
 * 失败时按 GB18030 解码，兼容常见的 GBK 编码 LRC
 */
export function decodeLyricFile(buffer: ArrayBuffer) {
  const head = new Uint8Array(buffer, 0, Math.min(2, buffer.byteLength));
  if (head[0] === 0xff && head[1] === 0xfe) return new TextDecoder("utf-16le").decode(buffer);
  if (head[0] === 0xfe && head[1] === 0xff) return new TextDecoder("utf-16be").decode(buffer);

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
  } catch {
    return new TextDecoder("gb18030").decode(buffer);
  }
}
