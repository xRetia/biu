import { expect, test } from "vitest";

import { calibrateSamples, sampleSpans } from "@/components/lyrics/video/calibrate";
import { judge } from "@/components/lyrics/video/quality";
import { segmentLyrics, type SubtitleFrame, type VocalCue } from "@/components/lyrics/video/segments";

/** 增强识别给出的是逐帧核对过的起止时间，每屏只有一条记录。 */
function timeline(...screens: [start: number, end: number, ...lines: string[]][]): SubtitleFrame[] {
  const frames: SubtitleFrame[] = [];
  for (const [i, [start, end, ...lines]] of screens.entries()) {
    frames.push({ time: start, lines, samples: 4, scores: lines.map(() => 0.95) });
    if (screens[i + 1]?.[0] !== end) frames.push({ time: end, lines: [], samples: 2 });
  }
  return frames;
}

const voice = (time: number, end: number, strength = 0.88): VocalCue => ({ time, end, strength });
const verses = (frames: SubtitleFrame[], cues: VocalCue[] = [], duration = 60000) =>
  segmentLyrics(frames, cues, duration, [], true);
const rows = (...args: Parameters<typeof verses>) => verses(...args).map(v => [v.time, v.text]);

test("没有音轨时严格采用字幕出现的时间，并标记无法核对起唱", () => {
  const result = verses(timeline([1234, 3000, "先开门"], [3480, 5000, "再进屋"]));
  expect(result).toEqual([
    { time: 1234, text: "先开门", review: true },
    { time: 3480, text: "再进屋", review: true },
  ]);
});

test("紧跟画面的清楚起声用来校时，远处的重音不能拖后整句", () => {
  const frames = timeline([1000, 3000, "先开门"], [4000, 6000, "再进屋"], [7000, 9000, "关好窗"]);
  expect(rows(frames, [voice(1140, 2500), voice(4600, 5500, 0.8), voice(7550, 8800, 0.95)])).toEqual([
    [1140, "先开门"],
    [4000, "再进屋"],
    [7550, "关好窗"],
  ]);
});

test("双行滚动时，预告的下一行等上一行离开后才开始，且只出现一次", () => {
  const frames = timeline(
    [1000, 3000, "第一站到了", "第二站还远"],
    [3000, 5000, "第二站还远", "第三站换车"],
    [5000, 7000, "第三站换车"],
  );
  expect(rows(frames)).toEqual([
    [1000, "第一站到了"],
    [3000, "第二站还远"],
    [5000, "第三站换车"],
  ]);
});

test("滚动动画让画面短暂读不出字时，预告的下一行也不会重复", () => {
  const frames = timeline(
    [1000, 3000, "第一站到了", "第二站还远"],
    [3300, 5300, "第二站还远", "第三站换车"],
    [5600, 7600, "第三站换车", "终点站下车"],
    [7900, 9900, "终点站下车"],
  );
  expect(rows(frames)).toEqual([
    [1000, "第一站到了"],
    [3000, "第二站还远"],
    [5300, "第三站换车"],
    [7600, "终点站下车"],
  ]);
  const cues = [voice(1050, 2800), voice(3350, 5200), voice(5650, 7500)];
  expect(rows(frames, cues).slice(0, 3)).toEqual([
    [1050, "第一站到了"],
    [3350, "第二站还远"],
    [5650, "第三站换车"],
  ]);
});

test("唱到才显示的第二行按出现的时间算，不等上一行离开", () => {
  const added = timeline([1000, 3000, "先开门"], [3000, 5000, "先开门", "再进屋"], [5000, 5200, "再进屋"]);
  expect(rows(added)).toEqual([
    [1000, "先开门"],
    [3000, "再进屋"],
  ]);
  const history = timeline(
    [1000, 3000, "先开门"],
    [3000, 5000, "先开门", "再进屋"],
    [5000, 7000, "再进屋", "关好窗"],
    [7000, 9000, "关好窗", "拉上帘"],
  );
  expect(rows(history).map(r => r[0])).toEqual([1000, 3000, 5000, 7000]);
});

test("换屏时声音没有停顿，画面上的两行仍是两行", () => {
  const list = ["先开门", "再进屋", "关好窗", "拉上帘", "打开灯", "坐下来", "喝口水", "歇一会"];
  const frames = timeline(...list.map((text, i): [number, number, string] => [1000 + i * 2000, 3000 + i * 2000, text]));
  // 第四句和第三句连着唱，没有新的起声。
  const cues = list.flatMap((_, i) =>
    i === 3 ? [] : [voice(1050 + i * 2000, 2800 + i * 2000 + (i === 2 ? 2000 : 0))],
  );
  const result = verses(frames, cues);
  expect(result.map(v => v.text)).toEqual(list);
  expect(result[3]).toMatchObject({ time: 7000, review: true });
});

