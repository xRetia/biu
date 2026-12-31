import { expect, test } from "vitest";

import { segmentLyrics, type SubtitleFrame, type VocalCue } from "@/components/lyrics/video/segments";

function screen(start: number, end: number, ...texts: string[]): SubtitleFrame[] {
  return Array.from({ length: (end - start) / 250 }, (_, index) => ({
    time: start + index * 250,
    lines: texts,
    samples: 1,
  }));
}

const voice = (time: number, end: number, strength = 0.88): VocalCue => ({ time, end, strength });
const result = (frames: SubtitleFrame[], cues: VocalCue[] = []) =>
  segmentLyrics(frames, cues, frames.at(-1)!.time + 250).map(l => [l.time, l.text]);

test("跨屏短语在连续发声中合并，但有独立起音的短句不会被吞", () => {
  const frames = [
    ...screen(1000, 2000, "我站在"),
    ...screen(2000, 3500, "那座桥上"),
    ...screen(3500, 4500, "等车"),
    ...screen(4500, 5750, "回家"),
  ];
  expect(result(frames, [voice(1140, 3200), voice(3640, 4210), voice(4570, 5400)])).toEqual([
    [1140, "我站在那座桥上"],
    [3640, "等车"],
    [4570, "回家"],
  ]);
});

test("稳定双语使用同一时间，不把两行拼成一行，缺失的副行不向后错位", () => {
  const frames = [
    ...screen(0, 1500, "入口在左侧", "Entrance on the left"),
    ...screen(1500, 3000, "请排队", "Please line up"),
    ...screen(3000, 4000, "行李放这里"),
    ...screen(4000, 5500, "扶好栏杆", "Hold the rail"),
  ];
  const rows = segmentLyrics(frames, [], 5500);
  expect(rows.map(r => [r.time, r.text, r.secondary])).toEqual([
    [0, "入口在左侧", "Entrance on the left"],
    [1500, "请排队", "Please line up"],
    [3000, "行李放这里", undefined],
    [4000, "扶好栏杆", "Hold the rail"],
  ]);
});

test("只有一次不同文字体系同屏时保留原有折行规则", () => {
  const rows = segmentLyrics(screen(0, 2000, "请到", "Platform 2"), [], 2000);
  expect(rows).toEqual([{ time: 0, text: "请到Platform 2", review: true }]);
});

test.each([
  ["Wait,", "come in", "Wait, come in"],
  ["Go!!!", "Next stop", "Go!!! Next stop"],
  ["We're done.", "Take care", "We're done. Take care"],
  ["well-", "known", "well-known"],
  ["3.", "14", "3.14"],
  ["In the U.", "S.A.", "In the U.S.A."],
  ["e.", "g.", "e.g."],
  ["下一站，", "终点", "下一站，终点"],
])("同屏折行合并时保留词间空格与标点 %s / %s", (a, b, expected) => {
  expect(result(screen(0, 2000, a, b))).toEqual([[0, expected]]);
});

test.each([true, false])("相同主行再次起唱且副行换词时分别保留两组字幕，压缩帧 %s", compressed => {
  const pairs = [
    ["Ready", "准备出发"],
    ["READY!", "请系好安全带"],
    ["Turn left", "向左转"],
    ["Keep going", "继续行驶"],
  ];
  const frames = pairs.flatMap((lines, i) =>
    compressed ? [{ time: i * 1000, lines, samples: 4 }] : screen(i * 1000, (i + 1) * 1000, ...lines),
  );
  const cues = pairs.map((_, i) => voice(i * 1000 + 25, i * 1000 + 800));
  const rows = segmentLyrics(frames, cues, 4000);
  expect(rows.map(({ time, text, secondary }) => [time, text, secondary])).toEqual(
    pairs.map((pair, i) => [cues[i].time, ...pair]),
  );
});

test("副行一帧误读或仅标点变化，即使出现重音也不拆句", () => {
  const frames = [
    ...screen(0, 1000, "Ready", "准备出发"),
    ...screen(1000, 1250, "Ready", "无关杂字"),
    ...screen(1250, 2000, "Ready", "准备出发！"),
    ...screen(2000, 3000, "Turn left", "向左转"),
    ...screen(3000, 4000, "Keep going", "继续行驶"),
  ];
  const rows = segmentLyrics(frames, [voice(25, 750), voice(1050, 1500), voice(2100, 2700)], 4000);
  expect(rows.map(row => row.secondary)).toEqual(["准备出发", "向左转", "继续行驶"]);
});

test("主行逐渐显现时，副行仅补上标点不额外拆出半句", () => {
  const frames = [
    { time: 0, lines: ["Ready", "准备出发"], samples: 4 },
    { time: 1000, lines: ["Ready n", "准备出发！"], samples: 1 },
    { time: 1250, lines: ["Ready now", "准备出发！"], samples: 3 },
    { time: 2000, lines: ["Turn left", "向左转"], samples: 4 },
    { time: 3000, lines: ["Keep going", "继续行驶"], samples: 4 },
  ];
  expect(segmentLyrics(frames, [], 4000).map(row => row.text)).toEqual(["Ready now", "Turn left", "Keep going"]);
});

test("同一行的标点投票持平时保留原读数并提醒校对", () => {
  const frames = [...screen(0, 1000, "Wait. please"), ...screen(1000, 2000, "Wait, please")];
  expect(segmentLyrics(frames, [voice(25, 1900)], 2000)).toMatchObject([{ text: "Wait. please", review: true }]);
});

