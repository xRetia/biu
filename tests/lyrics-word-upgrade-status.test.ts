import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  getLyricsAuto,
  parseLrcToLines,
  setKugouKrcEnabled,
  upgradeCachedLyricsToWordsWithStatus,
} from "@/components/lyrics/get-lyrics";
import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo } from "@/service/web-player";

vi.mock("@/service/web-player", () => ({
  getWebPlayerInfo: vi.fn(),
}));

vi.mock("@/service/ai-lyrics", () => ({
  getLyric: vi.fn(),
}));

const electronMock = {
  getAmllTtml: vi.fn(),
  getKugouLyrics: vi.fn(),
  getLyricsCacheEntry: vi.fn(),
  getNeteaseLyrics: vi.fn(),
  getQQMusicLyrics: vi.fn(),
  searchKugouSongs: vi.fn(),
  searchNeteaseSongs: vi.fn(),
  searchQQMusicSongs: vi.fn(),
  setLyricsCacheEntry: vi.fn(),
  translateLyrics: vi.fn(),
};

const BASE_LINES = parseLrcToLines("[00:01.00]第一句歌词\n[00:05.00]第二句歌词");

function mockBiliSubtitle() {
  vi.mocked(getWebPlayerInfo).mockResolvedValue({
    data: { subtitle: { subtitles: [{ subtitle_url: "//subtitle.test/a.json" }] } },
  } as any);
  vi.mocked(getLyric).mockResolvedValue({
    body: [
      { content: "第一句歌词", from: 1, to: 4 },
      { content: "第二句歌词", from: 5, to: 8 },
    ],
  } as any);
}

function cachedEntry() {
  return electronMock.setLyricsCacheEntry.mock.calls[0]?.[1] as Record<string, unknown> | undefined;
}

beforeEach(() => {
  setKugouKrcEnabled(false);
  (globalThis as any).window.electron = electronMock;
  electronMock.getAmllTtml.mockResolvedValue(null);
  electronMock.getKugouLyrics.mockResolvedValue({});
  electronMock.getLyricsCacheEntry.mockResolvedValue(undefined);
  electronMock.getNeteaseLyrics.mockResolvedValue({});
  electronMock.getQQMusicLyrics.mockResolvedValue({});
  electronMock.searchKugouSongs.mockResolvedValue({ data: { lists: [] } });
  electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
  electronMock.searchQQMusicSongs.mockResolvedValue({ data: { song: { list: [] } } });
  electronMock.setLyricsCacheEntry.mockResolvedValue(undefined);
  electronMock.translateLyrics.mockResolvedValue([]);
  mockBiliSubtitle();
});

afterEach(() => {
  vi.useRealTimers();
  setKugouKrcEnabled(false);
});

describe("逐字升级结果是否可判定", () => {
  test("搜索成功且没有逐字版本时判定为已检查", async () => {
    const outcome = await upgradeCachedLyricsToWordsWithStatus(BASE_LINES, [], { title: "测试歌" });

    expect(outcome.result).toBeNull();
    expect(outcome.conclusive).toBe(true);
  });

  test("拿到逐字歌词时返回结果并判定为已检查", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]第一句歌词\n[00:05.00]第二句歌词" },
      yrc: {
        lyric: [
          "[1000,1000](1000,300,0)第(1300,300,0)一(1600,300,0)句(1900,300,0)歌(2200,300,0)词",
          "[5000,1000](5000,300,0)第(5300,300,0)二(5600,300,0)句(5900,300,0)歌(6200,300,0)词",
        ].join("\n"),
      },
    });

    const outcome = await upgradeCachedLyricsToWordsWithStatus(BASE_LINES, [], { title: "测试歌" });

    expect(outcome.conclusive).toBe(true);
    expect(outcome.result?.lyrics[0]).toMatchObject({ time: 1000, text: "第一句歌词" });
    expect(outcome.result?.lyrics[0].words?.length).toBeGreaterThan(0);
  });

  test("搜索网络异常时不能判定为已检查", async () => {
    electronMock.searchNeteaseSongs.mockRejectedValue(new Error("network down"));

    const outcome = await upgradeCachedLyricsToWordsWithStatus(BASE_LINES, [], { title: "测试歌" });

    expect(outcome.result).toBeNull();
    expect(outcome.conclusive).toBe(false);
  });

  test("搜索超时时不能判定为已检查", async () => {
    vi.useFakeTimers();
    electronMock.searchNeteaseSongs.mockReturnValue(new Promise(() => {}));

    const pending = upgradeCachedLyricsToWordsWithStatus(BASE_LINES, [], { title: "测试歌" });
    await vi.advanceTimersByTimeAsync(3100);
    const outcome = await pending;

    expect(outcome.result).toBeNull();
    expect(outcome.conclusive).toBe(false);
  });

  test("酷狗 KRC 请求超时也不能判定为已检查", async () => {
    setKugouKrcEnabled(true);
    vi.useFakeTimers();
    electronMock.getKugouLyrics.mockReturnValue(new Promise(() => {}));

    const pending = upgradeCachedLyricsToWordsWithStatus(BASE_LINES, [], { title: "测试歌" });
    await vi.advanceTimersByTimeAsync(5000);
    const outcome = await pending;

    expect(outcome.result).toBeNull();
    expect(outcome.conclusive).toBe(false);
  });
});

