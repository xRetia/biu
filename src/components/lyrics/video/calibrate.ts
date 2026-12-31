import type { VideoVerse } from "./segments";

import { parseLrcToLines, serializeLrcToText } from "../get-lyrics";

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return Math.round((sorted[middle] + sorted[sorted.length - 1 - middle]) / 2);
}

function visibleText(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}♪♫♩]/gu, "");
}

function shifted(lines: LyricLine[], delta: number, duration: number) {
  const result: LyricLine[] = [];
  for (const line of lines) {
    const time = line.time + delta;
    if (time < 0 || time >= duration || time <= (result.at(-1)?.time ?? -1)) return;
    const words = line.words?.map(word => ({ ...word, start: word.start + delta, end: word.end + delta }));
    if (words?.some(word => word.start < 0 || word.end < word.start || word.start >= duration || word.end > duration))
      return;
    result.push({ time, text: line.text, words });
  }
  return result;
}

/**
 * 只有整首的分行、文字和顺序都吻合，且各段的偏移一致时，才复用旧 LRC。
 * 避免只对上重复副歌，误把原曲版本套到翻唱、填词或剪辑版上。
 */
export function calibrateLyrics(cached: MusicLyrics | undefined, verses: VideoVerse[], duration: number) {
  if (!cached?.lyrics || verses.length < 4) return;
  const source = parseLrcToLines(cached.lyrics);
  if (source.length !== verses.length) return;
  const keys = source.map(line => visibleText(line.text));
  if (keys.some((key, i) => !key || key !== visibleText(verses[i].text)) || new Set(keys).size < 4) return;

  const offsets = verses.map((line, i) => line.time - source[i].time);
  const delta = median(offsets);
  const errors = offsets.map(value => Math.abs(value - delta));
  // 单帧采样间隔 250 ms。允许偶发误差，但不能把逐段变化的延迟当成全曲偏移。
  const half = Math.floor(offsets.length / 2);
  if (
    median(errors) > 150 ||
    errors.some(d => d > 400) ||
    Math.abs(median(offsets.slice(0, half)) - median(offsets.slice(-half))) > 150
  )
    return;
  const lines = shifted(source, delta, duration);
  if (!lines) return;
  const originalTimes = new Set(source.map(line => line.time));
  const translation = parseLrcToLines(cached.tLyrics);
  const translated =
    translation.length && translation.every(line => originalTimes.has(line.time))
      ? shifted(translation, delta, duration)
      : undefined;
  return {
    text: serializeLrcToText(lines),
    translated: translated ? serializeLrcToText(translated) : undefined,
    verses: lines.map(({ text, time }, i) => ({ text, time, review: verses[i].review })),
    delta,
  };
}
