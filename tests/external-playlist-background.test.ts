import { beforeEach, describe, expect, test, vi } from "vitest";

import type { MatchResultItem } from "@/service/external-playlist-match";

import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";

const mocks = vi.hoisted(() => ({
  addExternalBbpTracks: vi.fn(),
  addExternalFavItems: vi.fn(),
  matchExternalPlaylist: vi.fn(),
  getFavResourceIds: vi.fn(),
}));

vi.mock("@/service/external-playlist-bbp", () => ({
  addExternalBbpTracks: mocks.addExternalBbpTracks,
}));

vi.mock("@/service/external-playlist-fav", () => ({
  addExternalFavItems: mocks.addExternalFavItems,
}));

vi.mock("@/service/external-playlist-match", () => ({
  matchExternalPlaylist: mocks.matchExternalPlaylist,
}));

vi.mock("@/service/fav-resource", () => ({
  getFavResourceIds: mocks.getFavResourceIds,
}));

import {
  repairExternalPlaylistFavFolder,
  startExternalPlaylistBackgroundSearch,
  stopExternalPlaylistBackgroundSearch,
} from "@/service/external-playlist-background";

const makeMatch = (title: string, bvid: string, aid: number): MatchResultItem => ({
  song: { title, artist: "歌手", duration: 200 },
  score: 1,
  matched: true,
  source: "bili-search",
  searchFailed: false,
  bvid,
  aid,
  biliTitle: title,
  biliAuthor: "UP",
});

beforeEach(() => {
  useExternalPlaylistImportStore.setState({ tasks: {}, bindings: {} });
  mocks.addExternalBbpTracks.mockReset();
  mocks.addExternalFavItems.mockReset();
  mocks.matchExternalPlaylist.mockReset();
  mocks.getFavResourceIds.mockReset();
});

