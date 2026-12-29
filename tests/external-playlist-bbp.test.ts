import { beforeEach, describe, expect, test, vi } from "vitest";

import type { MatchResultItem } from "@/service/external-playlist-match";

const mocks = vi.hoisted(() => ({
  addTracks: vi.fn(),
  createPlaylist: vi.fn(),
  getCachedTracks: vi.fn(),
  getWebInterfaceView: vi.fn(),
  syncPlaylist: vi.fn(),
}));

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: mocks.getWebInterfaceView,
}));

vi.mock("@/store/bbp-playlist", () => ({
  useBBPPlaylistStore: {
    getState: () => ({
      addTracks: mocks.addTracks,
      createPlaylist: mocks.createPlaylist,
      getCachedTracks: mocks.getCachedTracks,
      syncPlaylist: mocks.syncPlaylist,
    }),
  },
}));

import { addExternalBbpTracks, createExternalBbpPlaylist } from "@/service/external-playlist-bbp";

const makeMatch = (bvid: string, title = `歌-${bvid}`): MatchResultItem => ({
  song: { title, artist: "原歌手", duration: 200 },
  score: 1,
  matched: true,
  source: "bili-search",
  searchFailed: false,
  bvid,
  aid: 1,
  biliTitle: `B站-${title}`,
  biliAuthor: "B站UP",
});

beforeEach(() => {
  mocks.addTracks.mockReset();
  mocks.createPlaylist.mockReset();
  mocks.getCachedTracks.mockReset();
  mocks.getWebInterfaceView.mockReset();
  mocks.syncPlaylist.mockReset();
  mocks.syncPlaylist.mockResolvedValue(undefined);
  mocks.getCachedTracks.mockReturnValue([]);
  mocks.addTracks.mockResolvedValue(undefined);
});

describe("外部歌单写入 BBPlayer 歌单", () => {
  test("跳过歌单已存在的 bvid，补齐 cid 后按批写入新曲目", async () => {
    mocks.getCachedTracks.mockReturnValue([{ unique_key: "bilibili::BV1::1", bilibili_bvid: "BV1", sort_key: "a0" }]);
    mocks.getWebInterfaceView.mockImplementation(async ({ bvid }: { bvid: string }) => ({
      code: 0,
      data: {
        cid: Number(bvid.replace("BV", "")) * 100,
        title: `视频-${bvid}`,
        owner: { name: `UP-${bvid}` },
        pic: `https://cover/${bvid}.jpg`,
        duration: 210,
      },
    }));
    const success: string[] = [];
    const failed: string[] = [];

    const result = await addExternalBbpTracks("pl-1", [makeMatch("BV1"), makeMatch("BV2")], undefined, {
      onSuccess: item => success.push(item.bvid),
      onFailed: item => failed.push(item.bvid),
    });

    expect(result).toEqual({ successCount: 1, failedCount: 0, skippedCount: 1 });
    expect(success.sort()).toEqual(["BV1", "BV2"]);
    expect(failed).toEqual([]);
    expect(mocks.getWebInterfaceView).toHaveBeenCalledTimes(1);
    expect(mocks.getWebInterfaceView).toHaveBeenCalledWith({ bvid: "BV2" }, { skipGeetest: true });
    expect(mocks.addTracks).toHaveBeenCalledTimes(1);
    expect(mocks.addTracks).toHaveBeenCalledWith("pl-1", [
      {
        unique_key: "bilibili::BV2::200",
        title: "视频-BV2",
        artist_name: "UP-BV2",
        cover_url: "https://cover/BV2.jpg",
        duration: 210,
        bilibili_bvid: "BV2",
        bilibili_cid: "200",
      },
    ]);
  });

  test("读取稿件详情失败时计为失败并回调，不提交该曲目", async () => {
    mocks.getWebInterfaceView.mockResolvedValue({ code: -404, data: {} });
    const failed: string[] = [];

    const result = await addExternalBbpTracks("pl-2", [makeMatch("BV10")], undefined, {
      onFailed: item => failed.push(item.bvid),
    });

    expect(result).toEqual({ successCount: 0, failedCount: 1, skippedCount: 0 });
    expect(failed).toEqual(["BV10"]);
    expect(mocks.addTracks).not.toHaveBeenCalled();
  });

  test("歌单写入被拒绝（403）时停止后续提交并返回 blocked", async () => {
    mocks.getWebInterfaceView.mockImplementation(async ({ bvid }: { bvid: string }) => ({
      code: 0,
      data: { cid: Number(bvid.replace("BV", "")) * 100, title: bvid, owner: { name: "UP" } },
    }));
    mocks.addTracks.mockRejectedValue({ response: { status: 403 } });
    const items = [makeMatch("BV20"), makeMatch("BV21")];
    const failed: string[] = [];

    const result = await addExternalBbpTracks("pl-3", items, undefined, {
      onFailed: item => failed.push(item.bvid),
    });

    expect(result.blocked).toBe(true);
    expect(result.failedCount).toBe(2);
    expect(failed).toHaveLength(2);
    expect(mocks.addTracks).toHaveBeenCalledTimes(1);
  });

  test("创建外部歌单时传递标题、简介与封面", async () => {
    mocks.createPlaylist.mockResolvedValue("bbp-123");

    const result = await createExternalBbpPlaylist({
      playlistTitle: "测试歌单",
      sourceLabel: "网易云",
      matchedCount: 12,
      coverUrl: "https://cover/list.jpg",
    });

    expect(result).toEqual({
      bbpId: "bbp-123",
      title: "测试歌单",
      description: "由网易云歌单导入，匹配 12 首",
      cover: "https://cover/list.jpg",
    });
    expect(mocks.createPlaylist).toHaveBeenCalledWith("测试歌单", undefined, {
      description: "由网易云歌单导入，匹配 12 首",
      cover_url: "https://cover/list.jpg",
    });
  });

  test("shouldStop 命中时中途停止，不把未尝试曲目回调为失败", async () => {
    const items = Array.from({ length: 30 }, (_, index) => makeMatch(`BV${index + 100}`));
    mocks.getCachedTracks.mockReturnValue(
      items
        .slice(0, 25)
        .map(item => ({ unique_key: `bilibili::${item.bvid}::1`, bilibili_bvid: item.bvid, sort_key: "a0" })),
    );
    const success: string[] = [];
    const failed: string[] = [];
    let stop = false;

    const result = await addExternalBbpTracks("pl-stop", items, undefined, {
      shouldStop: () => stop,
      onSuccess: item => {
        success.push(item.bvid);
        if (success.length >= 25) stop = true;
      },
      onFailed: item => failed.push(item.bvid),
    });

    expect(result).toEqual({ successCount: 0, failedCount: 0, skippedCount: 25, stopped: true });
    expect(success).toHaveLength(25);
    expect(failed).toEqual([]);
    expect(mocks.getWebInterfaceView).not.toHaveBeenCalled();
    expect(mocks.addTracks).not.toHaveBeenCalled();
  });
});
