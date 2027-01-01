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

export type Span = [from: number, to: number];

/** 从歌曲的前、中、后各取一小段，用来核对已有歌词。歌词太短时不值得抽样。 */
export function sampleSpans(cached: MusicLyrics | undefined, duration: number): Span[] | undefined {
  const lines = parseLrcToLines(cached?.lyrics).filter(line => visibleText(line.text));
  if (lines.length < 12 || duration < 90000) return;
  const spans = [0.2, 0.5, 0.8].map((at): Span => {
    const { time } = lines[Math.floor(lines.length * at)];
    return [Math.max(0, time - 6000), Math.min(duration, time + 9000)];
  });
  if (spans.some((span, i) => span[1] - span[0] < 8000 || (i > 0 && span[0] < spans[i - 1][1] + 5000))) return;
  return spans;
}

/** 抽到的每一段都要逐字对上连续几句，并且三段的偏移一致，才平移整首歌词。 */
export function calibrateSamples(
  cached: MusicLyrics | undefined,
  verses: VideoVerse[],
  spans: Span[],
  duration: number,
  least = 300,
) {
  if (!cached?.lyrics || verses.some(row => row.secondary)) return;
  const source = parseLrcToLines(cached.lyrics);
  const keys = source.map(line => visibleText(line.text));
  // 副歌可能在几处都对得上，先列出全部可能，再看哪一个偏移能同时解释三段。
  const options = spans.map(([from, to]) => {
    // 时段开头已经在画面上的字幕不知道何时出现，结尾的一句可能没有读完。
    const seen = verses.filter(row => row.time > from + 300 && row.time < to - 1000);
    if (seen.length < 2) return [];
    return source.flatMap((_, start) => {
      if (seen.some((row, i) => !keys[start + i] || keys[start + i] !== visibleText(row.text))) return [];
      const offsets = seen.map((row, i) => row.time - source[start + i].time);
      const delta = median(offsets);
      return offsets.some(value => Math.abs(value - delta) > 250) ? [] : [{ start, delta }];
    });
  });
  const matches = options[0].flatMap(first => {
    const rest = options.slice(1).map(list => list.filter(o => Math.abs(o.delta - first.delta) <= 150));
    if (rest.some(list => list.length !== 1)) return [];
    const picked = [first, ...rest.flat()];
    return picked.every((o, i) => i === 0 || o.start > picked[i - 1].start) ? [median(picked.map(o => o.delta))] : [];
  });
  if (matches.length !== 1) return;
  const [delta] = matches;
  // 时间本来就对得上，说明用户想改的不是时间，仍然完整识别。
  if (Math.abs(delta) < least) return;
  return shiftLyrics(cached, source, delta, duration);
}

/** 后台给同一份歌词补上逐字时间后，把已经算好的平移用到新的版本上。文字不同时返回 undefined。 */
export function shiftAgain(cached: MusicLyrics, before: MusicLyrics, delta: number, duration: number) {
  const source = parseLrcToLines(cached.lyrics);
  const old = parseLrcToLines(before.lyrics);
  const same = (line: LyricLine, i: number) =>
    line.time === old[i].time && visibleText(line.text) === visibleText(old[i].text);
  return source.length === old.length && source.every(same) ? shiftLyrics(cached, source, delta, duration) : undefined;
}

function shiftLyrics(cached: MusicLyrics, source: LyricLine[], delta: number, duration: number) {
  const lines = shifted(source, delta, duration);
  if (!lines) return;
  const originalTimes = new Set(source.map(line => line.time));
  const translation = parseLrcToLines(cached.tLyrics);
  const paired = translation.filter(line => originalTimes.has(line.time)).length;
  // 译文里可能多出一两行制作信息，其余能对上就一起平移。时间全然不同的译文本来就无法显示。
  const translated =
    translation.length && paired >= translation.length * 0.8 ? shifted(translation, delta, duration) : undefined;
  return {
    text: serializeLrcToText(lines),
    translated: translated ? serializeLrcToText(translated) : undefined,
    verses: lines.map(({ text, time }): VideoVerse => ({ text, time, review: false })),
    delta,
  };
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
  const moved = shiftLyrics(cached, source, delta, duration);
  return moved && { ...moved, verses: moved.verses.map((line, i) => ({ ...line, review: verses[i].review })) };
}
