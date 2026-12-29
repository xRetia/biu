import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { PlayMode } from "@/common/constants/audio";
import { setSyncplayHooks, type SyncplayHooks } from "@/common/utils/syncplay-hooks";
import { getQueueRevision, type PlayData, restorePlaybackSession, usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";
import { resolvePlayableAudioUrl } from "@/tauri/audio-proxy";

vi.mock("@/tauri/audio-proxy", () => ({ resolvePlayableAudioUrl: vi.fn() }));
vi.mock("@/common/utils/local-audio", () => ({ ensureLocalCover: vi.fn() }));
vi.mock("@/common/utils/play-report", () => ({
  beginPlayReport: vi.fn(),
  endPlayReport: vi.fn(),
  reportHeartbeat: vi.fn(),
}));

const song = (id: string): PlayData => ({
  id,
  title: id,
  type: "audio",
  source: "local",
  audioUrl: `file:///${id}.flac`,
});
const state = usePlayList.getState;
const progress = usePlayProgress.getState;
const player = state().getAudio();
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(async () => {
  vi.useFakeTimers();
  vi.mocked(resolvePlayableAudioUrl).mockImplementation(async url => url);
  state().clear();
  usePlayList.setState({ playMode: PlayMode.Sequence, useShuffleBagRandom: false });
  localStorage.clear();
  await state().init();
});

afterEach(() => {
  setSyncplayHooks(undefined);
  state().clear();
  vi.useRealTimers();
});

describe("音源返回的顺序不应改变用户最后一次操作", () => {
  test("切歌加载重置原生速率时仍按用户的倍速起播", async () => {
    const load = player.load.bind(player);
    vi.spyOn(player, "load").mockImplementation(() => {
      player.playbackRate = 1;
      load();
    });
    state().setRate(0.5);
    await state().playList([song("A"), song("B")]);
    await settle();
    expect(player.playbackRate).toBe(0.5);
    state().setRate(1.5);
    await state().next();
    await settle();
    expect(player.playbackRate).toBe(1.5);
    state().setRate(1);
  });

  test.each(["next", "clear", "reselect"] as const)("请求迟到：%s", async operation => {
    const delayed = Promise.withResolvers<string>();
    vi.mocked(resolvePlayableAudioUrl).mockReturnValueOnce(delayed.promise);
    await state().playList([song("A"), song("B")]);
    expect(resolvePlayableAudioUrl).toHaveBeenCalledOnce();
    if (operation === "clear") state().clear();
    else {
      await state().next();
      await settle();
      if (operation === "reselect") await state().playListItem("A");
    }
    await settle();
    const play = vi.spyOn(player, "play");
    const load = vi.spyOn(player, "load");
    delayed.resolve("blob:obsolete-A");
    await settle();
    expect(load).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    expect(player.paused).toBe(operation === "clear");
    expect(player.src).toBe(operation === "clear" ? "" : song(operation === "next" ? "B" : "A").audioUrl);
  });
});

describe("加载系列期间的队列操作", () => {
  test("跟随房间的曲目进度不算手动点歌", async () => {
    await state().playList([song("A"), song("B")]);
    await settle();
    const before = getQueueRevision();
    await state().playListItem("B", "room-sync");
    await state().play(song("A"), "room-sync");
    expect(getQueueRevision()).toBe(before);
    await state().playListItem("B");
    expect(getQueueRevision()).not.toBe(before);
  });

  test("自然播完、消费指定下一首不改变主动操作标记，手动切歌会改变", async () => {
    await state().playList([song("A"), song("B"), song("C")]);
    await state().addToNext(song("C"));
    await settle();
    const before = getQueueRevision();
    player.onended?.call(player, new Event("ended"));
    await settle();
    expect(state().playId).toBe("C");
    expect(state().nextId).toBeUndefined();
    expect(getQueueRevision()).toBe(before);
    await state().next();
    const next = getQueueRevision();
    expect(next).not.toBe(before);
    await state().prev();
    expect(state().playId).toBe("C");
    expect(getQueueRevision()).not.toBe(next);
  });

  test.each(["play", "playListItem", "playList", "addToNext", "addList", "delPage", "del", "clear"] as const)(
    "主动操作 %s 使旧系列请求失效",
    async action => {
      await state().playList([song("A"), song("B")]);
      await settle();
      const before = getQueueRevision();
      const actions = {
        play: () => state().play(song("C")),
        playListItem: () => state().playListItem("B"),
        playList: () => state().playList([song("C")]),
        addToNext: () => state().addToNext(song("C")),
        addList: () => state().addList([song("C")]),
        delPage: () => state().delPage("B"),
        del: () => state().del("B"),
        clear: () => state().clear(),
      };
      await actions[action]();
      expect(getQueueRevision()).not.toBe(before);
    },
  );
});

describe("已在队列中的下一首", () => {
  test("本地筛选后的首曲与暂停中的当前曲目相同，播放全部也会恢复播放", async () => {
    await state().playList([song("A"), song("B")]);
    await settle();
    state().seek(15);
    await state().togglePlay();
    expect(player.paused).toBe(true);
    await state().playList([song("A")]);
    await settle();
    expect(player.paused).toBe(false);
    expect(player.currentTime).toBe(15);
    expect(state().list.map(entry => entry.id)).toEqual(["A"]);
  });

  test.each([
    ["A", "C", "ACBD"],
    ["B", "D", "ABDC"],
    ["C", "A", "BCAD"],
    ["A", "B", "ABCD"],
  ])("当前 %s，指定 %s → %s", async (now, next, expected) => {
    await state().playList([..."ABCD"].map(song));
    await state().playListItem(now);
    await state().addToNext(song(next));
    expect(
      state()
        .list.map(item => item.id)
        .join(""),
    ).toBe(expected);
    expect(state().playId).toBe(now);
    await state().next();
    expect(state().playId).toBe(next);
    expect(state().nextId).toBeUndefined();
    if (next !== expected.at(-1)) {
      await state().next();
      expect(state().playId).toBe(expected[expected.indexOf(next) + 1]);
    }
  });
});

describe("保存与恢复播放进度", () => {
  test.each(["seek", "end", "switch", "clear"] as const)("%s 回到零秒不应还原上首进度", async operation => {
    await state().playList([song("A"), song("B")]);
    if (operation === "end") await state().next();
    await settle();
    state().seek(73);
    progress().saveCurrentTime(true);
    expect(localStorage.getItem("play-current-time")).toBe("73");
    if (operation === "seek") state().seek(0);
    if (operation === "end") player.onended?.call(player, new Event("ended"));
    if (operation === "switch") await state().next();
    if (operation === "clear") state().clear();
    expect(progress().currentTime).toBe(0);
    expect(progress().initCurrentTime()).toBe(0);
    expect(progress().currentTime).toBe(0);
  });

  test("房间内归零不覆盖本地进度", () => {
    localStorage.setItem("play-current-time", "73");
    setSyncplayHooks({} as SyncplayHooks);
    progress().setCurrentTime(0);
    progress().saveCurrentTime(true);
    expect(localStorage.getItem("play-current-time")).toBe("73");
  });

  test.each([true, false])("还原本地会话只装载一次，暂停状态 %s", async paused => {
    await state().playList([song("B")]);
    await settle();
    const load = vi.spyOn(player, "load");
    const play = vi.spyOn(player, "play");
    await restorePlaybackSession({ list: [song("A"), song("C")], playId: "A", nextId: "C", currentTime: 60, paused });
    expect(state().playId).toBe("A");
    expect(state().nextId).toBe("C");
    expect(player.src).toBe(song("A").audioUrl);
    expect(player.currentTime).toBe(60);
    expect(progress().currentTime).toBe(60);
    expect(player.paused).toBe(paused);
    expect(state().isPlaying).toBe(!paused);
    expect(load).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledTimes(paused ? 0 : 1);
  });

  test("还原空播放列表会使房间歌曲停止", async () => {
    await state().playList([song("B")]);
    await settle();
    await restorePlaybackSession({ list: [], currentTime: 0, paused: true });
    expect(state().playId).toBeUndefined();
    expect(player.paused).toBe(true);
    expect(player.src).toBe("");
    expect(state().list).toEqual([]);
  });

  test("退房恢复尚未完成时手动切歌，迟到的还原不能覆盖新选择", async () => {
    const delayed = Promise.withResolvers<string>();
    vi.mocked(resolvePlayableAudioUrl).mockReturnValueOnce(delayed.promise);
    const restored = restorePlaybackSession({
      list: [song("A"), song("B")],
      playId: "A",
      currentTime: 60,
      paused: false,
    });
    await state().next();
    await settle();
    delayed.resolve("blob:obsolete-restore");
    await restored;
    expect(state().playId).toBe("B");
    expect(player.src).toBe(song("B").audioUrl);
    expect(player.currentTime).toBe(0);
    expect(player.paused).toBe(false);
  });

  test("取消退房还原无需等待音频地址，迟到响应不会抢播", async () => {
    const delayed = Promise.withResolvers<string>();
    vi.mocked(resolvePlayableAudioUrl).mockReturnValueOnce(delayed.promise);
    const controller = new AbortController();
    const play = vi.spyOn(player, "play");
    const restored = restorePlaybackSession(
      { list: [song("A")], playId: "A", currentTime: 60, paused: false },
      controller.signal,
    );
    controller.abort();
    await restored;
    delayed.resolve("blob:obsolete-restore");
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(player.paused).toBe(true);
    expect(player.src).not.toBe("blob:obsolete-restore");
  });
});
