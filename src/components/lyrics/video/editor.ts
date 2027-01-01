import { cleanCaption, type VideoVerse } from "./segments";

export function clockLabel(time: number) {
  const ms = Math.max(0, Math.round(time));
  const pad = (n: number) => String(n).padStart(2, "0");
  return pad(Math.floor(ms / 60000)) + ":" + pad(Math.floor(ms / 1000) % 60) + "." + String(ms % 1000).padStart(3, "0");
}

export function validVerses(lines: VideoVerse[], duration: number) {
  return (
    lines.length > 0 &&
    lines.every(
      ({ time, text }, i) =>
        Number.isSafeInteger(time) &&
        time >= 0 &&
        time < duration &&
        (!i || time > lines[i - 1].time) &&
        !!cleanCaption(text),
    )
  );
}

export function moveVerse(lines: VideoVerse[], index: number, time: number, duration: number) {
  const line = lines[index];
  const ms = Math.round(time);
  if (
    !line ||
    !Number.isSafeInteger(ms) ||
    ms < 0 ||
    ms >= duration ||
    ms <= (lines[index - 1]?.time ?? -1) ||
    ms >= (lines[index + 1]?.time ?? duration)
  )
    return lines;
  return lines.with(index, { ...line, time: ms, review: false });
}

export function mergeNext(lines: VideoVerse[], index: number) {
  const left = lines[index],
    right = lines[index + 1];
  if (!left || !right) return lines;
  const betweenHan = /\p{Script=Han}\s*$/u.test(left.text) && /^\s*\p{Script=Han}/u.test(right.text);
  const secondary = cleanCaption([left.secondary, right.secondary].filter(Boolean).join(" "));
  return lines.toSpliced(index, 2, {
    time: left.time,
    text: cleanCaption(left.text.trim() + (betweenHan ? "" : " ") + right.text.trim()),
    ...(secondary ? { secondary } : {}),
    review: false,
  });
}

export function splitAt(lines: VideoVerse[], index: number, cursor: number, playhead: number, duration: number) {
  const line = lines[index];
  if (!line || cursor <= 0 || cursor >= line.text.length || /[\uDC00-\uDFFF]/.test(line.text[cursor])) return lines;
  const left = cleanCaption(line.text.slice(0, cursor)),
    right = cleanCaption(line.text.slice(cursor));
  const end = lines[index + 1]?.time ?? duration;
  if (!left || !right || end - line.time < 2) return lines;
  const exact = Number.isFinite(playhead) && Math.round(playhead) > line.time && Math.round(playhead) < end;
  const estimate =
    line.time +
    (Math.min(end - line.time, Math.max(2000, line.text.length * 450)) * left.length) / (left.length + right.length);
  const time = exact ? Math.round(playhead) : Math.min(end - 1, Math.max(line.time + 1, Math.round(estimate)));
  return lines.toSpliced(
    index,
    1,
    { time: line.time, text: left, review: !!line.secondary, ...(line.secondary ? { secondary: line.secondary } : {}) },
    { time, text: right, review: !exact },
  );
}
