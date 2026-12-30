import { afterEach, describe, expect, test, beforeEach, vi } from "vitest";

import type { PlayItem } from "@/store/play-list";

import { PlayMode } from "@/common/constants/audio";
import { getQueueRevision, usePlayList } from "@/store/play-list";

vi.mock("@/common/utils/audio", () => ({
  getAudioUrl: vi.fn(async () => ({ audioUrl: "https://audio.test/a.mp3", isLossless: false })),
  getDashUrl: vi.fn(async () => ({
    audioUrl: "https://video.test/a.mp3",
    videoUrl: "https://video.test/v.mp4",
    isLossless: false,
  })),
  getMVUrl: vi.fn(async () => ({
    audioUrl: "https://video.test/a.mp3",
    videoUrl: "https://video.test/v.mp4",
    isLossless: false,
  })),
  isAudioSourceSupported: vi.fn(item => !item.isDolby),
  isUrlValid: vi.fn(url => typeof url === "string" && url.length > 0),
}));

vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async ({ sid }) => ({
    data: {
      id: sid,
      uid: 1,
      uname: "owner",
      author: "owner",
      title: "audio-title",
      cover: "https://cover.test/c.png",
      intro: "",
      crtype: 1,
      duration: 123,
      passtime: Date.now(),
      curtime: Date.now(),
      aid: 0,
    },
  })),
}));

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => ({
    data: {
      aid: 100,
      title: "mv-title",
      pic: "https://cover.test/m.png",
      owner: { name: "owner", mid: 1 },
      pages: [
        { cid: 11, page: 1, part: "p1", duration: 60, first_frame: "https://ff.test/1.png" },
        { cid: 12, page: 2, part: "p2", duration: 60, first_frame: "https://ff.test/2.png" },
      ],
    },
  })),
}));

vi.mock("@heroui/react", async () => {
  const actual: any = await vi.importActual("@heroui/react");
  return { ...actual, addToast: vi.fn() };
});