test("一句内部的弱重音不能把跨屏短语切断", () => {
  const f = [...screen(500, 2000, "门口的"), ...screen(2000, 3600, "长椅")];
  expect(result(f, [voice(620, 1940), voice(2010, 3100, 0.5)])).toEqual([[620, "门口的长椅"]]);
});
test("两行预告向上滚动，下一行在开口时才出现，同一个短语只记一次", () => {
  const frames = [
    ...screen(1000, 3250, "今天风很大", "窗户要关好"),
    ...screen(3250, 5250, "窗户要关好", "记得带伞"),
    ...screen(5250, 7500, "记得带伞"),
  ];
  expect(result(frames, [voice(1120, 2900), voice(3410, 4900), voice(5360, 7040)])).toEqual([
    [1120, "今天风很大"],
    [3410, "窗户要关好"],
    [5360, "记得带伞"],
  ]);
});
test("同时换屏的两行按实际起音区分，连续发声的视觉折行合为一句", () => {
  const f = screen(1000, 5500, "请在这里", "稍等片刻");
  expect(result(f, [voice(1070, 5040)])).toEqual([[1070, "请在这里稍等片刻"]]);
  expect(result(f, [voice(1120, 2700), voice(3220, 5030)])).toEqual([
    [1120, "请在这里"],
    [3220, "稍等片刻"],
  ]);
});
test("同一句反复出现，保留有间隔的重复，容忍漏帧并按多帧投票纠错", () => {
  const f = [
    ...screen(0, 750, "现在开门"),
    ...screen(750, 1000, "现存开门"),
    ...screen(1000, 1250),
    ...screen(1250, 2250, "现在开门"),
    ...screen(2250, 3250),
    ...screen(3250, 5000, "现在开门"),
  ];
  expect(result(f)).toEqual([
    [0, "现在开门"],
    [3250, "现在开门"],
  ]);
});
test("逐字出现只保留完整文本，单帧误读、时间标签和空白不成为独立行", () => {
  const f = [
    ...screen(0, 250, "杂点"),
    ...screen(250, 750, "请"),
    ...screen(750, 1250, "请稍"),
    ...screen(1250, 1750, "请稍等"),
    ...screen(1750, 3250, "请稍等片刻"),
    ...screen(3250, 4750, "[00:01.00]", "♪♪"),
  ];
  expect(result(f)).toEqual([[250, "请稍等片刻"]]);
});
test("长时间固定的水印不参与分句，开头和结尾同词不跨段合并", () => {
  const f = [
    ...screen(0, 2500, "频道水印", "向左转"),
    ...screen(2500, 10000, "频道水印"),
    ...screen(10000, 13000, "频道水印", "向左转"),
  ];
  expect(result(f)).toEqual([
    [0, "向左转"],
    [10000, "向左转"],
  ]);
});

test("一帧空白后出现同一短句，有新起声则保留复唱，否则只算漏帧", () => {
  const frames = [...screen(0, 1500, "等一下"), ...screen(1500, 1750), ...screen(1750, 3500, "等一下")];
  expect(result(frames, [voice(100, 1220), voice(1860, 3200)])).toEqual([
    [100, "等一下"],
    [1860, "等一下"],
  ]);
  expect(result(frames, [voice(100, 3200)])).toEqual([[100, "等一下"]]);
});
test("语音和歌词相距太远时保留画面时间，要求复核；无文字不生成歌词", () => {
  const f = screen(4000, 5500, "请注意安全");
  expect(segmentLyrics(f, [voice(300, 1270)], 6000)).toMatchObject([{ time: 4000, review: true }]);
  expect(segmentLyrics([], [], 3000)).toEqual([]);
});

test("相邻两句只有一个字不同，或后一句沿用了前一句的开头，独立起声时仍然分开", () => {
  const frames = [
    ...screen(0, 1750, "在门口等我"),
    ...screen(1750, 3500, "在门口等你"),
    ...screen(3500, 5500, "在门口等你回来"),
  ];
  expect(result(frames, [voice(110, 1280), voice(1880, 3090), voice(3710, 5350)])).toEqual([
    [110, "在门口等我"],
    [1880, "在门口等你"],
    [3710, "在门口等你回来"],
  ]);
});

test("不把持续很久的背景音当作多句相连的人声", () => {
  const frames = [...screen(0, 4000, "过马路"), ...screen(4000, 8500, "等绿灯"), ...screen(8500, 11500, "再出发")];
  expect(result(frames, [voice(70, 11200)])).toEqual([
    [70, "过马路"],
    [4000, "等绿灯"],
    [8500, "再出发"],
  ]);
});

test("淡入时两帧各自有多个错字，只有文字和起声同时支持才回溯", () => {
  const f = [
    ...screen(500, 750, "下王李要开会了"),
    ...screen(750, 1000, "下周日王开会了"),
    ...screen(1000, 1500),
    ...screen(1500, 3750, "下周三要开会了"),
  ];
  const cues = [voice(550, 1060), voice(1460, 2900, 0.46)];
  expect(result(f, cues)).toEqual([[550, "下周三要开会了"]]);
  expect(result(f)).toEqual([[1500, "下周三要开会了"]]);
  expect(result(f.slice(1), cues)).toEqual([[1460, "下周三要开会了"]]);
  expect(result(f, [...cues.slice(0, 1), voice(1530, 3100)])).toEqual([[1530, "下周三要开会了"]]);
});
