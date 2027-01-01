import type { SubtitleFrame, VideoVerse, VocalCue } from "./segments";

import { cleanCaption, isPair, joinWords, pairedLayout, textKey } from "./segments";

/**
 * 增强识别已逐帧核对每屏字幕的起止和文字。这里只负责把一屏屏字幕排成一句句歌词：
 * 不改字，不靠猜测合并或拆开，画面上写的是一行就仍是一行。
 */
interface Row {
  text: string;
  key: string;
  start: number;
  end: number;
  /** 当前文字已经显示了多久，用于区分逐字出现和真正换句。 */
  since: number;
  order: number;
  score: number;
  secondary?: string;
}

/** 首尾相接的两屏之间允许的误差，约一帧。 */
const ADJACENT = 45;
/** 多行滚动时，换行动画会让画面短暂读不出字。 */
const SCROLL = 600;
/** 预告的下一句在轮到当前句后不久就会出现；晚得多的，是唱到才显示的新一句。 */
const PREVIEW = 1000;
/** 淡入淡出时新旧两句会短暂同屏。 */
const CROSSFADE = 500;
/** 逐字、逐词出现时，每一步都很短。 */
const REVEAL = 1500;
/** 字幕只闪断几帧，又没有新的起声，不算第二句。 */
const FLICKER = 120;
const STRONG = 0.65;

function strongNear(cues: VocalCue[], time: number, before: number, after: number) {
  let best: VocalCue | undefined;
  for (const cue of cues) {
    if (cue.time > time + after) break;
    if (cue.strength < STRONG || cue.time < time - before) continue;
    if (!best || Math.abs(cue.time - time) < Math.abs(best.time - time)) best = cue;
  }
  return best;
}

/** 前一屏的文字原样保留，后面又多出一些字。 */
function reveals(row: Row, text: string, key: string, at: number, cues: VocalCue[]) {
  if (key.length <= row.key.length || !key.startsWith(row.key)) return false;
  if (at - row.since < REVEAL) return true;
  // 分段出现的歌词在画面上留有空档。没有空档又停留很久的，更可能是下一句沿用了同样的开头。
  return text.startsWith(row.text) && /^\s/u.test(text.slice(row.text.length)) && !strongNear(cues, at, 150, 400);
}

function collect(frames: SubtitleFrame[], cues: VocalCue[], duration: number) {
  const layout = pairedLayout(frames);
  const rows: Row[] = [];
  let shown: Row[] = [];
  for (const [i, frame] of frames.entries()) {
    const end = frames[i + 1]?.time ?? duration;
    if (end <= frame.time) continue;
    const lines = frame.lines
      .map((line, j) => ({ text: cleanCaption(line), score: frame.scores?.[j] ?? 1 }))
      .filter(line => textKey(line.text));
    const paired = layout && lines.length === 2 && isPair(layout, lines[0].text, lines[1].text);
    const secondary = paired ? lines.pop()?.text : undefined;
    const before = shown.filter(row => frame.time - row.end <= ADJACENT);
    const moved = shown.filter(row => frame.time - row.end > ADJACENT && frame.time - row.end <= SCROLL);
    const next: Row[] = [];
    for (const [order, { text, score }] of lines.entries()) {
      const key = textKey(text);
      const free = before.filter(row => !next.includes(row));
      const sameSecondary = (row: Row) => !secondary || !row.secondary || textKey(row.secondary) === textKey(secondary);
      let row = free.find(old => old.key === key && sameSecondary(old));
      if (!row) {
        const grows = (row: Row) =>
          !secondary || !row.secondary || textKey(secondary).startsWith(textKey(row.secondary));
        row = free.find(old => grows(old) && reveals(old, text, key, frame.time, cues));
        if (row) Object.assign(row, { text, key, since: frame.time, score, secondary: secondary ?? row.secondary });
      }
      // 预告的一行滚到上面来，仍是同一句。
      row ??= moved.find(old => old.key === key && old.order > order && sameSecondary(old) && !next.includes(old));
      // 逐字消失的尾段不是新的一句。
      row ??= free.find(old => end - frame.time < 600 && key.length < old.key.length && old.key.includes(key));
      if (!row) {
        row = { text, key, start: frame.time, end, since: frame.time, order, score };
        rows.push(row);
      }
      row.end = end;
      row.secondary ??= secondary;
      next.push(row);
    }
    if (next.length) shown = next;
  }
  return rows;
}