vi.mock("es-toolkit/array", async importOriginal => {
  const actual = await importOriginal<typeof import("es-toolkit/array")>();
  return {
    ...actual,
    // 让随机抽取按列表顺序返回，保证“一轮内不重复”的断言可复现
    shuffle: vi.fn(<T>(items: T[]) => [...items]),
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  usePlayList.getState().clear();
  usePlayList.setState({ useShuffleBagRandom: false });
});

describe("play-list store", () => {
  test("stale MV expansion does not take back playback", async () => {
    const s = usePlayList.getState();
    await s.init();

    let resolveView: (value: any) => void = () => {};
    const viewPromise = new Promise(resolve => {
      resolveView = resolve;
    });
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView).mockReturnValueOnce(viewPromise as any);

    usePlayList.setState({
      list: [
        { id: "mv-bare", type: "mv", bvid: "BVslow", title: "slow" },
        { id: "audio-next", type: "audio", sid: 2, title: "audio-next", audioUrl: "https://audio.test/next.mp3" },
      ],
      playId: "mv-bare",
    });

    // 模拟用户在 MV 信息返回前就切到下一首
    usePlayList.setState({ playId: "audio-next" });
    resolveView({
      data: {
        aid: 1,
        title: "slow",
        pic: "",
        owner: { name: "owner", mid: 1 },
        pages: [{ cid: 12345, page: 1, part: "p1", duration: 60, first_frame: "" }],
      },
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(usePlayList.getState().playId).toBe("audio-next");
    expect(usePlayList.getState().list.map(item => item.id)).toEqual(["mv-bare", "audio-next"]);
  });

  test("initial state", () => {
    const s = usePlayList.getState();
    expect(s.isPlaying).toBe(false);
    expect(s.isMuted).toBe(false);
    expect(s.volume).toBe(0.5);
    expect(s.playMode).toBe(PlayMode.Loop);
    expect(s.rate).toBe(1);
    expect(s.list.length).toBe(0);
  });

  test("init sets audio props and handlers", async () => {
    const s = usePlayList.getState();
    await s.init();
    const audio = s.getAudio();
    expect(audio.volume).toBe(0.5);
    expect(audio.muted).toBe(false);
    expect(audio.playbackRate).toBe(1);
    expect(typeof audio.onplay).toBe("function");
  });

  test("setVolume, setRate, setPlayMode", async () => {
    const s = usePlayList.getState();
    await s.init();
    s.setVolume(0.8);
    s.setRate(1.25);
    s.togglePlayMode();
    s.togglePlayMode();
    const audio = s.getAudio();
    expect(usePlayList.getState().volume).toBe(0.8);
    expect(audio.volume).toBe(0.8);
    expect(usePlayList.getState().rate).toBe(1.25);
    expect(audio.playbackRate).toBe(1.25);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(audio.loop).toBe(true);
  });

  test("play audio adds item and toggles playing", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.play({ type: "audio", sid: 101, title: "a", cover: "", ownerName: "", ownerMid: 0 });
    expect(usePlayList.getState().list.length).toBe(1);
    const id = usePlayList.getState().playId as string;
    expect(typeof id).toBe("string");
    const audio = s.getAudio();
    // 播放链接是切歌后异步获取的，等它就绪再断言，不依赖具体经过几次微任务
    await vi.waitFor(() => {
      expect(audio.src).toContain("audio.test");
      expect(navigator.mediaSession.playbackState).toBe("playing");
    });
  });

  test("playList sets list and next/prev in sequence", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    const firstId = usePlayList.getState().playId as string;
    await s.next();
    const secondId = usePlayList.getState().playId as string;
    expect(secondId).not.toBe(firstId);
    await s.prev();
    expect(usePlayList.getState().playId).toBe(firstId);
  });

  test("playList dedupes identical songs but keeps different pages", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 1, title: "a1 duplicate" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "mv", bvid: "BVdup", title: "mv1" },
      { type: "mv", bvid: "BVdup", title: "mv1 duplicate" },
    ]);

    expect(usePlayList.getState().list.map(item => item.sid ?? item.bvid)).toEqual([1, 2, "BVdup"]);
  });

  test("init dedupes persisted duplicates and remaps playId", async () => {
    const s = usePlayList.getState();
    usePlayList.setState({
      list: [
        { id: "a", type: "audio", sid: 1, title: "a1", audioUrl: "https://audio.test/a.mp3" },
        { id: "b", type: "audio", sid: 2, title: "a2" },
        { id: "c", type: "audio", sid: 1, title: "a1 duplicate" },
      ],
      playId: "c",
      nextId: "c",
    });

    const play = vi.spyOn(s.getAudio(), "play");
    await s.init();

    expect(play).not.toHaveBeenCalled();
    expect(usePlayList.getState().list).toHaveLength(2);
    expect(usePlayList.getState().playId).toBe("a");
    expect(usePlayList.getState().nextId).toBeUndefined();
  });

  test("init keeps different pages of the same video", async () => {
    const s = usePlayList.getState();
    usePlayList.setState({
      list: [
        { id: "p1", type: "mv", bvid: "BVmulti", cid: "1", pageIndex: 1, title: "p1", totalPage: 2 },
        { id: "p2", type: "mv", bvid: "BVmulti", cid: "2", pageIndex: 2, title: "p2", totalPage: 2 },
        { id: "p1dup", type: "mv", bvid: "BVmulti", cid: "1", pageIndex: 1, title: "p1", totalPage: 2 },
      ],
      playId: "p1",
    });

    await s.init();

    expect(usePlayList.getState().list.map(item => item.id)).toEqual(["p1", "p2"]);
  });

  test("random mode keeps pages order", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "mv", bvid: "BVx", title: "m1" }]);
    const mv = usePlayList.getState().list[0];
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    const pages = await getWebInterfaceView({ bvid: mv.bvid as string });
    usePlayList.setState(() => ({
      list: pages.data.pages.map(p => ({
        id: `${p.page}-id`,
        type: "mv",
        bvid: mv.bvid,
        aid: "100",
        cid: String(p.cid),
        title: "mv-title",
        cover: "",
        ownerName: "owner",
        ownerMid: 1,
        hasMultiPart: true,
        pageIndex: p.page,
        pageTitle: p.part,
        pageCover: p.first_frame,
        totalPage: pages.data.pages.length,
        duration: p.duration,
      })),
      playId: "1-id",
    }));
    s.togglePlayMode();
    s.setShouldKeepPagesOrderInRandomPlayMode(true);
    await s.next();
    expect(usePlayList.getState().playId).toBe("2-id");
  });

  test("no-repeat random plays every track once per cycle", async () => {
    const s = usePlayList.getState();
    await s.init();

    await s.playList(
      Array.from({ length: 10 }, (_, index) => ({
        type: "audio" as const,
        sid: 100 + index,
        title: `song-${index}`,
      })),
    );

    const firstId = usePlayList.getState().playId as string;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: firstId });

    const seen = new Set<string>([firstId]);

    for (let index = 0; index < 9; index += 1) {
      await usePlayList.getState().next();
      seen.add(usePlayList.getState().playId as string);
    }

    expect(seen.size).toBe(10);
  });

  test("random mode play-all starts from a shuffled song instead of the first one", async () => {
    const { shuffle } = await import("es-toolkit/array");
    const s = usePlayList.getState();
    await s.init();

    usePlayList.setState({
      playMode: PlayMode.Random,
      useShuffleBagRandom: true,
      shouldKeepPagesOrderInRandomPlayMode: false,
    });
    // 让本次抽取返回倒序，证明起始歌用的是 shuffle 结果而不是 list[0]
    vi.mocked(shuffle).mockImplementationOnce(items => [...items].reverse());

    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
    ]);

    const { list, playId } = usePlayList.getState();
    expect(playId).toBe(list[list.length - 1].id);
  });

  test("random mode play-all keeps multi-part videos starting at part 1", async () => {
    const { shuffle } = await import("es-toolkit/array");
    const s = usePlayList.getState();
    await s.init();

    usePlayList.setState({
      playMode: PlayMode.Random,
      useShuffleBagRandom: true,
      shouldKeepPagesOrderInRandomPlayMode: true,
    });
    vi.mocked(shuffle).mockImplementationOnce(items => [...items].reverse());

    await s.playList([
      { type: "mv", bvid: "BVmulti", title: "part-1", pageIndex: 1, totalPage: 2 },
      { type: "mv", bvid: "BVmulti", title: "part-2", pageIndex: 2, totalPage: 2 },
      { type: "mv", bvid: "BVsingle", title: "single", pageIndex: 1, totalPage: 1 },
    ] as unknown as PlayItem[]);

    const { list, playId } = usePlayList.getState();
    const start = list.find(item => item.id === playId);
    expect(start?.pageIndex).toBe(1);
  });

  test("随机模式下下一首从未播歌里抽，一轮内不重复", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList(
      Array.from({ length: 6 }, (_, index) => ({ type: "audio" as const, sid: index + 1, title: `a${index + 1}` })),
    );
    const list = usePlayList.getState().list;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: list[0].id });

    const seen = new Set<string>([list[0].id]);
    for (let index = 0; index < 5; index += 1) {
      await usePlayList.getState().next();
      const id = usePlayList.getState().playId as string;
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    expect(seen.size).toBe(6);

    // 一轮播完，下一首开新一轮：不能还是刚播完的这首
    const last = usePlayList.getState().playId as string;
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).not.toBe(last);
  });

  test("上一首沿实际播放历史逐首回退，退到头后继续随机向前", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList(
      Array.from({ length: 8 }, (_, index) => ({ type: "audio" as const, sid: index + 1, title: `a${index + 1}` })),
    );
    const list = usePlayList.getState().list;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: list[0].id });

    for (let index = 0; index < 3; index += 1) {
      await usePlayList.getState().next();
    }
    expect(usePlayList.getState().playId).toBe(list[3].id);

    // 上一首按实际播放顺序回退：3 → 2 → 1 → 0，历史到头就停住
    for (let index = 2; index >= 0; index -= 1) {
      await usePlayList.getState().prev();
      expect(usePlayList.getState().playId).toBe(list[index].id);
    }
    // 历史到头：继续随机抽一首没听过的，插到历史前面（mock 顺序抽到 list-4）
    await usePlayList.getState().prev();
    expect(usePlayList.getState().playId).toBe(list[4].id);

    // 回退后再前进，沿原随机顺序走回 list-0
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(list[0].id);
  });

  test("上一首回退后按下一首沿原随机顺序前进", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
      { type: "audio", sid: 4, title: "a4" },
      { type: "audio", sid: 5, title: "a5" },
    ]);
    const [first] = usePlayList.getState().list;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: first.id });

    await usePlayList.getState().next();
    const left = usePlayList.getState().playId as string;
    await usePlayList.getState().prev();
    expect(usePlayList.getState().playId).toBe(first.id);

    // 前进沿原随机顺序回到刚才离开的那首
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(left);
  });

  test("播放全部后立刻按上一首会随机退到一首新歌", async () => {
    const s = usePlayList.getState();
    await s.init();
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true });
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
    ]);
    const start = usePlayList.getState().playId as string;
    await usePlayList.getState().prev();
    expect(usePlayList.getState().playId).not.toBe(start);

    // 再按下一首沿原路回到起始歌
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(start);
  });

  test("manual play keeps the no-repeat round", async () => {
    const s = usePlayList.getState();
    await s.init();

    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
      { type: "audio", sid: 4, title: "a4" },
      { type: "audio", sid: 5, title: "a5" },
    ]);

    const [first, second, third, fourth, fifth] = usePlayList.getState().list;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: first.id });

    await s.next();
    await s.next();
    expect(usePlayList.getState().playId).toBe(third.id);

    // 手动点歌（列表点击）不能清空本轮已播集合
    await s.playListItem(first.id);
    expect(usePlayList.getState().playId).toBe(first.id);

    await s.next();
    expect(usePlayList.getState().playId).toBe(fourth.id);

    // 手动播放（搜索结果等）同样不能清空
    await s.play({ type: "audio", sid: 2, title: "a2" });
    expect(usePlayList.getState().playId).toBe(second.id);

    await s.next();
    expect(usePlayList.getState().playId).toBe(fifth.id);
  });

  test("连按上一首沿历史回退，退到头后继续反向随机", async () => {
    const s = usePlayList.getState();
    await s.init();
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true });
    await s.playList(
      Array.from({ length: 12 }, (_, index) => ({ type: "audio" as const, sid: 300 + index, title: `song-${index}` })),
    );
    const list = usePlayList.getState().list;

    for (let index = 0; index < 5; index += 1) {
      await usePlayList.getState().next();
    }
    expect(usePlayList.getState().playId).toBe(list[5].id);

    // 播放历史是 song-0 .. song-5，上一首逐首退回 song-0
    for (let index = 4; index >= 0; index -= 1) {
      await usePlayList.getState().prev();
      expect(usePlayList.getState().playId).toBe(list[index].id);
    }

    // 历史到头：继续随机抽一首没听过的，插到历史前面（mock 顺序抽到 song-6）
    await usePlayList.getState().prev();
    expect(usePlayList.getState().playId).toBe(list[6].id);

    // 再按下一首沿原随机顺序前进：song-0 → song-1 → song-2
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(list[0].id);
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(list[1].id);
  });

  test("手动指定的下一首不会被随机逻辑冲掉", async () => {
    const s = usePlayList.getState();
    await s.init();

    await s.playList(
      Array.from({ length: 12 }, (_, index) => ({
        type: "audio" as const,
        sid: 500 + index,
        title: `song-${index}`,
      })),
    );

    const list = usePlayList.getState().list;
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true, playId: list[0].id });

    // 走满 10 首路径：song-0 .. song-9
    for (let index = 0; index < 9; index += 1) {
      await usePlayList.getState().next();
    }
    expect(usePlayList.getState().playId).toBe(list[9].id);

    // 路径已满时手动指定下一首，不能被裁剪逻辑从尾部丢掉
    s.addToNext({ type: "audio", sid: 510, title: "song-10" });
    const queuedId = usePlayList.getState().nextId as string;
    expect(queuedId).toBe(list[10].id);

    await s.next();
    expect(usePlayList.getState().playId).toBe(queuedId);

    // 上一首沿历史回退：回到手动指定下一首之前的 song-9
    await s.prev();
    expect(usePlayList.getState().playId).toBe(list[9].id);

    // 再按下一首沿原路前进，回到手动指定的 song-10
    await s.next();
    expect(usePlayList.getState().playId).toBe(list[10].id);
  });

  test("播放历史不设上限，可以一直退到本轮第一首", async () => {
    const s = usePlayList.getState();
    await s.init();
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true });
    await s.playList(
      Array.from({ length: 15 }, (_, index) => ({ type: "audio" as const, sid: 600 + index, title: `song-${index}` })),
    );
    const list = usePlayList.getState().list;

    for (let index = 0; index < 14; index += 1) {
      await usePlayList.getState().next();
    }
    expect(usePlayList.getState().playId).toBe(list[14].id);

    // 完整保留 song-0 .. song-14，可以一路退回第一首
    for (let index = 13; index >= 0; index -= 1) {
      await usePlayList.getState().prev();
      expect(usePlayList.getState().playId).toBe(list[index].id);
    }

    // 历史到头后开新一轮继续向前，mock 顺序抽到 song-1
    await usePlayList.getState().prev();
    expect(usePlayList.getState().playId).toBe(list[1].id);

    // 回退后前进仍沿原顺序，不会重新洗牌
    await usePlayList.getState().next();
    expect(usePlayList.getState().playId).toBe(list[0].id);
  });

  test("手动点歌写入播放历史，上一首能回到手动播放前的歌", async () => {
    const s = usePlayList.getState();
    await s.init();
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true });
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
      { type: "audio", sid: 4, title: "a4" },
      { type: "audio", sid: 5, title: "a5" },
    ]);
    const list = usePlayList.getState().list;

    await s.next();
    await s.next();
    expect(usePlayList.getState().playId).toBe(list[2].id);

    await s.playListItem(list[4].id);
    expect(usePlayList.getState().playId).toBe(list[4].id);

    // 手动播放也会接到历史末尾，上一首回到手动点歌前的 a3
    await s.prev();
    expect(usePlayList.getState().playId).toBe(list[2].id);

    // 前进回到手动点歌的 a5
    await s.next();
    expect(usePlayList.getState().playId).toBe(list[4].id);
  });

  test("开启新一轮不会清空播放历史，上一首仍可回退", async () => {
    const s = usePlayList.getState();
    await s.init();
    usePlayList.setState({ playMode: PlayMode.Random, useShuffleBagRandom: true });
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
      { type: "audio", sid: 3, title: "a3" },
    ]);
    const list = usePlayList.getState().list;

    // 一轮播满 a1 → a2 → a3，下一首开新一轮
    await s.next();
    await s.next();
    await s.next();
    expect(usePlayList.getState().playId).toBe(list[0].id);

    // 新一轮只清了已听集合，历史里的 a3 仍然可以退回
    await s.prev();
    expect(usePlayList.getState().playId).toBe(list[2].id);

    // 前进回到新一轮的第一首 a1
    await s.next();
    expect(usePlayList.getState().playId).toBe(list[0].id);
  });

  test("no-repeat random counts pages played via keep-pages-order", async () => {
    const s = usePlayList.getState();
    await s.init();

    const base = {
      type: "mv" as const,
      bvid: "BVpages",
      title: "mv",
      cover: "",
      ownerName: "owner",
      ownerMid: 1,
      hasMultiPart: true,
      totalPage: 2,
      duration: 60,
    };
    const pages = [1, 2].map(page => ({
      ...base,
      id: `p${page}`,
      cid: String(page),
      pageIndex: page,
      pageTitle: `p${page}`,
    }));
    const other = {
      ...base,
      id: "q1",
      bvid: "BVother",
      cid: "3",
      pageIndex: 1,
      pageTitle: "q1",
    };

    s.setUseShuffleBagRandom(true);
    usePlayList.setState({
      list: [...pages, other],
      playId: "p1",
      playMode: PlayMode.Random,
      shouldKeepPagesOrderInRandomPlayMode: true,
    });

    const seen = new Set(["p1"]);

    for (let index = 0; index < 2; index += 1) {
      await s.next();
      const id = usePlayList.getState().playId as string;
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
  });

  test("每个新一轮都播满全部歌曲，不会少一首", async () => {
    // 旧实现把上一轮最后一首写进新一轮已播集合，导致每轮只有 N-1 首、交界处反复出现同一首
    const s = usePlayList.getState();
    await s.init();

    await s.playList(
      Array.from({ length: 10 }, (_, index) => ({ type: "audio" as const, sid: index + 1, title: `s${index + 1}` })),
    );

    usePlayList.setState({
      playMode: PlayMode.Random,
      useShuffleBagRandom: true,
      shouldKeepPagesOrderInRandomPlayMode: true,
    });

    const seen: string[] = [usePlayList.getState().playId as string];
    for (let index = 0; index < 30; index += 1) {
      await s.next();
      seen.push(usePlayList.getState().playId as string);
    }

    // 连续 31 首按 10 首一轮切分：每轮都必须是 10 首不同的歌
    for (let round = 0; round < 3; round += 1) {
      const slice = seen.slice(round * 10, round * 10 + 10);

      expect(new Set(slice).size, `第 ${round} 轮：${slice.join(",")}`).toBe(10);
    }
  });

  test("小列表也每轮播满", async () => {
    for (const size of [2, 3, 4, 5]) {
      usePlayList.getState().clear();
      const s = usePlayList.getState();
      await s.init();
      await s.playList(
        Array.from({ length: size }, (_, index) => ({
          type: "audio" as const,
          sid: index + 1,
          title: `s${index + 1}`,
        })),
      );
      usePlayList.setState({
        playMode: PlayMode.Random,
        useShuffleBagRandom: true,
        shouldKeepPagesOrderInRandomPlayMode: true,
      });

      const seen: string[] = [usePlayList.getState().playId as string];
      for (let index = 0; index < size * 3; index += 1) {
        await s.next();
        seen.push(usePlayList.getState().playId as string);
      }

      for (let round = 0; round < 3; round += 1) {
        const slice = seen.slice(round * size, round * size + size);

        expect(new Set(slice).size, `${size} 首的第 ${round} 轮：${slice.join(",")}`).toBe(size);
      }
    }
  });

  test("playList clears nextId from the previous queue", async () => {
    const s = usePlayList.getState();
    await s.init();

    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    await s.addToNext({ type: "audio", sid: 3, title: "a3" });
    expect(usePlayList.getState().nextId).toBeTruthy();

    await s.playList([
      { type: "audio", sid: 10, title: "b1" },
      { type: "audio", sid: 11, title: "b2" },
    ]);
    const [, second] = usePlayList.getState().list;
    expect(usePlayList.getState().nextId).toBeUndefined();

    usePlayList.setState({ playMode: PlayMode.Sequence });
    await s.next();
    expect(usePlayList.getState().playId).toBe(second.id);
  });

  test("next ignores a stale nextId that is not in the list", async () => {
    const s = usePlayList.getState();
    await s.init();

    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    usePlayList.setState({ nextId: "missing-id", playMode: PlayMode.Sequence });

    await s.next();
    expect(usePlayList.getState().nextId).toBeUndefined();
    expect(usePlayList.getState().playId).toBe(usePlayList.getState().list[1].id);
  });

  test("addToNext inserts after current", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 10, title: "a10" }]);
    const currentId = usePlayList.getState().playId as string;
    await s.addToNext({ type: "audio", sid: 20, title: "a20" });
    const idx = usePlayList.getState().list.findIndex(i => i.id === currentId);
    const nextItem = usePlayList.getState().list[idx + 1];
    expect(usePlayList.getState().nextId).toBe(nextItem.id);
    expect(nextItem.sid).toBe(20);
  });

  test("playing the queued next item clears nextId", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 10, title: "a10" }]);
    await s.addToNext({ type: "audio", sid: 20, title: "a20" });
    const queuedId = usePlayList.getState().nextId as string;

    await s.play({ type: "audio", sid: 20, title: "a20" });

    expect(usePlayList.getState().playId).toBe(queuedId);
    expect(usePlayList.getState().nextId).toBeUndefined();
  });

  test("addList deduplicates and preserves playing item", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 1, title: "a1" }]);
    await s.addList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 3, title: "a3" },
    ]);
    expect(usePlayList.getState().list.some(i => i.sid === 1)).toBe(true);
    expect(usePlayList.getState().list.some(i => i.sid === 3)).toBe(true);
    const newId = usePlayList.getState().playId as string;
    const newItem = usePlayList.getState().list.find(i => i.id === newId);
    expect(newItem?.sid).toBe(1);
  });

  test("del removes by id and clear works", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([
      { type: "audio", sid: 1, title: "a1" },
      { type: "audio", sid: 2, title: "a2" },
    ]);
    const otherId = usePlayList.getState().list.find(i => i.sid === 2)?.id as string;
    await s.del(otherId);
    expect(usePlayList.getState().list.some(i => i.id === otherId)).toBe(false);
    s.clear();
    expect(usePlayList.getState().list.length).toBe(0);
    expect(usePlayList.getState().playId).toBeUndefined();
  });

  test("play handles data fetch failure gracefully", async () => {
    const s = usePlayList.getState();
    await s.init();
    // Mock getWebInterfaceView to return empty/error structure
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView).mockResolvedValueOnce({ code: -1 } as any);

    // This should not crash
    await s.play({ type: "mv", bvid: "BV_fail", title: "fail" });
    expect(usePlayList.getState().list.length).toBe(0);
  });

  test("addToNext handles data fetch failure gracefully", async () => {
    const s = usePlayList.getState();
    await s.init();
    await s.playList([{ type: "audio", sid: 1, title: "a1" }]);

    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView).mockResolvedValueOnce({ code: -1 } as any);

    await s.addToNext({ type: "mv", bvid: "BV_fail", title: "fail" });
    expect(usePlayList.getState().list.length).toBe(1);
  });
});