describe("平台歌词缓存写入 wordsChecked", () => {
  test("AMLL 请求失败无法判定时，finalizeLyrics 不写 wordsChecked", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({ data: { subtitle: { subtitles: [] } } } as any);
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]平台第一句\n[00:05.00]平台第二句" },
    });
    electronMock.getAmllTtml.mockRejectedValue(new Error("network down"));

    const result = await getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics).toEqual([
      { time: 1000, text: "平台第一句" },
      { time: 5000, text: "平台第二句" },
    ]);
    const entry = cachedEntry();
    expect(entry?.externalSource).toBe("netease");
    expect(entry?.wordsChecked).toBeUndefined();
  });
});

describe("B 站字幕缓存写入 wordsChecked", () => {
  test("网络失败时首次升级无法判定，缓存不写 wordsChecked 以便下次重试", async () => {
    electronMock.searchNeteaseSongs.mockRejectedValue(new Error("network down"));

    const result = await getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics).toEqual(BASE_LINES);
    const entry = cachedEntry();
    expect(entry?.lyrics).toContain("第一句歌词");
    expect(entry?.wordsChecked).toBeUndefined();
    expect(entry?.wordsCheckedWith).toBeUndefined();
  });

  test("临时失败时清掉旧缓存里的 wordsChecked，允许下次重试", async () => {
    electronMock.getLyricsCacheEntry.mockResolvedValue({
      lyrics: "[00:01.00]旧歌词",
      externalSource: "bilibili",
      wordsChecked: true,
      wordsCheckedWith: "netease+amll",
    });
    electronMock.searchNeteaseSongs.mockRejectedValue(new Error("network down"));

    await getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    const entry = cachedEntry();
    expect(entry?.wordsChecked).toBe(false);
    expect(entry?.wordsCheckedWith).toBeUndefined();
  });

  test("搜索超时时缓存不写 wordsChecked", async () => {
    vi.useFakeTimers();
    electronMock.searchNeteaseSongs.mockReturnValue(new Promise(() => {}));

    const pending = getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });
    await vi.advanceTimersByTimeAsync(3100);
    const result = await pending;

    expect(result?.lyrics).toEqual(BASE_LINES);
    const entry = cachedEntry();
    expect(entry?.wordsChecked).toBeUndefined();
  });

  test("搜索成功且无逐字版本时写入 wordsChecked", async () => {
    const result = await getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics).toEqual(BASE_LINES);
    const entry = cachedEntry();
    expect(entry?.wordsChecked).toBe(true);
    expect(entry?.wordsCheckedWith).toBe("netease+amll");
  });

  test("升级拿到逐字歌词时不写 wordsChecked，避免被当成行级结果跳过", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ artists: [{ name: "歌手" }], duration: 300_000, id: 1, name: "测试歌" }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]第一句歌词\n[00:05.00]第二句歌词" },
      yrc: {
        lyric: [
          "[1000,1000](1000,300,0)第(1300,300,0)一(1600,300,0)句(1900,300,0)歌(2200,300,0)词",
          "[5000,1000](5000,300,0)第(5300,300,0)二(5600,300,0)句(5900,300,0)歌(6200,300,0)词",
        ].join("\n"),
      },
    });

    const result = await getLyricsAuto({
      artist: "歌手",
      bvid: "BV1",
      cid: "1",
      duration: 300,
      keyword: "测试歌",
      params: { cid: 1 },
    });

    expect(result?.lyrics[0].words?.length).toBeGreaterThan(0);
    const entry = cachedEntry();
    expect(entry?.wordsChecked).toBeUndefined();
    expect(entry?.wordsCheckedWith).toBeUndefined();
  });
});
