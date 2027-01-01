import { deflateSync } from "node:zlib";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { decodeKrcText, parseKrc, parseYrc, wordSungFraction } from "@/common/utils/lyric-words";
import { parseTtml } from "@/common/utils/ttml";
import {
  getLyricsAuto,
  parseLrcToLines,
  serializeLrcToText,
  setKugouKrcEnabled,
  upgradeCachedLyricsToWords,
} from "@/components/lyrics/get-lyrics";

const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];

/** 把 KRC 明文按酷狗的方式打包：zlib 压缩 → 加 "krc1" 头 → XOR → base64 */
function encodeKrc(text: string) {
  const compressed = deflateSync(Buffer.from(text, "utf8"));
  const raw = Buffer.concat([Buffer.from("krc1"), compressed]);
  for (let i = 4; i < raw.length; i += 1) raw[i] ^= KRC_KEY[(i - 4) % KRC_KEY.length];
  return raw.toString("base64");
}

describe("KRC 解码与解析（酷狗，需设置开启）", () => {
  test("base64 → krc1 头 → XOR → zlib 解压出原文并解析逐字时间", async () => {
    const krcText = ["[ti:测试]", "[0,1000]<0,300,0>你<300,400,0>好", "[1000,1000]<0,500,0>世<500,500,0>界"].join("\n");

    await expect(decodeKrcText(encodeKrc(krcText))).resolves.toBe(krcText);
    await expect(decodeKrcText("not-base64")).resolves.toBeNull();

    const parsed = parseKrc(krcText);
    expect(parsed.lines).toEqual([
      {
        time: 0,
        text: "你好",
        words: [
          { start: 0, end: 300, text: "你" },
          { start: 300, end: 700, text: "好" },
        ],
      },
      {
        time: 1000,
        text: "世界",
        words: [
          { start: 1000, end: 1500, text: "世" },
          { start: 1500, end: 2000, text: "界" },
        ],
      },
    ]);
  });

  test("歌词文本里的 < 不会被当成词标记截断", () => {
    const parsed = parseKrc("[0,1000]<0,500,0>I <3 <500,500,0>you");

    expect(parsed.lines[0]).toMatchObject({ text: "I <3 you" });
    expect(parsed.lines[0].words).toHaveLength(2);
  });
});

describe("TTML 解析（AMLL）", () => {
  test("解析词时间、译文，跳过音译与背景和声", () => {
    const ttml = [
      '<tt><body><div begin="00:01.000" end="00:05.000">',
      '<p begin="1.372" end="2.705">',
      '<span begin="1.372" end="1.749">夢</span><span begin="1.749" end="2.524">ならば</span>',
      '<span ttm:role="x-translation" xml:lang="zh-CN">如果只是一场梦</span>',
      '<span ttm:role="x-roman">yu me</span>',
      "</p>",
      '<p begin="2.705" end="4.000">',
      '<span begin="2.705" end="3.000">ど</span>',
      '<span ttm:role="x-bg"><span begin="2.800" end="2.900">(bg)</span></span>',
      ' <span begin="3.000" end="4.000">れ</span>',
      '<span ttm:role="x-translation">那该多好</span>',
      "</p></div></body></tt>",
    ].join("");

    const parsed = parseTtml(ttml);
    expect(parsed.lines).toEqual([
      {
        time: 1372,
        text: "夢ならば",
        words: [
          { start: 1372, end: 1749, text: "夢" },
          { start: 1749, end: 2524, text: "ならば" },
        ],
      },
      {
        time: 2705,
        text: "ど れ",
        words: [
          { start: 2705, end: 3000, text: "ど " },
          { start: 3000, end: 4000, text: "れ" },
        ],
      },
    ]);
    expect(parsed.tLines).toEqual([
      { time: 1372, text: "如果只是一场梦" },
      { time: 2705, text: "那该多好" },
    ]);
  });
});

