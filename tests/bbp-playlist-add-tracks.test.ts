import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  bbpPlaylistChangesSubmit: vi.fn(),
}));

vi.mock("@/service/bbp-playlist-changes-submit", () => ({
  bbpPlaylistChangesSubmit: mocks.bbpPlaylistChangesSubmit,
}));

import { useBBPPlaylistStore } from "@/store/bbp-playlist";

const track = (id: string) => ({
  unique_key: `bilibili::${id}::1`,
  title: id,
  artist_name: "UP",
  bilibili_bvid: id,
  bilibili_cid: "1",
  duration: 100,
});

describe("BBPlayer 歌单 addTracks 批量追加顺序", () => {
  beforeEach(() => {
    mocks.bbpPlaylistChangesSubmit.mockReset();
    mocks.bbpPlaylistChangesSubmit.mockResolvedValue({ ok: true });
    useBBPPlaylistStore.setState({ playlistCache: {}, playlists: [] });
  });

  test("跨大小写 fractional key 本地排序一致，且多批次追加严格保持列表顺序排在末尾", async () => {
    const store = useBBPPlaylistStore.getState();
    await store.addTracks("pl-1", [track("T1"), track("T2"), track("T3")]);
    await store.addTracks("pl-1", [track("T4"), track("T5")]);
    await store.addTracks("pl-1", [track("T6"), track("T7"), track("T8")]);

    const cached = useBBPPlaylistStore.getState().getCachedTracks("pl-1");
    expect(cached.map(t => t.title)).toEqual(["T1", "T2", "T3", "T4", "T5", "T6", "T7", "T8"]);
    expect(mocks.bbpPlaylistChangesSubmit).toHaveBeenCalledTimes(3);
  });
});
