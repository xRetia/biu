import { expect, test } from "vitest";

import { alignRepeats } from "@/components/lyrics/video/repeats";
import { segmentLyrics } from "@/components/lyrics/video/segments";

const keys = ["站在车站", "打开地图", "站在车站", "打开地图"];
const rows = () => [1000, 3600, 9400, 12000].map(time => ({ time, end: time + 2200, review: false }));
const sequence = (seed: number) =>
  Array.from({ length: 160 }, () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return seed & (seed >>> 8);
  });
function bands(offset = 8000) {
  const values = Array<number>(800).fill(0);
  const put = (start: number, source: number[]) => values.splice(start / 20, source.length, ...source);
  put(1000, sequence(5));
  put(1000 + offset, sequence(5));
  return values;
}

test("歌词和相邻上下文一致、两段声音匹配时，限制每次调整幅度并保留两个起点", () => {
  const items = rows();
  alignRepeats(items, keys, bands());
  expect(items.map(line => line.time)).toEqual([1200, 3600, 9200, 12000]);
  expect(items.map(line => line.review)).toEqual([true, false, true, false]);
});
test("文字相同但换了唱法、只有静音、固定频带或匀速节拍时不推断复唱时间", () => {
  const different = bands();
  different.splice(450, 160, ...sequence(42));
  const periodic = Array.from({ length: 800 }, (_, i) => 1 << (i % 10));
  for (const trace of [different, [], Array(800).fill(0), Array(800).fill(7), periodic, bands(7800)]) {
    const items = rows();
    alignRepeats(items, keys, trace);
    expect(items).toEqual(rows());
  }
});
test("隔离的同一句、没有发声或挪动后会越界，保持原时间和行数", () => {
  const other = rows();
  alignRepeats(other, [...keys.slice(0, 3), "今天不去"], bands());
  expect(other).toEqual(rows());
  const tight = rows();
  tight.splice(1, 0, { time: 1150, end: 3400, review: false });
  tight.splice(4, 0, { time: 9600, end: 11400, review: false });
  const original = structuredClone(tight);
  alignRepeats(tight, [keys[0], "遮挡", keys[1], keys[2], "遮挡", keys[3]], bands());
  expect(tight).toEqual(original);
  const frames = rows().map(({ time }, i) => ({ time, lines: [keys[i]], samples: 8 }));
  const result = segmentLyrics(frames, [], 15000, bands());
  expect(result.map(line => line.time)).toEqual([1000, 3600, 9400, 12000]);
});
test("重唱校时使用提取进程返回的频带，不更改歌词文字和顺序", () => {
  const frames = rows().map(({ time }, i) => ({ time, lines: [keys[i]], samples: 8 }));
  const cues = rows().map(({ time, end }) => ({ time, end, strength: 0.9 }));
  const result = segmentLyrics(frames, cues, 15000, bands());
  expect(result.map(line => line.time)).toEqual([1200, 3600, 9200, 12000]);
  expect(result.map(line => line.text)).toEqual(keys);
});