describe("切歌时拿不到播放链接", () => {
  const mvItem = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, type: "mv", bvid: `BV_${id}`, cid: `cid_${id}`, title: id, ...extra }) as any;

  const toastTitles = async () => {
    const { addToast } = await import("@heroui/react");
    return vi.mocked(addToast).mock.calls.map(call => (call[0] as { title?: string }).title);
  };

  /** 先把 playId 设成列表外的值，再切到 target，触发一次真正的切歌 */
  const switchTo = (list: any[], target: string, playMode = PlayMode.Loop) => {
    usePlayList.setState({ list, playId: undefined, nextId: undefined, playMode });
    usePlayList.setState({ playId: target });
  };

  beforeEach(async () => {
    vi.useFakeTimers();
    await usePlayList.getState().init();
    usePlayList.getState().getAudio().pause();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const sources = {
    audioUrl: "https://main.test/lossless",
    isLossless: true,
    fallbackSources: [
      { audioUrl: "https://backup.test/lossless", isLossless: true },
      { audioUrl: "https://main.test/aac", isLossless: false },
    ],
  };

  test("缓存中的杜比音轨不受支持时，直接重新取同一首的兼容源", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    switchTo([mvItem("a", { isDolby: true, audioUrl: "https://bad.test/ec3" }), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(1);
    expect(getDashUrl).toHaveBeenCalledTimes(1);
    expect(usePlayList.getState().getAudio().src).toContain("video.test");
    expect(usePlayList.getState().getPlayItem()?.isDolby).toBeFalsy();
  });

  test("实际解码失败先试备用 CDN，再换 AAC，成功后只缓存可播源", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce(sources);
    const player = usePlayList.getState().getAudio();
    const tried: string[] = [];
    const fail = async () => {
      tried.push(player.src);
      throw new DOMException("unsupported", "NotSupportedError");
    };
    vi.spyOn(player, "play").mockImplementationOnce(fail).mockImplementationOnce(fail);
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(2500);
    expect(tried).toEqual([sources.audioUrl, sources.fallbackSources[0].audioUrl]);
    expect(player.src).toBe(sources.fallbackSources[1].audioUrl);
    expect(getDashUrl).toHaveBeenCalledTimes(1);
    expect(usePlayList.getState().getPlayItem()).toMatchObject({ id: "a", audioUrl: player.src, isLossless: false });
    expect(await toastTitles()).toEqual([]);
  });

  test("高码率 AAC 主备均失败后，尝试同一首的低码率 AAC", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce({
      audioUrl: "https://main.test/high",
      isLossless: false,
      fallbackSources: [
        { audioUrl: "https://backup.test/high", isLossless: false },
        { audioUrl: "https://main.test/low", isLossless: false },
      ],
    });
    const player = usePlayList.getState().getAudio();
    const fail = new DOMException("HTTP 403", "NotSupportedError");
    vi.spyOn(player, "play").mockRejectedValueOnce(fail).mockRejectedValueOnce(fail);
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(2000);
    expect(player.src).toBe("https://main.test/low");
    expect(usePlayList.getState().playId).toBe("a");
    expect(await toastTitles()).toEqual([]);
  });

  test.each([NaN, 123])("0:00 起播无响应，时长为 %s 时也能切换备用地址", async duration => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce(sources);
    const player = usePlayList.getState().getAudio();
    vi.spyOn(player, "play").mockImplementationOnce(() => {
      Object.assign(player, { paused: false, duration });
      return new Promise(() => {});
    });
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(8100);
    expect(player.src).toBe(sources.fallbackSources[0].audioUrl);
    expect(getDashUrl).toHaveBeenCalledTimes(1);
    expect(usePlayList.getState().playId).toBe("a");
  });

  test("暂停取消起播超时，不换源、不切歌", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce(sources);
    const player = usePlayList.getState().getAudio();
    const play = vi.spyOn(player, "play").mockImplementationOnce(() => {
      Object.assign(player, { paused: false });
      return new Promise(() => {});
    });
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(20);
    await usePlayList.getState().togglePlay();
    await vi.advanceTimersByTimeAsync(12000);
    expect(play).toHaveBeenCalledTimes(1);
    expect(player.paused).toBe(true);
    expect(usePlayList.getState().playId).toBe("a");
  });

  test("旧播放请求在 A → B → A 之后返回，不能覆盖新请求", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    const slow = Promise.withResolvers<typeof sources>();
    vi.mocked(getDashUrl).mockReturnValueOnce(slow.promise);
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(1);
    expect(getDashUrl).toHaveBeenCalledTimes(1);
    usePlayList.setState({ playId: "b" });
    usePlayList.setState({ playId: "a" });
    await vi.advanceTimersByTimeAsync(10);
    slow.resolve(sources);
    await vi.advanceTimersByTimeAsync(10);
    expect(usePlayList.getState().getAudio().src).toContain("video.test");
    expect(usePlayList.getState().getPlayItem()?.audioUrl).toContain("video.test");
  });

  test("分集展开和手动选已有歌曲分别只起播一次", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    const play = vi.spyOn(usePlayList.getState().getAudio(), "play");
    switchTo([mvItem("a", { cid: undefined }), mvItem("b")], "a");
    const revision = getQueueRevision();
    await vi.advanceTimersByTimeAsync(10);
    expect(usePlayList.getState().list.map(item => item.cid)).toEqual(["11", "12", "cid_b"]);
    expect(getQueueRevision()).toBe(revision);
    expect(play).toHaveBeenCalledTimes(1);
    await usePlayList.getState().play({ type: "mv", bvid: "BV_b", title: "b" });
    await vi.advanceTimersByTimeAsync(10);
    expect(getDashUrl).toHaveBeenCalledTimes(2);
    expect(play).toHaveBeenCalledTimes(2);
  });

  test.each(["toggle", "list"])("用户在跳过前成功重试同一首时，取消延迟切歌（%s）", async trigger => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce({ isLossless: false }).mockResolvedValueOnce({ isLossless: false });
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(1200);
    if (trigger === "toggle") await usePlayList.getState().togglePlay();
    else await usePlayList.getState().playListItem("a");
    await vi.advanceTimersByTimeAsync(2000);
    expect(usePlayList.getState().playId).toBe("a");
    expect(usePlayList.getState().getAudio().paused).toBe(false);
  });

  test("等候跳歌时队列缩短，顺序播放不能绕回开头", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValue({ isLossless: false });
    switchTo([mvItem("a"), mvItem("b"), mvItem("c")], "b", PlayMode.Sequence);
    await vi.advanceTimersByTimeAsync(1100);
    usePlayList.getState().del("c");
    await vi.advanceTimersByTimeAsync(2000);
    expect(usePlayList.getState().playId).toBe("b");
  });

  test("所有候选实际播放均失败后才跳歌", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce(sources);
    const fail = new DOMException("unsupported", "NotSupportedError");
    const play = vi
      .spyOn(usePlayList.getState().getAudio(), "play")
      .mockRejectedValueOnce(fail)
      .mockRejectedValueOnce(fail)
      .mockRejectedValueOnce(fail);
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(10);
    expect(play).toHaveBeenCalledTimes(3);
    expect(usePlayList.getState().playId).toBe("a");
    await vi.advanceTimersByTimeAsync(1600);
    expect(usePlayList.getState().playId).toBe("b");
  });

  test("起播被浏览器阻止时，不把歌曲标记为失效", async () => {
    const play = vi
      .spyOn(usePlayList.getState().getAudio(), "play")
      .mockRejectedValueOnce(new DOMException("user gesture required", "NotAllowedError"));
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(2000);
    expect(usePlayList.getState().playId).toBe("a");
    expect(play).toHaveBeenCalledTimes(1);
    expect(await toastTitles()).toEqual([]);
  });

  test("单一来源卡住时刷新链接一次，播放后再次卡住仍可恢复", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce({ audioUrl: sources.audioUrl, isLossless: true });
    const player = usePlayList.getState().getAudio();
    vi.spyOn(player, "play").mockImplementationOnce(() => new Promise(() => {}));
    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(8100);
    expect(getDashUrl).toHaveBeenCalledTimes(2);
    expect(player.src).toContain("video.test");
    player.currentTime = 3;
    player.ontimeupdate?.(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(7800);
    expect(getDashUrl).toHaveBeenCalledTimes(3);
    expect(player.currentTime).toBe(3);
    player.currentTime = 5;
    player.ontimeupdate?.(new Event("timeupdate"));
    await vi.advanceTimersByTimeAsync(8100);
    expect(getDashUrl).toHaveBeenCalledTimes(4);
    expect(player.currentTime).toBe(5);
  });

  test("后点的歌曲优先于较早发出的手动点歌请求", async () => {
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    const slow = Promise.withResolvers<Awaited<ReturnType<typeof getWebInterfaceView>>>();
    vi.mocked(getWebInterfaceView).mockReturnValueOnce(slow.promise);
    const first = usePlayList.getState().play({ type: "mv", bvid: "BV_old", title: "old" });
    await usePlayList.getState().play({ type: "audio", sid: 2, title: "new" });
    slow.resolve(await getWebInterfaceView({ bvid: "BV_old" }));
    await first;
    expect(usePlayList.getState().getPlayItem()?.sid).toBe(2);
  });

  test("第一次失败后重试成功就正常播放，不跳歌", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce({ isLossless: false } as any);

    switchTo([mvItem("a"), mvItem("b")], "a");
    await vi.advanceTimersByTimeAsync(1100);

    expect(getDashUrl).toHaveBeenCalledTimes(2);
    expect(usePlayList.getState().playId).toBe("a");
    expect(usePlayList.getState().getAudio().src).toContain("video.test");
  });

  test("重试后仍拿不到链接：提示并自动跳到下一首", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl)
      .mockResolvedValueOnce({ isLossless: false } as any)
      .mockResolvedValueOnce({ isLossless: false } as any);

    switchTo([mvItem("a"), mvItem("b")], "a");
    const revision = getQueueRevision();
    await vi.advanceTimersByTimeAsync(1100 + 1600);

    expect(getQueueRevision()).toBe(revision);
    expect(usePlayList.getState().playId).toBe("b");
    expect(await toastTitles()).toContain("《a》无法播放，已跳到下一首");
  });

  test("获取分集信息抛错（网络中断）也会跳过，不会静默停住", async () => {
    const { getWebInterfaceView } = await import("@/service/web-interface-view");
    vi.mocked(getWebInterfaceView)
      .mockRejectedValueOnce(new Error("network down"))
      .mockRejectedValueOnce(new Error("network down"));

    switchTo([{ id: "bare", type: "mv", bvid: "BV_bare", title: "bare" } as any, mvItem("b")], "bare");
    await vi.advanceTimersByTimeAsync(1100 + 1600);

    expect(usePlayList.getState().playId).toBe("b");
  });

  test("连续 5 首都播不了就停下，不会把整张歌单跳完", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValue({ isLossless: false } as any);

    switchTo(
      ["a", "b", "c", "d", "e", "f", "g"].map(id => mvItem(id)),
      "a",
    );
    await vi.advanceTimersByTimeAsync(30000);

    expect(usePlayList.getState().playId).toBe("e");
    expect(await toastTitles()).toContain("连续 5 首无法播放，已停止。可能是网络或登录问题，也可能这些视频已失效");
  });

  test("等待重试期间用户切了歌，就不再发第二次请求", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValueOnce({ isLossless: false } as any);

    switchTo([mvItem("a"), mvItem("b"), mvItem("c")], "a");
    await vi.advanceTimersByTimeAsync(10);
    usePlayList.setState({ playId: "c" });
    await vi.advanceTimersByTimeAsync(3000);

    // a 第一次失败 + c 成功 = 2 次；不应再为 a 发第二次请求
    expect(vi.mocked(getDashUrl).mock.calls.map(call => call[0])).toEqual(["BV_a", "BV_c"]);
    expect(usePlayList.getState().playId).toBe("c");
  });

  test("顺序播放的最后一首播不了：只提示，不绕回第一首", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl).mockResolvedValue({ isLossless: false } as any);

    switchTo([mvItem("a"), mvItem("b")], "b", PlayMode.Sequence);
    await vi.advanceTimersByTimeAsync(5000);

    expect(usePlayList.getState().playId).toBe("b");
    expect(await toastTitles()).toContain("《b》无法播放");
  });

  test("等待跳过期间用户手动切了歌，就不再跳", async () => {
    const { getDashUrl } = await import("@/common/utils/audio");
    vi.mocked(getDashUrl)
      .mockResolvedValueOnce({ isLossless: false } as any)
      .mockResolvedValueOnce({ isLossless: false } as any);

    switchTo([mvItem("a"), mvItem("b"), mvItem("c")], "a");
    await vi.advanceTimersByTimeAsync(1100);
    // 「已跳到下一首」提示出来后、真正跳之前，用户点了 c
    usePlayList.setState({ playId: "c" });
    await vi.advanceTimersByTimeAsync(3000);

    expect(usePlayList.getState().playId).toBe("c");
  });
});