/** 其他字幕在它停留期间换了好几句，说明这是标题、水印或界面文字。 */
function withoutOverlays(rows: Row[], duration: number) {
  return rows.filter(row => {
    const length = row.end - row.start;
    if (length < 8000) return true;
    const passed = rows.filter(other => other !== row && other.start >= row.start && other.end <= row.end);
    return passed.length < 3 && !(length > duration * 0.85 && passed.length > 0);
  });
}

function withoutFlicker(rows: Row[], cues: VocalCue[]) {
  const result: Row[] = [];
  for (const row of rows) {
    const old = result.findLast(r => r.key === row.key && r.end <= row.start);
    if (old && row.start - old.end <= FLICKER && !strongNear(cues, row.start, 150, 300)) old.end = row.end;
    else result.push(row);
  }
  return result;
}

interface Line {
  row: Row;
  time: number;
  /** 与上一行同时出现、同时消失，画面本身无法说明何时开始唱。 */
  together: boolean;
}

/** 多行滚动或交替显示时，先出现的那行离开以后，才轮到预告的这一行。 */
function takeTurns(rows: Row[]) {
  const lines: Line[] = [];
  const sorted = [...rows].sort((a, b) => a.start - b.start || a.order - b.order);
  for (const row of sorted) {
    let time = row.start;
    let together = false;
    for (const line of lines) {
      const old = line.row;
      if (Math.min(old.end, row.end) - row.start <= CROSSFADE) continue;
      if (old.end < row.end - ADJACENT) {
        if (row.start <= line.time + PREVIEW) time = Math.max(time, old.end);
      } else if (row.start <= line.time + 300) together = true;
    }
    lines.push({ row, time, together: together && time === row.start });
  }
  return lines.sort((a, b) => a.time - b.time || a.row.start - b.row.start || a.row.order - b.row.order);
}

/** 两行同时出现时，按两边的字数估计第二行大约唱到哪里。一行中间换气的起声不能当作下一行。 */
function splitOnset(cues: VocalCue[], from: number, end: number, before: number, after: number) {
  const expected = from + ((end - from) * before) / (before + after);
  const away = (cue: VocalCue) => Math.abs(cue.time - expected);
  const near = cues
    .filter(cue => cue.strength >= STRONG && cue.time > from + 450 && cue.time < end - 100)
    .sort((a, b) => away(a) - away(b));
  // 有两处差不多合适时无法断定，留待校对。
  return { heard: near.at(0), sure: near.length < 2 || away(near[1]) > away(near[0]) * 2 + 400 };
}

export function arrangeScreens(frames: SubtitleFrame[], cues: VocalCue[], duration: number): VideoVerse[] {
  const rows = withoutFlicker(withoutOverlays(collect(frames, cues, duration), duration), cues);
  const lines = takeTurns(rows);
  const verses: VideoVerse[] = [];
  for (const [i, line] of lines.entries()) {
    const { row } = line;
    const prev = verses.at(-1);
    let doubtful = row.score < 0.6;
    let time = line.time;
    let heard: VocalCue | undefined;
    if (line.together && prev) {
      const next = lines.findIndex((other, at) => at > i && !other.together);
      const rest = lines.slice(i, next < 0 ? undefined : next).reduce((sum, other) => sum + other.row.key.length, 0);
      const split = splitOnset(cues, prev.time, row.end, textKey(prev.text).length, rest);
      heard = split.heard;
      doubtful ||= !split.sure;
      if (!heard) {
        // 没有起声可以分界，保持画面上的先后，用空格隔开，不假定第二行的时间。
        prev.text = joinWords(prev.text, row.text, " ");
        prev.review = true;
        continue;
      }
      time = heard.time;
    } else {
      const reach = Math.min(700, row.end - time - 100);
      heard = strongNear(cues, time, 150, reach);
      // 离画面较远的起声要非常清楚，伴奏里的重音不能把整句往后拖。
      if (heard && heard.time - time > 400 && heard.strength < 0.9) heard = undefined;
      if (heard) time = heard.time;
    }
    if (prev && time <= prev.time) time = Math.max(line.time, prev.time + 1);
    if (time >= duration) continue;
    verses.push({
      time: Math.round(time),
      text: row.text,
      review: doubtful || !heard,
      ...(row.secondary ? { secondary: row.secondary } : {}),
    });
  }
  return verses;
}
