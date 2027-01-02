import { beforeEach, describe, expect, test, vi } from "vitest";

import { nameSimilarity, pickNeteaseCoverCandidate } from "@/common/utils/local-audio";
import {
  fileUrlToPath,
  localLyricsCacheKey,
  resolveLocalLyrics,
  songLyricsCacheKey,
} from "@/components/lyrics/local-lyrics";

const electronMock = {
  getStore: vi.fn(),
  setStore: vi.fn(),
  getLyricsCacheEntry: vi.fn(),
  setLyricsCacheEntry: vi.fn(),
  readLocalLyric: vi.fn(),
  searchNeteaseSongs: vi.fn(),
  getNeteaseSongDetail: vi.fn(),
};

vi.mock("@/components/lyrics/get-lyrics", async importOriginal => {
  const actual = await importOriginal<typeof import("@/components/lyrics/get-lyrics")>();
  return { ...actual, getLyricsAuto: vi.fn().mockResolvedValue(null) };
});

beforeEach(() => {
  (globalThis as any).window.electron = electronMock;
  electronMock.getStore.mockReset().mockResolvedValue({});
  electronMock.setStore.mockReset().mockResolvedValue(undefined);
  electronMock.getLyricsCacheEntry.mockReset().mockResolvedValue(undefined);
  electronMock.setLyricsCacheEntry.mockReset().mockResolvedValue(undefined);
  electronMock.readLocalLyric.mockReset().mockResolvedValue(null);
  electronMock.searchNeteaseSongs.mockReset().mockResolvedValue({ result: { songs: [] } });
  electronMock.getNeteaseSongDetail.mockReset().mockResolvedValue({});
});

const LRC = "[00:01.000]第一行\n[00:02.000]第二行";

describe("歌词缓存 key", () => {
  test("本地条目用 local-<id>", () => {
    expect(songLyricsCacheKey({ source: "local", id: "abc" })).toBe("local-abc");
    expect(localLyricsCacheKey("abc")).toBe("local-abc");
  });

  test("在线条目用 bvid-cid，缺 cid 时为空", () => {
    expect(songLyricsCacheKey({ source: "online", bvid: "BV1", cid: "11" })).toBe("BV1-11");
    expect(songLyricsCacheKey({ source: "online", bvid: "BV1" })).toBe("");
    expect(songLyricsCacheKey(null)).toBe("");
  });

  test("fileUrlToPath 还原本地路径", () => {
    expect(fileUrlToPath("file://D:/music/a b.mp3")).toBe("D:/music/a b.mp3");
    expect(fileUrlToPath("https://example.com/a.mp3")).toBeUndefined();
    expect(fileUrlToPath(undefined)).toBeUndefined();
  });
});