test("上下两行交替刷新时按各自开始唱的先后排列", () => {
  const frames = timeline(
    [1000, 3000, "带上雨伞", "记得关灯"],
    [3000, 5000, "穿好外套", "记得关灯"],
    [5000, 7000, "穿好外套", "锁上大门"],
    [7000, 9000, "锁上大门"],
  );
  expect(rows(frames)).toEqual([
    [1000, "带上雨伞"],
    [3000, "记得关灯"],
    [5000, "穿好外套"],
    [7000, "锁上大门"],
  ]);
});

test("逐字出现和分段出现都只留下完整的一句，时间取最早出现", () => {
  const frames = timeline(
    [1000, 1200, "去"],
    [1200, 1400, "去楼"],
    [1400, 1600, "去楼下"],
    [1600, 4000, "去楼下取快递"],
    [4500, 7000, "慢慢走"],
    [7000, 9000, "慢慢走 别着急"],
  );
  expect(rows(frames)).toEqual([
    [1000, "去楼下取快递"],
    [4500, "慢慢走 别着急"],
  ]);
});

test("重复的副歌、只差一个字的两句都要保留", () => {
  const frames = timeline(
    [1000, 3000, "早点回家"],
    [3400, 5000, "早点回家"],
    [5000, 7000, "早点出门"],
    [7000, 9000, "早点回家"],
  );
  expect(rows(frames).map(r => r[1])).toEqual(["早点回家", "早点回家", "早点出门", "早点回家"]);
});

test("只有标点变化或闪断几帧不会多出一行", () => {
  const frames = timeline(
    [1000, 2000, "今天有雨"],
    [2000, 3000, "今天有雨。"],
    [3080, 4000, "今天有雨"],
    [4000, 6000, "带把伞"],
  );
  expect(rows(frames)).toEqual([
    [1000, "今天有雨"],
    [4000, "带把伞"],
  ]);
});

test("一直停在画面上的标题和水印不算歌词", () => {
  const frames = timeline(
    [0, 2000, "某某频道"],
    [2000, 5000, "某某频道", "先开门"],
    [5000, 8000, "某某频道", "再进屋"],
    [8000, 11000, "某某频道", "关好窗"],
    [11000, 14000, "某某频道", "拉上帘"],
  );
  expect(rows(frames, [], 14000).map(r => r[1])).toEqual(["先开门", "再进屋", "关好窗", "拉上帘"]);
});

test("画面里的停顿空格原样保留，故意写错的字也不改", () => {
  expect(rows(timeline([1000, 3000, "蓝瘦 香菇"], [3000, 5000, "YYDS 绝绝子"]))).toEqual([
    [1000, "蓝瘦 香菇"],
    [3000, "YYDS 绝绝子"],
  ]);
});

test("双语字幕的两行共用一个时间，不拼成长句", () => {
  const frames = timeline(
    [1000, 3000, "请排队", "Please line up"],
    [3000, 5000, "扶好栏杆", "Hold the rail"],
    [5000, 7000, "小心台阶", "Watch your step"],
  );
  expect(verses(frames).map(v => [v.time, v.text, v.secondary])).toEqual([
    [1000, "请排队", "Please line up"],
    [3000, "扶好栏杆", "Hold the rail"],
    [5000, "小心台阶", "Watch your step"],
  ]);
});

test("日文歌里整句英文或汉字的一屏，下面仍是译文", () => {
  const frames = timeline(
    [1000, 3000, "ドアを開けて", "把门打开"],
    [3000, 5000, "I love you", "我爱你"],
    [5000, 7000, "永遠", "永远"],
    [7000, 9000, "雨が止んだ", "雨停了"],
    [9000, 11000, "傘を閉じて", "收起伞"],
  );
  expect(verses(frames).map(v => [v.text, v.secondary])).toEqual([
    ["ドアを開けて", "把门打开"],
    ["I love you", "我爱你"],
    ["永遠", "永远"],
    ["雨が止んだ", "雨停了"],
    ["傘を閉じて", "收起伞"],
  ]);
});

test("双语字幕逐段出现时译文跟着变长，开头相同的下一句各有译文", () => {
  const frames = timeline(
    [1000, 1400, "我们", "We"],
    [1400, 4000, "我们一起去远方", "We go far away"],
    [4000, 5200, "走吧", "Let's go"],
    [5200, 8000, "走吧走吧别回头", "Come on, don't look back"],
  );
  expect(verses(frames).map(v => [v.time, v.text, v.secondary])).toEqual([
    [1000, "我们一起去远方", "We go far away"],
    [4000, "走吧", "Let's go"],
    [5200, "走吧走吧别回头", "Come on, don't look back"],
  ]);
});

