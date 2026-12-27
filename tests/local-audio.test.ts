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
    electronMock.getStore.mockResolvedValue({ "local-abc": { lyrics: LRC, tLyrics: "" } });

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics).toHaveLength(2);
    expect(electronMock.readLocalLyric).not.toHaveBeenCalled();
  });

  test("同目录 lrc 命中后回写缓存", async () => {
    electronMock.readLocalLyric.mockResolvedValue(LRC);

    const result = await resolveLocalLyrics(query);

    expect(result?.lyrics.map(line => line.text)).toEqual(["第一行", "第二行"]);
    expect(electronMock.setStore).toHaveBeenCalledWith(
      "lyrics-cache",
      expect.objectContaining({ "local-abc": expect.objectContaining({ lyrics: LRC }) }),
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
    expect(electronMock.setStore).toHaveBeenCalled();
  });

  test("标题为空直接返回 null", async () => {
    expect(await resolveLocalLyrics({ ...query, title: " " })).toBeNull();
    expect(await resolveLocalLyrics({ ...query, id: "" })).toBeNull();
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