describe("YRC 解析", () => {
  test("词起点为绝对毫秒，纯空白词归给前一个词", () => {
    const yrc = [
      '{"t":0,"c":[{"tx":"作词: 某人"}]}',
      "[1000,2000](1000,500,0)Hello(1500,100,0) (1600,400,0)world",
      "[3000,1000](3000,400,0)你(3400,600,0)好",
    ].join("\n");

    expect(parseYrc(yrc)).toEqual([
      {
        time: 1000,
        text: "Hello world",
        words: [
          { start: 1000, end: 1500, text: "Hello " },
          { start: 1600, end: 2000, text: "world" },
        ],
      },
      {
        time: 3000,
        text: "你好",
        words: [
          { start: 3000, end: 3400, text: "你" },
          { start: 3400, end: 4000, text: "好" },
        ],
      },
    ]);
  });

  test("歌词文本里的括号不会被当成词时间标记截断", () => {
    const yrc = "[0,1000](0,300,0)Hello (world) (300,300,0)again";

    expect(parseYrc(yrc)).toEqual([
      {
        time: 0,
        text: "Hello (world) again",
        words: [
          { start: 0, end: 300, text: "Hello (world) " },
          { start: 300, end: 600, text: "again" },
        ],
      },
    ]);
  });
});

describe("wordSungFraction（桌面歌词按字上色）", () => {
  test("单行按词时间推进，行前后被夹在 0 与 1", () => {
    const words = [{ start: 1000, end: 2000, text: "你好" }];
    expect(wordSungFraction(words, 500)).toBe(0);
    expect(wordSungFraction(words, 1500)).toBeCloseTo(0.5);
    expect(wordSungFraction(words, 2500)).toBe(1);
  });

  test("词间空隙保持进度不变，按词字数加权", () => {
    const words = [
      { start: 0, end: 500, text: "A" },
      { start: 1000, end: 1500, text: "BC" },
    ];
    expect(wordSungFraction(words, 750)).toBeCloseTo(1 / 3);
    expect(wordSungFraction(words, 1250)).toBeCloseTo((1 + 0.5 * 2) / 3);
    expect(wordSungFraction(words, 1500)).toBe(1);
  });

  test("与下一词重叠时截断到下一词开始，非法时长用兜底值", () => {
    const overlap = [
      { start: 0, end: 2000, text: "甲" },
      { start: 1500, end: 2500, text: "乙" },
    ];
    // 甲被截断到 1500 处已唱完；乙在 1750 时唱了 1/4 → (1 + 0.25) / 2
    expect(wordSungFraction(overlap, 1750)).toBeCloseTo(0.625);

    const broken = [{ start: 1000, end: 1000, text: "你" }];
    expect(wordSungFraction(broken, 1050)).toBeCloseTo(0.5);
  });
});

describe("增强 LRC 的逐字时间", () => {
  test("解析词起止时间，序列化后能原样解析回来", () => {
    const raw = [
      "[00:01.000]<00:01.000>逐<00:01.500><00:01.500>字<00:02.000>",
      "[00:02.000]<00:02.000>世界<00:03.000>",
    ].join("\n");

    const lines = parseLrcToLines(raw);
    expect(lines).toEqual([
      {
        time: 1000,
        text: "逐字",
        words: [
          { start: 1000, end: 1500, text: "逐" },
          { start: 1500, end: 2000, text: "字" },
        ],
      },
      {
        time: 2000,
        text: "世界",
        words: [{ start: 2000, end: 3000, text: "世界" }],
      },
    ]);

    expect(parseLrcToLines(serializeLrcToText(lines))).toEqual(lines);
  });

  test("最后一个词没有结束标签时结束在下一行开始处", () => {
    const lines = parseLrcToLines("[00:01.000]<00:01.000>甲<00:01.500>乙\n[00:03.000]<00:03.000>丙");

    expect(lines[0].words).toEqual([
      { start: 1000, end: 1500, text: "甲" },
      { start: 1500, end: 3000, text: "乙" },
    ]);
  });

  test("序列化转义 < > &，字面 <00:01> 不会被当成词时间标签", () => {
    const line = {
      time: 1000,
      text: "A&B<00:01>",
      words: [{ start: 1000, end: 1500, text: "A&B<00:01>" }],
    };
    const raw = serializeLrcToText([line]);

    expect(raw).toContain("&lt;");
    expect(raw).toContain("&amp;");
    expect(parseLrcToLines(raw)).toEqual([line]);
  });

  test("普通行里的字面 <00:01> 往返后仍是纯文本行", () => {
    const raw = serializeLrcToText([{ time: 1000, text: "<00:01> 不是标签" }]);

    expect(parseLrcToLines(raw)).toEqual([{ time: 1000, text: "<00:01> 不是标签" }]);
  });
});

