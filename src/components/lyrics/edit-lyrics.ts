import { parseLrcToLines, serializeLrcToText } from "./get-lyrics";
import { textKey } from "./video/segments";

export interface EditableRow {
  time: number;
  text: string;
  /** 同一时间的译文，没有译文的句子不提供。 */
  secondary?: string;
}

/** 列出当前歌词的每一句。译文按时间对应，与播放页的显示方式一致。 */
export function editableRows(cached?: MusicLyrics): EditableRow[] {
  const translation = new Map(parseLrcToLines(cached?.tLyrics).map(line => [line.time, line.text]));
  return parseLrcToLines(cached?.lyrics).map(({ time, text }) => {
    const secondary = translation.get(time);
    return secondary === undefined ? { time, text } : { time, text, secondary };
  });
}

// 键入的内容不能给同一行带来第二个时间戳。去掉一个之后，剩下的字还可能拼成新的。
function typed(text: string) {
  const tag = /\[\d+:\d+(?:[.:]\d+)?\]/g;
  let rest = text;
  while (rest.search(tag) >= 0) rest = rest.replace(tag, "");
  return rest.replace(/\s/g, " ").trim();
}

// 字数没变时沿用原来的逐字时间；字数变了就无法对应，这一句改为整句显示。
function retime(line: LyricLine, text: string): LyricLine {
  const plain = { time: line.time, text: text.replace(/ +/g, " ") };
  if (!line.words) return plain;
  // 首尾的空格不显示，但仍归在第一个和最后一个词里。
  const [, before, core, after] = /^(\s*)(.*?)(\s*)$/su.exec(line.words.map(word => word.text).join(""))!;
  if (Array.from(core).length !== Array.from(text).length) return plain;
  const letters = Array.from(before + text + after);
  let at = 0;
  const words = line.words.map(word => {
    const from = at;
    at += Array.from(word.text).length;
    return { ...word, text: letters.slice(from, at).join("") };
  });
  return { ...line, text, words };
}

// 修改期间歌词可能被整体平移，或补上了逐字时间。按原句和它第几次出现重新找到位置。
function locate(rows: EditableRow[], current: EditableRow[]) {
  const group = (list: EditableRow[]) => {
    const places = new Map<string, number[]>();
    list.forEach(({ text }, i) => {
      const key = textKey(text) || text;
      places.set(key, [...(places.get(key) ?? []), i]);
    });
    return places;
  };
  const found = new Map<number, number>();
  const places = group(current);
  for (const [key, from] of group(rows)) {
    const to = places.get(key);
    if (to?.length === from.length) from.forEach((row, i) => found.set(row, to[i]));
  }
  return found;
}

/** 修改期间歌词被平移或补上逐字时间后，把还没保存的修改挪到新歌词上。有一句对不上就返回 undefined。 */
export function moveEdits(base: MusicLyrics, rows: EditableRow[], current: MusicLyrics) {
  const before = editableRows(base);
  const moved = editableRows(current);
  const found = locate(before, moved);
  for (const [i, row] of rows.entries()) {
    const text = row.text !== before[i].text;
    const secondary = row.secondary !== before[i].secondary;
    if (!text && !secondary) continue;
    const at = found.get(i);
    if (at === undefined) return;
    moved[at] = { ...moved[at], ...(text && { text: row.text }), ...(secondary && { secondary: row.secondary }) };
  }
  return moved;
}

/**
 * 只替换改过的字，时间保持不变。清空的一句连同译文一起删除。
 * base 是开始修改时的歌词，current 是保存这一刻的歌词。改过的句子在 current 里找不到，或全部清空时返回 undefined。
 */
export function applyEdits(base: MusicLyrics, rows: EditableRow[], current = base) {
  const before = editableRows(base);
  const now = editableRows(current);
  const found = base.lyrics === current.lyrics ? undefined : locate(before, now);
  const edits = new Map<number, EditableRow>();
  for (const [i, row] of rows.entries()) {
    if (row.text === before[i].text && row.secondary === before[i].secondary) continue;
    const at = found ? found.get(i) : i;
    if (at === undefined) return;
    edits.set(at, {
      time: now[at].time,
      text: row.text === before[i].text ? now[at].text : typed(row.text),
      secondary: row.secondary === before[i].secondary ? undefined : typed(row.secondary ?? ""),
    });
  }
  const removed = new Set<number>();
  const secondary = new Map<number, string>();
  const lines = parseLrcToLines(current.lyrics).flatMap((line, i) => {
    const edit = edits.get(i);
    if (!edit) return [line];
    if (!edit.text) {
      removed.add(line.time);
      return [];
    }
    if (edit.secondary !== undefined) secondary.set(line.time, edit.secondary);
    return edit.text === line.text ? [line] : [retime(line, edit.text)];
  });
  if (!lines.length) return;
  // 同一时间可能有两句，只要还留着一句就保留译文。
  for (const { time } of lines) removed.delete(time);
  const translation = parseLrcToLines(current.tLyrics).flatMap(line => {
    const text = secondary.get(line.time);
    if (removed.has(line.time) || text === "") return [];
    return text === undefined ? [line] : [retime(line, text)];
  });
  const shown = new Set(translation.map(line => line.time));
  for (const [time, text] of secondary) if (text && !shown.has(time)) translation.push({ time, text });
  translation.sort((a, b) => a.time - b.time);
  const untouched = !removed.size && !secondary.size;
  return {
    lyrics: serializeLrcToText(lines),
    tLyrics: untouched ? current.tLyrics : serializeLrcToText(translation),
  };
}