describe("外部歌单后台任务协调", () => {
  test("初始写入遇到风控后仍完成全站搜索补全，但新匹配项只标 favFailed 不自动写入", async () => {
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "p",
      title: "歌单",
      itemCount: 2,
      items: [
        { title: "A", artist: "歌手", duration: 200 },
        { title: "B", artist: "歌手", duration: 200 },
      ],
    };
    const aMatch = makeMatch("A", "BVA", 1);
    const bPending: MatchResultItem = {
      ...makeMatch("B", "", 0),
      song: playlist.items[1],
      matched: false,
      bvid: "",
      aid: 0,
      pendingSearch: true,
    };
    useExternalPlaylistImportStore.getState().createTask({
      mediaId: 1,
      playlist,
      matched: [{ ...aMatch, song: playlist.items[0] }],
      unmatched: [bPending],
    });

    mocks.addExternalFavItems
      .mockResolvedValueOnce({ successCount: 0, failedCount: 1, blocked: true })
      .mockResolvedValueOnce({ successCount: 1, failedCount: 0 });
    mocks.matchExternalPlaylist.mockImplementation(async (songs, _onProgress, opts) => {
      const found = { ...aMatch, song: songs[0], bvid: "BVB", aid: 2 };
      opts?.onResult?.(found, 0);
      return { matched: [found], unmatched: [] };
    });

    await startExternalPlaylistBackgroundSearch(1);

    const records = useExternalPlaylistImportStore.getState().tasks["1"].records;
    // 初始 favPending 写入失败后不再自动调用第二次收藏，避免撞风控
    expect(mocks.addExternalFavItems).toHaveBeenCalledTimes(1);
    // 但 B 的全站搜索仍已完成，不被误标为 searchFailed
    expect(mocks.matchExternalPlaylist).toHaveBeenCalledTimes(1);
    expect(records[1].status).toBe("matched");
    expect(records[1].favFailed).toBe(true);
    expect(records[1].match?.searchFailed).toBe(false);
    expect(useExternalPlaylistImportStore.getState().tasks["1"].status).toBe("done");
  });

  test("BBPlayer 目标的后台任务按 bbpId 定位并调用 BBPlayer 批量写入", async () => {
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "p3",
      title: "歌单3",
      itemCount: 1,
      items: [{ title: "A", artist: "歌手", duration: 200 }],
    };
    const match = { ...makeMatch("A", "BVA", 1), song: playlist.items[0] };
    useExternalPlaylistImportStore.getState().createTask({
      mediaId: 0,
      target: "bbplayer",
      bbpId: "pl-3",
      playlist,
      matched: [match],
      unmatched: [],
    });
    mocks.addExternalBbpTracks.mockImplementation(async (_playlistId, items, _onProgress, opts) => {
      for (const item of items) opts?.onSuccess?.(item);
      return { successCount: 1, failedCount: 0, skippedCount: 0 };
    });

    await startExternalPlaylistBackgroundSearch("pl-3");

    expect(mocks.addExternalBbpTracks).toHaveBeenCalledTimes(1);
    expect(mocks.addExternalBbpTracks.mock.calls[0][0]).toBe("pl-3");
    expect(mocks.addExternalFavItems).not.toHaveBeenCalled();
    const task = useExternalPlaylistImportStore.getState().tasks["pl-3"];
    expect(task.target).toBe("bbplayer");
    expect(task.status).toBe("done");
    expect(task.records[0].favPending).toBe(false);
    expect(task.records[0].favFailed).toBe(false);
  });

  test("停止导入后任务标记 cancelled 并结束，未尝试写入的 favPending 保持不被标失败", async () => {
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "p-stop",
      title: "歌单",
      itemCount: 2,
      items: [
        { title: "A", artist: "歌手", duration: 200 },
        { title: "B", artist: "歌手", duration: 200 },
      ],
    };
    const aMatch = { ...makeMatch("A", "BVA", 1), song: playlist.items[0] };
    const bPending: MatchResultItem = {
      ...makeMatch("B", "", 0),
      song: playlist.items[1],
      matched: false,
      bvid: "",
      aid: 0,
      pendingSearch: true,
    };
    useExternalPlaylistImportStore.getState().createTask({
      mediaId: 5,
      playlist,
      matched: [aMatch],
      unmatched: [bPending],
    });

    let resolveWrite: (() => void) | undefined;
    mocks.addExternalFavItems.mockImplementation(
      async () =>
        new Promise(resolve => {
          resolveWrite = () => resolve({ successCount: 0, failedCount: 0, stopped: true });
        }),
    );
    mocks.matchExternalPlaylist.mockResolvedValue({ matched: [], unmatched: [] });

    const promise = startExternalPlaylistBackgroundSearch(5);
    await Promise.resolve();
    stopExternalPlaylistBackgroundSearch(5);
    resolveWrite?.();
    await promise;

    const task = useExternalPlaylistImportStore.getState().tasks["5"];
    expect(task.cancelled).toBe(true);
    expect(task.status).toBe("done");
    // 未尝试的 favPending 保持，不被标为失败
    expect(task.records[0].favPending).toBe(true);
    expect(task.records[0].favFailed).toBeFalsy();
    // 未搜索的 pending 由 finishTask 兜底转为 unmatched + searchFailed
    expect(task.records[1].status).toBe("unmatched");
    expect(task.records[1].match?.searchFailed).toBe(true);
    expect(mocks.matchExternalPlaylist).not.toHaveBeenCalled();
  });

  test("repairExternalPlaylistFavFolder 透传 blocked，且只清本次补写成功的 favFailed", async () => {
    const playlist: ExternalPlaylist = {
      source: "qqmusic",
      id: "p2",
      title: "歌单2",
      itemCount: 2,
      items: [
        { title: "A", artist: "歌手", duration: 200 },
        { title: "B", artist: "歌手", duration: 200 },
      ],
    };
    const task = useExternalPlaylistImportStore.getState().createTask({
      mediaId: 2,
      playlist,
      matched: [],
      unmatched: [],
    });
    // 手工构造两条已匹配但收藏失败的记录（一条已在夹内，一条缺失）
    useExternalPlaylistImportStore.setState(state => {
      state.tasks["2"].records = [
        { song: playlist.items[0], status: "matched", favFailed: true, match: makeMatch("A", "BVA", 11) },
        { song: playlist.items[1], status: "matched", favFailed: true, match: makeMatch("B", "BVB", 22) },
      ];
    });
    void task;

    mocks.getFavResourceIds.mockResolvedValue({ code: 0, data: [{ id: 11, type: 2, bvid: "BVA" }] });
    mocks.addExternalFavItems.mockImplementation(async (_id, _items, _onProgress, opts) => {
      opts?.onFailed?.({ song: playlist.items[1] });
      return { successCount: 0, failedCount: 1, blocked: true };
    });

    const result = await repairExternalPlaylistFavFolder(2);

    expect(result).toEqual({ missing: 1, successCount: 0, failedCount: 1, blocked: true });
    const records = useExternalPlaylistImportStore.getState().tasks["2"].records;
    expect(records[0].favFailed).toBe(true);
    expect(records[1].favFailed).toBe(true);
  });
});
