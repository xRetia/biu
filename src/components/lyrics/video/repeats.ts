// 与 voice.rs 的 20 ms 频带位图对应。只比较已经识别出的重复歌词。
const STEP = 20;
const WINDOW = 2000 / STEP;
const SEARCH = 640 / STEP;

function countBands(bits: number) {
  let n = bits - ((bits >>> 1) & 0x55555555);
  n = (n & 0x33333333) + ((n >>> 2) & 0x33333333);
  return (((n + (n >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function audioDelay(bands: number[], first: number, second: number) {
  const a = Math.round(first / STEP),
    b = Math.round(second / STEP);
  if (a < 0 || b - SEARCH <= a + WINDOW || b + WINDOW + SEARCH > bands.length) return;
  // 比较同一段的频带交集；不能用大量共同的静音抬高匹配度。
  const scores: number[] = [];
  let peak = 0,
    total = 0;
  for (let k = -SEARCH; k <= SEARCH; k++) {
    let shared = 0,
      size = 0,
      active = 0;
    for (let j = 0; j < WINDOW; j++) {
      const left = bands[a + j],
        right = bands[b + k + j];
      if (left && right) active++;
      shared += countBands(left & right);
      size += countBands(left) + countBands(right);
    }
    const score = active >= WINDOW * 0.6 && size ? (2 * shared) / size : 0;
    if (!scores.length || score > scores[peak]) peak = scores.length;
    scores.push(score);
    total += score;
  }
  // 平坦、周期性强或有多个相近峰时保留原时间，避免执意对齐伴奏的节拍。
  const best = scores[peak];
  if (
    best < 0.6 ||
    best - total / scores.length < 0.1 ||
    scores.some((score, i) => Math.abs(i - peak) >= 5 && best - score < 0.025)
  )
    return;
  return (b - a + peak - SEARCH) * STEP;
}

interface Line {
  time: number;
  end: number;
  review: boolean;
}

/** 只校正相邻歌词也相同、且音轨证实有重复的唱段。绝不复制歌词或强行套用整段固定延时。 */
export function alignRepeats(lines: Line[], keys: string[], bands: number[]) {
  if (!bands.length || lines.length < 4) return;
  const groups = new Map<string, number[]>();
  for (const [i, key] of keys.entries()) {
    if (key.length < 4 || lines[i].end - lines[i].time < 1600) continue;
    const group = groups.get(key) ?? [];
    group.push(i);
    groups.set(key, group);
  }
  // 限制异常密集的字幕或重复水印占用主线程。
  let remaining = 512;
  for (const indices of groups.values()) {
    if (indices.length < 2 || indices.length > 12) continue;
    const first = indices[0];
    const matches = [{ index: first, delay: 0 }];
    for (const index of indices.slice(1)) {
      const related = [-1, 1].some(
        d => keys[first + d] && keys[first + d] !== keys[first] && keys[first + d] === keys[index + d],
      );
      if (!related || lines[index].time - lines[first].time < 4000) continue;
      if (--remaining < 0) return;
      const delay = audioDelay(bands, lines[first].time, lines[index].time);
      if (delay !== undefined) matches.push({ index, delay });
    }
    if (matches.length < 2) continue;
    const starts = matches.map(({ index, delay }) => lines[index].time - delay);
    const min = Math.min(...starts),
      max = Math.max(...starts);
    if (max - min < 80 || max - min > 500) continue;
    // 取两端中点，每句最多移动 250 ms。冲突时整组不动。
    const center = Math.round((min + max) / 2);
    if (
      matches.some(({ index, delay }) => {
        const time = center + delay;
        return (
          time < 0 ||
          time <= (lines[index - 1]?.time ?? -1) ||
          time >= Math.min(lines[index].end, lines[index + 1]?.time ?? Infinity)
        );
      })
    )
      continue;
    for (const { index, delay } of matches) {
      const line = lines[index];
      if (Math.abs(line.time - center - delay) >= 100) line.review = true;
      line.time = center + delay;
    }
  }
}
