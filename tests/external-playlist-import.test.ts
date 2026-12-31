import { beforeEach, describe, expect, test } from "vitest";

import type { MatchResultItem } from "@/service/external-playlist-match";

import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";

const song = (title: string, sourceId?: string): ExternalPlaylistItem => ({
  title,
  artist: "歌手",
  duration: 200,
  sourceId,
});

const result = (target: ExternalPlaylistItem, overrides: Partial<MatchResultItem> = {}): MatchResultItem => ({
  song: target,
  score: 0.9,
  matched: true,
  source: "bili-search",
  searchFailed: false,
  bvid: "BV1",
  aid: 1,
  biliTitle: `${target.title} - B 站视频`,
  biliAuthor: "UP",
  duration: 200,
  ...overrides,
});

beforeEach(() => {
  useExternalPlaylistImportStore.setState({ tasks: {}, bindings: {} });
});

describe("外部歌单导入任务", () => {
  test("创建任务时按匹配结果生成逐曲状态和歌词绑定", () => {
    const a = song("A", "101");
    const b = song("B", "102");
    const c = song("C", "103");
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "playlist-1",
      title: "测试歌单",
      itemCount: 3,
      items: [a, b, c],
    };

    const task = useExternalPlaylistImportStore.getState().createTask({
      mediaId: 123,
      playlist,
      matched: [result(a, { bvid: "BV1", aid: 1 })],
      unmatched: [
        result(b, { matched: false, source: null, bvid: "", aid: 0, pendingSearch: true, score: 0 }),
        result(c, { matched: false, source: null, bvid: "", aid: 0, score: 0.2 }),
      ],
    });

    expect(task.status).toBe("searching");
    expect(task.progress).toEqual({ done: 0, total: 1 });
    expect(task.records.map(record => record.status)).toEqual(["matched", "pending", "unmatched"]);
    expect(task.records[0].favPending).toBe(true);

    const binding = useExternalPlaylistImportStore.getState().bindings.BV1;
    expect(binding).toMatchObject({ source: "netease", sourceId: "101", title: "A", artist: "歌手" });
  });

  test("后台搜索结果写回对应歌曲并追加歌词绑定", () => {
    const a = song("A", "101");
    const b = song("B", "102");
    const playlist: ExternalPlaylist = {
      source: "qqmusic",
      id: "playlist-2",
      title: "测试歌单",
      itemCount: 2,
      items: [a, b],
    };
    useExternalPlaylistImportStore.getState().createTask({
      mediaId: 456,
      playlist,
      matched: [result(a, { bvid: "BV1", aid: 1 })],
      unmatched: [result(b, { matched: false, source: null, bvid: "", aid: 0, pendingSearch: true, score: 0 })],
    });

    const pendingSong = useExternalPlaylistImportStore.getState().tasks["456"].records[1].song;
    useExternalPlaylistImportStore
      .getState()
      .applySearchResults(456, [result(pendingSong, { bvid: "BV2", aid: 2 })], []);

    const task = useExternalPlaylistImportStore.getState().tasks["456"];
    expect(task.status).toBe("searching");
    expect(task.records.map(record => record.status)).toEqual(["matched", "matched"]);
    expect(task.records[1].favPending).toBe(true);
    expect(task.records[1].match?.bvid).toBe("BV2");

    useExternalPlaylistImportStore.getState().applyFavWriteResults(456, []);
    useExternalPlaylistImportStore.getState().finishTask(456);
    expect(useExternalPlaylistImportStore.getState().tasks["456"].status).toBe("done");
    expect(useExternalPlaylistImportStore.getState().tasks["456"].records[1].favPending).toBe(false);
    expect(useExternalPlaylistImportStore.getState().bindings.BV2).toMatchObject({
      source: "qqmusic",
      sourceId: "102",
      title: "B",
    });
  });

  test("跨平台绑定合并时 source 与 sourceId 保持同平台，manual 不覆盖平台绑定", () => {
    const a = song("A", "101");
    const store = useExternalPlaylistImportStore.getState();
    store.setBindingsFromMatches([result(a, { bvid: "BVSAME" })], "netease");
    store.setBindingsFromMatches([result({ ...a, sourceId: "QQMID9" }, { bvid: "BVSAME" })], "qqmusic");

    expect(useExternalPlaylistImportStore.getState().bindings.BVSAME).toMatchObject({
      source: "qqmusic",
      sourceId: "QQMID9",
    });

    // QQ 平台新结果缺 ID 时只沿用 QQ 的旧 ID
    store.setBindingsFromMatches([result({ ...a, sourceId: undefined }, { bvid: "BVSAME" })], "qqmusic");
    expect(useExternalPlaylistImportStore.getState().bindings.BVSAME.sourceId).toBe("QQMID9");

    // 换平台且新平台无 ID 时不沿用网易云/QQ 旧平台的 ID
    store.setBindingsFromMatches([result({ ...a, sourceId: undefined }, { bvid: "BVSAME" })], "kugou");
    expect(useExternalPlaylistImportStore.getState().bindings.BVSAME).toMatchObject({
      source: "kugou",
      sourceId: undefined,
    });

    // manual 不覆盖已有平台绑定
    store.setBindingsFromMatches([result({ ...a, sourceId: undefined }, { bvid: "BVSAME" })], "manual");
    expect(useExternalPlaylistImportStore.getState().bindings.BVSAME.source).toBe("kugou");
  });

  test("finishTask 将未处理的 pending 记录标记为搜索失败而非永久待搜索", () => {
    const a = song("A");
    const b = song("B");
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "p",
      title: "p",
      itemCount: 2,
      items: [a, b],
    };
    useExternalPlaylistImportStore.getState().createTask({
      mediaId: 77,
      playlist,
      matched: [],
      unmatched: [
        result(a, { matched: false, source: null, bvid: "", aid: 0, pendingSearch: true, score: 0 }),
        result(b, { matched: false, source: null, bvid: "", aid: 0, searchFailed: true, score: 0 }),
      ],
    });

    useExternalPlaylistImportStore.getState().finishTask(77);
    const task = useExternalPlaylistImportStore.getState().tasks["77"];
    expect(task.status).toBe("done");
    expect(task.records.every(record => record.status === "unmatched" && record.match?.searchFailed)).toBe(true);
  });

  test("createTask 显式移除的歌曲标记 removed，不进入补收藏与未匹配统计", () => {
    const a = song("A");
    const playlist: ExternalPlaylist = { source: "netease", id: "p", title: "p", itemCount: 1, items: [a] };
    const removed = result(a);
    const task = useExternalPlaylistImportStore.getState().createTask({
      mediaId: 88,
      playlist,
      matched: [],
      unmatched: [],
      removed: [removed],
    });

    expect(task.records[0]).toMatchObject({ status: "unmatched", removed: true });
    expect(task.records[0].favPending).toBeUndefined();
  });

  test("BBPlayer 导入任务以 bbpId 作为任务 key", () => {
    const playlist: ExternalPlaylist = {
      source: "netease",
      id: "p",
      title: "p",
      itemCount: 1,
      items: [song("A")],
    };
    const task = useExternalPlaylistImportStore.getState().createTask({
      mediaId: 0,
      target: "bbplayer",
      bbpId: "pl-1",
      playlist,
      matched: [],
      unmatched: [],
    });

    expect(useExternalPlaylistImportStore.getState().tasks["pl-1"]).toBe(task);
    expect(task).toMatchObject({ target: "bbplayer", bbpId: "pl-1", mediaId: 0 });
    useExternalPlaylistImportStore.getState().finishTask("pl-1");
    expect(useExternalPlaylistImportStore.getState().tasks["pl-1"].status).toBe("done");
  });
});

describe("外部歌单持久化合并兼容性", () => {
  test("持久化中缺少 match.song 的旧记录合并时补回 record.song", () => {
    const options = (
      useExternalPlaylistImportStore as unknown as {
        persist: { getOptions: () => { merge?: (p: unknown, c: unknown) => unknown } };
      }
    ).persist.getOptions();
    const merged = options.merge?.(
      {
        tasks: {
          "1": {
            mediaId: 1,
            records: [
              {
                song: { title: "A", artist: "歌手" },
                status: "matched",
                match: { bvid: "BV1", aid: 1, matched: true, title: "A" },
              },
            ],
          },
        },
        bindings: {},
      },
      useExternalPlaylistImportStore.getState(),
    ) as ReturnType<typeof useExternalPlaylistImportStore.getState>;

    expect(merged.tasks["1"].records[0].match?.song).toEqual({ title: "A", artist: "歌手" });
  });
});
