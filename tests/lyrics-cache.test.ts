import { beforeEach, describe, expect, test, vi } from "vitest";

import { readLyricsCacheByKey, saveSelectedLyrics, updateLyricsCacheByKey } from "@/common/utils/lyrics-cache";

const electronMock = {
  getLyricsCacheEntry: vi.fn(),
  setLyricsCacheEntry: vi.fn(),
};

beforeEach(() => {
  vi.restoreAllMocks();
  electronMock.getLyricsCacheEntry.mockReset().mockResolvedValue(undefined);
  electronMock.setLyricsCacheEntry.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("window", { electron: electronMock, location: { hash: "#/" } });
});

describe("歌词缓存按条目读写", () => {
  test("空 key 直接返回 undefined，不发请求", async () => {
    expect(await readLyricsCacheByKey("")).toBeUndefined();
    expect(electronMock.getLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("读取只传这一个 key，不做整库往返", async () => {
    const cached = { lyrics: "[00:01.00]歌词" };
    electronMock.getLyricsCacheEntry.mockResolvedValue(cached);

    await expect(readLyricsCacheByKey("BV1-1")).resolves.toBe(cached);
    expect(electronMock.getLyricsCacheEntry).toHaveBeenCalledWith("BV1-1");
  });

  test("更新在锁内重读这一条并写回合并结果", async () => {
    const previous = { lyrics: "旧" };
    electronMock.getLyricsCacheEntry.mockResolvedValue(previous);

    const next = await updateLyricsCacheByKey("BV1-1", current => ({ ...current, tLyrics: "译" }));

    expect(next).toMatchObject({ lyrics: "旧", tLyrics: "译" });
    expect(electronMock.setLyricsCacheEntry).toHaveBeenCalledWith("BV1-1", { lyrics: "旧", tLyrics: "译" });
  });

  test("更新返回原对象时不写盘", async () => {
    const previous = { lyrics: "旧" };
    electronMock.getLyricsCacheEntry.mockResolvedValue(previous);

    const result = await updateLyricsCacheByKey("BV1-1", current => current);

    expect(result).toBe(previous);
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("无跨窗口锁时覆盖窗可读但不回写", async () => {
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("window", { electron: electronMock, location: { hash: "#/mini-player" } });
    electronMock.getLyricsCacheEntry.mockResolvedValue({ lyrics: "缓存歌词" });

    await expect(updateLyricsCacheByKey("BV1-1", current => ({ ...current, offset: 200 }))).resolves.toBeDefined();
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("手动选词写回用户来源标记并广播刷新", async () => {
    const postMessage = vi.fn();
    vi.stubGlobal(
      "BroadcastChannel",
      class {
        postMessage = postMessage;
        close() {}
      },
    );
    electronMock.getLyricsCacheEntry.mockResolvedValue(undefined);

    const written = await saveSelectedLyrics("BV1-1", "BV1", "[00:01.00]手动歌词");

    expect(written).toBe(true);
    expect(electronMock.setLyricsCacheEntry).toHaveBeenCalledWith(
      "BV1-1",
      expect.objectContaining({ lyrics: "[00:01.00]手动歌词", externalSource: "user" }),
    );
    expect(postMessage).toHaveBeenCalled();
  });
});