describe("resolveLocalLyrics", () => {
  const query = {
    id: "abc",
    audioPath: "D:/music/song.mp3",
    title: "测试歌曲",
    artist: "测试歌手",
    duration: 240,
  };

  test("缓存命中直接返回，不再读同目录 lrc", async () => {
    electronMock.getLyricsCacheEntry.mockResolvedValue({ lyrics: LRC, tLyrics: "" });

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics).toHaveLength(2);
    expect(electronMock.readLocalLyric).not.toHaveBeenCalled();
  });

  test("逐字升级网络失败时不写 wordsChecked，下次加载仍可重试", async () => {
    electronMock.getLyricsCacheEntry.mockResolvedValue({ lyrics: LRC, tLyrics: "" });
    electronMock.searchNeteaseSongs.mockRejectedValue(new Error("network down"));

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics.map(line => line.text)).toEqual(["第一行", "第二行"]);
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("同目录 lrc 命中后回写缓存", async () => {
    electronMock.readLocalLyric.mockResolvedValue(LRC);

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics.map(line => line.text)).toEqual(["第一行", "第二行"]);
    expect(electronMock.setLyricsCacheEntry).toHaveBeenCalledWith(
      "local-abc",
      expect.objectContaining({ lyrics: LRC }),
    );
  });

  test("缓存与同目录 lrc 都未命中时走互联网搜索并回写缓存", async () => {
    const { getLyricsAuto } = await import("@/components/lyrics/get-lyrics");
    vi.mocked(getLyricsAuto).mockResolvedValue({ lyrics: [{ time: 1000, text: "网络歌词" }], tLyrics: [] });

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics.map(line => line.text)).toEqual(["网络歌词"]);
    expect(vi.mocked(getLyricsAuto)).toHaveBeenCalledWith(
      expect.objectContaining({ keyword: "测试歌曲", artist: "测试歌手", duration: 240 }),
    );
    expect(electronMock.setLyricsCacheEntry).toHaveBeenCalled();
  });

  test("标题为空直接返回 null", async () => {
    expect(await resolveLocalLyrics({ ...query, title: " " })).toBeNull();
    expect(await resolveLocalLyrics({ ...query, id: "" })).toBeNull();
  });

  test.each(["file", "network"] as const)("手动采用的歌词不被迟到的 %s 结果覆盖", async source => {
    const { getLyricsAuto } = await import("@/components/lyrics/get-lyrics");
    const ready = Promise.withResolvers<void>();
    const delayed = Promise.withResolvers<void>();
    const manual: MusicLyrics = {
      lyrics: "[00:01.00]manual",
      tLyrics: "[00:01.00]translation",
      externalSource: "user",
      offset: 120,
      fontSize: 22,
    };
    if (source === "file") {
      electronMock.readLocalLyric.mockImplementationOnce(async () => {
        ready.resolve();
        await delayed.promise;
        return LRC;
      });
    } else {
      vi.mocked(getLyricsAuto).mockImplementationOnce(async () => {
        ready.resolve();
        await delayed.promise;
        return { lyrics: [{ time: 1000, text: "automatic" }], tLyrics: [] };
      });
    }
    const result = resolveLocalLyrics(query);
    await ready.promise;
    electronMock.getLyricsCacheEntry.mockResolvedValue(manual);
    delayed.resolve();
    expect(await result).toEqual({
      lyrics: [{ time: 1000, text: "manual" }],
      tLyrics: [{ time: 1000, text: "translation" }],
    });
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("不同曲目并发写入不会丢掉另一首或已保存的偏移", async () => {
    const saved: Record<string, MusicLyrics> = { "local-abc": { offset: 200 } };
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => structuredClone(saved[key]));
    electronMock.setLyricsCacheEntry.mockImplementation(async (key: string, value: MusicLyrics) => {
      await Promise.resolve();
      saved[key] = value;
    });
    electronMock.readLocalLyric.mockResolvedValue(LRC);
    await Promise.all([resolveLocalLyrics(query), resolveLocalLyrics({ ...query, id: "def" })]);
    expect(saved["local-abc"]).toMatchObject({ lyrics: LRC, offset: 200 });
    expect(saved["local-def"]).toMatchObject({ lyrics: LRC });
  });

  test("旧版无时间标签的手动缓存不阻止显示有效的同名文件，也不修改用户原文", async () => {
    electronMock.getLyricsCacheEntry.mockResolvedValue({ lyrics: "untimed", externalSource: "user" });
    electronMock.readLocalLyric.mockResolvedValue(LRC);
    const result = await resolveLocalLyrics(query);
    expect(result?.lyrics).toHaveLength(2);
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test.each(["#/mini-player", "#/desktop-lyrics"])("无跨窗口锁时 %s 仍可显示歌词，但不回写缓存", async hash => {
    vi.stubGlobal("window", { electron: electronMock, location: { hash } });
    vi.stubGlobal("navigator", {});
    try {
      electronMock.readLocalLyric.mockResolvedValue(LRC);
      expect((await resolveLocalLyrics(query))?.lyrics).toHaveLength(2);
      expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("网易云封面候选挑选", () => {
  const song = (partial: { id: number; name: string; duration?: number }) => ({ ...partial });

  test("核心歌名完全一致且时长 ±3s 内的候选胜出", () => {
    const picked = pickNeteaseCoverCandidate(
      [song({ id: 1, name: "海阔天空 (Live)", duration: 260000 }), song({ id: 2, name: "海阔天空", duration: 322000 })],
      { title: "海阔天空", duration: 320 },
    );
    expect(picked?.id).toBe(2);
  });

  test("歌名相似度不足的候选被过滤", () => {
    const picked = pickNeteaseCoverCandidate([song({ id: 1, name: "完全不同的歌", duration: 240000 })], {
      title: "海阔天空",
      duration: 240,
    });
    expect(picked).toBeNull();
  });

  test("没有时长信息时退回相似度最高的候选", () => {
    const picked = pickNeteaseCoverCandidate([song({ id: 1, name: "海阔天空" })], { title: "海阔天空" });
    expect(picked?.id).toBe(1);
  });
});

describe("nameSimilarity", () => {
  test("空格/括号差异被归一化：纯空格差异判为 1，附版本标签则降低", () => {
    expect(nameSimilarity("海阔天空", "海阔天空")).toBe(1);
    expect(nameSimilarity("海 阔 天 空", "海阔天空")).toBe(1);
    expect(nameSimilarity("海阔天空", "海阔天空 (Live)")).toBeLessThan(1);
    expect(nameSimilarity("海阔天空", "海阔天空 (Live)")).toBeGreaterThan(0.5);
  });

  test("完全不同为 0", () => {
    expect(nameSimilarity("abc", "xyz")).toBe(0);
    expect(nameSimilarity("", "abc")).toBe(0);
  });
});