describe("网易云 YRC 逐字歌词接入", () => {
  const electronMock = {
    getAmllTtml: vi.fn(),
    getKugouLyrics: vi.fn(),
    getNeteaseLyrics: vi.fn(),
    getQQMusicLyrics: vi.fn(),
    getLyricsCacheEntry: vi.fn(),
    getStore: vi.fn(),
    searchKugouSongs: vi.fn(),
    searchNeteaseSongs: vi.fn(),
    searchQQMusicSongs: vi.fn(),
    setLyricsCacheEntry: vi.fn(),
    setStore: vi.fn(),
    translateLyrics: vi.fn(),
  };

  beforeEach(() => {
    setKugouKrcEnabled(false);
    (globalThis as any).window.electron = electronMock;
    electronMock.getAmllTtml.mockResolvedValue(null);
    electronMock.getKugouLyrics.mockResolvedValue({});
    electronMock.getNeteaseLyrics.mockResolvedValue({});
    electronMock.getQQMusicLyrics.mockResolvedValue({});
    electronMock.getLyricsCacheEntry.mockResolvedValue(undefined);
    electronMock.getStore.mockResolvedValue({});
    electronMock.searchKugouSongs.mockResolvedValue({ data: { lists: [] } });
    electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
    electronMock.searchQQMusicSongs.mockResolvedValue({ data: { song: { list: [] } } });
    electronMock.setLyricsCacheEntry.mockResolvedValue(undefined);
    electronMock.setStore.mockResolvedValue(undefined);
    electronMock.translateLyrics.mockResolvedValue([]);
  });

  test("网易云带 YRC 时采用逐字歌词，并把 tlyric 对齐到逐字行时间", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手甲" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });

    const lrcLines = ["第一句", "第二句", "第三句", "第四句", "第五句", "第六句"];
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: {
        lyric: lrcLines.map((text, index) => `[00:${String(index * 4 + 1).padStart(2, "0")}.00]${text}`).join("\n"),
      },
      tlyric: {
        lyric: lrcLines
          .map((_, index) => `[00:${String(index * 4 + 1).padStart(2, "0")}.00]译文${index + 1}`)
          .join("\n"),
      },
      // YRC 的时间轴比 LRC 整体晚 0.5 秒，翻译要跟着逐字行的时间对齐
      yrc: {
        lyric: lrcLines
          .map((text, index) => {
            const time = 1500 + index * 4000;
            const chars = Array.from(text);
            const step = Math.max(100, Math.floor(1000 / chars.length));
            const body = chars.map((char, charIndex) => `(${time + charIndex * step},${step},0)${char}`).join("");
            return `[${time},1000]${body}`;
          })
          .join("\n"),
      },
    });

    const result = await getLyricsAuto({
      artist: "歌手甲",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics[0]).toMatchObject({ time: 1500, text: "第一句" });
    expect(result?.lyrics[0].words?.length).toBeGreaterThan(0);
    expect(result?.tLyrics).toEqual([
      { time: 1500, text: "译文1" },
      { time: 5500, text: "译文2" },
      { time: 9500, text: "译文3" },
      { time: 13500, text: "译文4" },
      { time: 17500, text: "译文5" },
      { time: 21500, text: "译文6" },
    ]);
  });

  test("网易云没有 YRC 时保持普通行级歌词", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手甲" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]第一句\n[00:05.00]第二句" } });

    const result = await getLyricsAuto({
      artist: "歌手甲",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics).toEqual([
      { time: 1000, text: "第一句" },
      { time: 5000, text: "第二句" },
    ]);
  });

  test("跨窗口取词命中缓存时直接复用，不再重复搜索", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: { request: async (_name: string, task: () => Promise<unknown>) => task() },
    });
    electronMock.getLyricsCacheEntry.mockResolvedValue({
      externalSource: "netease",
      lyrics: "[00:01.00]缓存第一句",
    });

    try {
      const result = await getLyricsAuto({
        bvid: "BV9",
        cid: "9",
        duration: 300,
        keyword: "测试歌",
        params: { cid: 9 },
      });

      expect(result?.lyrics).toEqual([{ time: 1000, text: "缓存第一句" }]);
      expect(electronMock.searchNeteaseSongs).not.toHaveBeenCalled();
    } finally {
      Reflect.deleteProperty(navigator, "locks");
    }
  });

  test("旧的行级歌词缓存能通过网易 YRC 升级为逐字歌词", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手甲" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    const lrc = "[00:01.00]第一句\n[00:05.00]第二句";
    const tlyric = "[00:01.00]译文一\n[00:05.00]译文二";
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: lrc },
      tlyric: { lyric: tlyric },
      yrc: {
        lyric: [
          "[1500,1000](1500,300,0)第(1800,300,0)一(2100,400,0)句",
          "[5500,1000](5500,300,0)第(5800,300,0)二(6100,400,0)句",
        ].join("\n"),
      },
    });

    const upgraded = await upgradeCachedLyricsToWords(parseLrcToLines(lrc), parseLrcToLines(tlyric), {
      artist: "歌手甲",
      duration: 300,
      title: "测试歌",
    });

    expect(upgraded?.lyrics[0]).toMatchObject({ time: 1500, text: "第一句" });
    expect(upgraded?.lyrics[0].words?.length).toBeGreaterThan(0);
    expect(upgraded?.tLyrics).toEqual([
      { time: 1500, text: "译文一" },
      { time: 5500, text: "译文二" },
    ]);
  });

  test("AMLL TTML 可作为行级歌词的逐字升级来源", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手甲" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    const lrc = "[00:01.00]第一句\n[00:05.00]第二句";
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: lrc } });
    electronMock.getAmllTtml.mockResolvedValue(
      [
        "<tt><body><div>",
        '<p begin="00:01.500" end="00:02.500">',
        '<span begin="1.500" end="1.800">第</span><span begin="1.800" end="2.000">一</span><span begin="2.000" end="2.500">句</span>',
        '<span ttm:role="x-translation">TTML 译文一</span></p>',
        '<p begin="00:05.500" end="00:06.500">',
        '<span begin="5.500" end="5.800">第</span><span begin="5.800" end="6.000">二</span><span begin="6.000" end="6.500">句</span>',
        '<span ttm:role="x-translation">TTML 译文二</span></p>',
        "</div></body></tt>",
      ].join(""),
    );

    const upgraded = await upgradeCachedLyricsToWords(parseLrcToLines(lrc), [], {
      artist: "歌手甲",
      duration: 300,
      title: "测试歌",
    });

    expect(electronMock.getAmllTtml).toHaveBeenCalledWith({ id: 1 });
    expect(upgraded?.lyrics[0]).toMatchObject({ time: 1500, text: "第一句" });
    expect(upgraded?.lyrics[0].words?.length).toBeGreaterThan(0);
    expect(upgraded?.tLyrics).toEqual([
      { time: 1500, text: "TTML 译文一" },
      { time: 5500, text: "TTML 译文二" },
    ]);
  });

  test("网易候选没有 YRC/AMLL 时，开启酷狗 KRC 仍能升级", async () => {
    setKugouKrcEnabled(true);
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手甲" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]第一句\n[00:05.00]第二句" } });
    electronMock.getKugouLyrics.mockResolvedValue({
      krc: [
        "[1500,1000]<0,300,0>第<300,300,0>一<600,400,0>句",
        "[5500,1000]<0,300,0>第<300,300,0>二<600,400,0>句",
      ].join("\n"),
    });

    const result = await getLyricsAuto({
      artist: "歌手甲",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });
    setKugouKrcEnabled(false);

    expect(result?.lyrics[0]).toMatchObject({ time: 1500, text: "第一句" });
    expect(result?.lyrics[0].words?.length).toBeGreaterThan(0);
  });

  test("酷狗 KRC 仅在设置开启时用于逐字升级", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
    electronMock.getKugouLyrics.mockResolvedValue({
      krc: [
        "[1500,1000]<0,300,0>第<300,300,0>一<600,400,0>句",
        "[5500,1000]<0,300,0>第<300,300,0>二<600,400,0>句",
      ].join("\n"),
    });
    const base = parseLrcToLines("[00:01.50]第一句\n[00:05.50]第二句");

    const off = await upgradeCachedLyricsToWords(base, [], { artist: "歌手甲", duration: 300, title: "测试歌" });
    expect(off).toBeNull();
    expect(electronMock.getKugouLyrics).not.toHaveBeenCalled();

    setKugouKrcEnabled(true);
    const on = await upgradeCachedLyricsToWords(base, [], { artist: "歌手甲", duration: 300, title: "测试歌" });
    setKugouKrcEnabled(false);

    expect(electronMock.getKugouLyrics).toHaveBeenCalledWith(expect.objectContaining({ allowKrc: true, hash: "" }));
    expect(on?.lyrics[0]).toMatchObject({ time: 1500, text: "第一句" });
    expect(on?.lyrics[0].words?.length).toBeGreaterThan(0);
  });
});