test("一行中间换气时，第二行不会提前", () => {
  const frames = timeline([1000, 6500, "慢慢走 别着急", "我在这里等你"]);
  const cues = [voice(1050, 2100), voice(2400, 3500), voice(3900, 6200)];
  expect(verses(frames, cues)).toEqual([
    { time: 1050, text: "慢慢走 别着急", review: false },
    { time: 3900, text: "我在这里等你", review: false },
  ]);
});

test("两行同时出现又同时消失时，有起声才分开，否则留待校对", () => {
  const frames = timeline([1000, 5000, "买两杯豆浆", "一杯要热的"]);
  expect(rows(frames, [voice(1050, 2600), voice(3010, 4700)])).toEqual([
    [1050, "买两杯豆浆"],
    [3010, "一杯要热的"],
  ]);
  expect(verses(frames)).toEqual([{ time: 1000, text: "买两杯豆浆 一杯要热的", review: true }]);
});

function scored(scores: number[], every = 3000) {
  const frames = scores.map((score, i) => ({ time: i * every, lines: ["第" + i + "句"], samples: 4, scores: [score] }));
  const lines = frames.map(f => ({ time: f.time, text: f.lines[0], review: false }));
  return judge(frames, lines, scores.length * every);
}

test("把握程度决定自动采用、请用户校对，还是完全不用", () => {
  expect(scored(Array(40).fill(0.97))).toBe("reliable");
  // 偶尔一两句没把握不影响整首。
  expect(scored([...Array(38).fill(0.95), 0.3, 0.4])).toBe("reliable");
  expect(scored([...Array(28).fill(0.92), ...Array(12).fill(0.35)])).toBe("doubtful");
  expect(scored(Array(40).fill(0.35))).toBe("unreliable");
  // 四分钟里零星读到几句，多半是画面里的特效字。
  expect(scored([0.9, 0.5, 0.95, 0.6, 0.9, 0.4], 40000)).toBe("unreliable");
  // 读得再清楚，几分钟只有几句也不像整首歌词，可能只是片头的制作名单。
  expect(scored(Array(6).fill(0.97), 40000)).toBe("doubtful");
  expect(scored([], 1000)).toBe("unreliable");
});

test("系统文字识别没有把握程度，只拦下满是单字碎片的结果", () => {
  const lines = (texts: string[]) => texts.map((text, i) => ({ time: i * 1000, text, review: true }));
  expect(judge([], lines(["先开门", "再进屋"]), 5000)).toBe("reliable");
  expect(judge([], lines(["门", "一", "再进屋", "丨"]), 5000)).toBe("unreliable");
});

const words = ["北门集合", "带好行李", "核对车次", "按序上车", "检查车票", "到站下车", "走出车站", "穿过马路"];
const song = Array.from({ length: 40 }, (_, i) => ({ time: 5000 + i * 4000, text: words[i % 8] + ((i / 8) | 0) }));
const stamp = (ms: number) =>
  "[" + String((ms / 60000) | 0).padStart(2, "0") + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0") + "]";
const lrc = (list: { time: number; text: string }[]) => list.map(l => stamp(l.time) + l.text).join("\n");
const duration = 180000;

function sampled(shift: (time: number, i: number) => number, list = song) {
  const cached = { lyrics: lrc(song) };
  const spans = sampleSpans(cached, duration)!;
  const seen = list
    .map((l, i) => ({ time: shift(l.time, i), text: l.text, review: false }))
    .filter(l => spans.some(([from, to]) => l.time >= from && l.time < to));
  return calibrateSamples(cached, seen, spans, duration);
}

test("抽样只读全片的一小部分，歌词太短时不抽样", () => {
  const spans = sampleSpans({ lyrics: lrc(song) }, duration)!;
  expect(spans).toHaveLength(3);
  expect(spans.reduce((sum, [from, to]) => sum + to - from, 0)).toBeLessThan(duration * 0.3);
  expect(sampleSpans({ lyrics: lrc(song.slice(0, 8)) }, duration)).toBeUndefined();
  expect(sampleSpans(undefined, duration)).toBeUndefined();
});

test("三段偏移一致时整体平移，保留整首歌词", () => {
  const result = sampled((time, i) => time + 1500 + [0, 40, -30][i % 3]);
  expect(result?.verses).toHaveLength(song.length);
  expect(Math.abs(result!.delta - 1500)).toBeLessThanOrEqual(40);
  expect(sampled(time => time - 2000)?.delta).toBe(-2000);
});

test("变速、剪辑、改词和本来就对得上的歌词都不套用抽样结果", () => {
  expect(sampled(time => time * 1.02 + 500)).toBeUndefined();
  expect(sampled(time => time + (time > 80000 ? 6000 : 1500))).toBeUndefined();
  expect(
    sampled(
      time => time + 1500,
      song.map((l, i) => (i % 5 ? l : { ...l, text: "换了新词" + i })),
    ),
  ).toBeUndefined();
  expect(sampled(time => time + 80)).toBeUndefined();
});
