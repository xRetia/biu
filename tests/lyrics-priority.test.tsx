import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Lyrics from "@/components/lyrics";
import { getLyricsAuto, upgradeCachedLyricsToWordsWithStatus } from "@/components/lyrics/get-lyrics";
import { useVideoTask } from "@/components/lyrics/video/one-click";
import { usePlayProgress } from "@/store/play-progress";

const mocks = vi.hoisted(() => ({
  track: { id: "fixture", source: "local", title: "Fixture" },
  choose: vi.fn(),
  selectTab: vi.fn(),
  chooseVideo: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/store/play-list", () => {
  const state = { playId: mocks.track.id, getPlayItem: () => mocks.track };
  return {
    audio: { currentTime: 0, paused: true },
    usePlayList: Object.assign((read: (s: typeof state) => unknown) => read(state), { getState: () => state }),
  };
});
const settingsState = { showLyricsTranslation: false, showLyricsFurigana: false, update: vi.fn() };
vi.mock("@/store/settings", () => ({
  useSettings: vi.fn((selector?: (state: typeof settingsState) => unknown) => {
    return selector ? selector(settingsState) : settingsState;
  }),
}));
vi.mock("@/store/external-playlist-import", () => ({
  useExternalPlaylistImportStore: Object.assign(
    vi.fn(() => ""),
    { getState: () => ({ bindings: {} }) },
  ),
}));
vi.mock("@/common/utils/desktop-lyrics", () => ({}));
vi.mock("@/common/utils/mini-player", () => ({}));
vi.mock("@/components/lyrics/get-lyrics", async original => {
  const api = await original<typeof import("@/components/lyrics/get-lyrics")>();
  return {
    ...api,
    getLyricsAuto: vi.fn(),
    upgradeCachedLyricsToWordsWithStatus: vi.fn(api.upgradeCachedLyricsToWordsWithStatus),
  };
});
vi.mock("@/components/lyrics-search-modal/netease-tab", () => ({
  default: ({ onAdoptLyrics }: { onAdoptLyrics: (text: string) => Promise<boolean> }) => {
    mocks.choose.mockImplementation(onAdoptLyrics);
    return null;
  },
}));
vi.mock("@/components/lyrics-search-modal/qqmusic-tab", () => ({ default: () => null }));
vi.mock("@/components/lyrics-search-modal/kugou-tab", () => ({ default: () => null }));
vi.mock("@/components/lyrics-search-modal/subtitle-tab", () => ({ default: () => null }));
vi.mock("@/components/lyrics-search-modal/video-lyrics-tab", () => ({
  default: ({ onAdoptLyrics }: { onAdoptLyrics: (text: string, translated?: string) => Promise<boolean> }) => {
    mocks.chooseVideo.mockImplementation(onAdoptLyrics);
    return null;
  },
}));
vi.mock("@heroui/react", () => {
  const wrap = ({ children }: PropsWithChildren) => children;
  return {
    addToast: mocks.toast,
    useDisclosure: vi.fn(() => ({ isOpen: true, onClose: vi.fn() })),
    Modal: wrap,
    ModalHeader: wrap,
    ModalBody: wrap,
    ModalContent: wrap,
    Button: wrap,
    Input: () => null,
    Tab: () => null,
    Tabs: ({ children, onSelectionChange }: PropsWithChildren<{ onSelectionChange: (key: string) => void }>) => {
      mocks.selectTab.mockImplementation(onSelectionChange);
      return children;
    },
    Spinner: () => null,
  };
});

let saved: Record<string, MusicLyrics>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const scrollDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollTo");
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saved = { "local-fixture": { offset: 120, fontSize: 20 } };
  vi.stubGlobal("electron", {
    addFurigana: async (text: string) => `<ruby>${text}<rt>${text}</rt></ruby>`,
    getLyricsCacheEntry: async (key: string) => structuredClone(saved[key]),
    setLyricsCacheEntry: async (key: string, entry: MusicLyrics) => {
      saved[key] = entry;
    },
    searchNeteaseSongs: async () => ({}),
  });
  host = document.createElement("div");
  root = createRoot(host);
  Object.defineProperty(HTMLElement.prototype, "scrollTo", { configurable: true, value: vi.fn() });
});

afterEach(() => {
  act(() => root.unmount());
  if (scrollDescriptor) Object.defineProperty(HTMLElement.prototype, "scrollTo", scrollDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  vi.unstubAllGlobals();
});

test.each(["success", "empty", "error"])("选择歌词后，迟到的自动结果 %s 不再修改显示或缓存", async mode => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof getLyricsAuto>>>();
  vi.mocked(getLyricsAuto).mockReturnValueOnce(pending.promise);
  await act(async () => root.render(<Lyrics />));
  expect(getLyricsAuto).toHaveBeenCalledOnce();
  await act(async () => {
    expect(await mocks.choose("[00:01.00]manual")).toBe(true);
  });
  expect(host.textContent).toContain("manual");
  await act(async () => {
    if (mode === "error") pending.reject(new Error("offline"));
    else pending.resolve(mode === "empty" ? null : { lyrics: [{ time: 1000, text: "automatic" }], tLyrics: [] });
  });
  expect(host.textContent).toContain("manual");
  expect(host.textContent).not.toContain("automatic");
  expect(saved["local-fixture"]).toMatchObject({
    lyrics: "[00:01.00]manual",
    externalSource: "user",
    offset: 120,
    fontSize: 20,
  });
});

async function openVideoTab() {
  mocks.chooseVideo.mockReset();
  await act(async () => {
    mocks.selectTab("video");
  });
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(mocks.chooseVideo.getMockImplementation(), host.textContent ?? "").toBeTypeOf("function");
}

test("采用视频歌词沿用手动歌词优先级，清除旧译文并通知桌面歌词与迷你播放器", async () => {
  const send = vi.fn();
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      constructor(private name: string) {}
      postMessage(message: unknown) {
        send(this.name, message);
      }
      close() {}
    },
  );
  vi.stubGlobal("electron", { ...window.electron, videoLyrics: {} });
  saved["local-fixture"].lyrics = "[00:01.00]previous";
  saved["local-fixture"].tLyrics = "[00:01.00]old translation";
  await act(async () => root.render(<Lyrics />));
  await openVideoTab();
  expect(saved["local-fixture"].lyrics).toContain("previous");
  await act(async () => {
    expect(await mocks.chooseVideo("[00:01.500]video line")).toBe(true);
  });
  expect(host.textContent).toContain("video line");
  expect(saved["local-fixture"]).toMatchObject({
    lyrics: "[00:01.500]video line",
    externalSource: "user",
    offset: 120,
    fontSize: 20,
  });
  expect(saved["local-fixture"].tLyrics).toBeUndefined();
  for (const name of ["play-list-store-sync-channel", "desktop-lyrics-sync-channel"]) {
    expect(send).toHaveBeenCalledWith(
      name,
      expect.objectContaining({ type: "lyricsCacheRefresh", localKey: "local-fixture" }),
    );
  }
});

test("校对双语视频歌词后采用，保留译文并在主窗与原文一起显示", async () => {
  vi.stubGlobal("electron", { ...window.electron, videoLyrics: {} });
  const lyrics = "[00:01.500]入口在左侧";
  const tLyrics = "[00:01.500]Entrance on the left";
  saved["local-fixture"] = { lyrics, tLyrics: "[00:01.500]Old translation", externalSource: "user" };
  settingsState.showLyricsTranslation = true;
  try {
    await act(async () => root.render(<Lyrics />));
    await openVideoTab();
    await act(async () => {
      expect(await mocks.chooseVideo(lyrics, tLyrics)).toBe(true);
    });
    expect(saved["local-fixture"]).toMatchObject({ lyrics, tLyrics, externalSource: "user" });
    expect(host.textContent).toContain("Entrance on the left");
    expect(host.textContent).not.toContain("Old translation");
  } finally {
    settingsState.showLyricsTranslation = false;
  }
});

test("切换分 P 后迟到的采用操作不能写入原曲或新曲", async () => {
  vi.stubGlobal("electron", { ...window.electron, videoLyrics: {} });
  const original = mocks.track;
  try {
    const item = { ...original, source: "online", bvid: "BV_test", cid: "1" };
    mocks.track = item;
    saved["BV_test-1"] = { lyrics: "[00:01.00]previous" };
    saved["BV_test-2"] = { lyrics: "[00:02.00]another" };
    await act(async () => root.render(<Lyrics />));
    await openVideoTab();
    item.cid = "2";
    await act(async () => {
      expect(await mocks.chooseVideo("[00:01.500]stale")).toBe(false);
    });
    expect(saved["BV_test-1"].lyrics).toContain("previous");
    expect(saved["BV_test-2"].lyrics).toContain("another");
  } finally {
    mocks.track = original;
  }
});

test("视频歌词已采用，迟到的逐字升级不能覆盖主窗与缓存", async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof upgradeCachedLyricsToWordsWithStatus>>>();
  vi.mocked(upgradeCachedLyricsToWordsWithStatus).mockReturnValueOnce(pending.promise);
  vi.stubGlobal("electron", { ...window.electron, videoLyrics: {} });
  const original = mocks.track;
  try {
    mocks.track = { ...original, ...{ source: "online", bvid: "BV_test", cid: "7" } };
    saved["BV_test-7"] = { lyrics: "[00:01.000]first match", externalSource: "netease" };
    await act(async () => root.render(<Lyrics />));
    expect(upgradeCachedLyricsToWordsWithStatus).toHaveBeenCalledOnce();
    await openVideoTab();
    await act(async () => {
      expect(await mocks.chooseVideo("[00:01.000]video edit")).toBe(true);
    });
    await act(async () =>
      pending.resolve({
        conclusive: true,
        result: { lyrics: [{ time: 1000, text: "late upgrade" }], tLyrics: [] },
      }),
    );
    expect(host.textContent).toContain("video edit");
    expect(host.textContent).not.toContain("late upgrade");
    expect(saved["BV_test-7"]).toMatchObject({ lyrics: "[00:01.000]video edit", externalSource: "user" });
  } finally {
    mocks.track = original;
  }
});

test("提取途中只读出几句时，「修改歌词」仍列出原来的字幕，不拿草稿去改", async () => {
  const original = mocks.track;
  try {
    // B 站字幕不写缓存，「修改歌词」只能从播放页取得。
    mocks.track = { ...original, ...{ source: "online", bvid: "BV_test", cid: "9" } };
    vi.mocked(getLyricsAuto).mockResolvedValueOnce({ lyrics: [{ time: 1000, text: "原来的字幕" }], tLyrics: [] });
    await act(async () => root.render(<Lyrics />));
    expect(saved["BV_test-9"]).toBeUndefined();
    const abort = new AbortController();
    const draft = [{ time: 2000, text: "只读出一句", review: false }];
    const pending = { key: "BV_test-9", name: "Fixture", abort, label: "", fraction: 0.5, committing: false, draft };
    await act(async () => useVideoTask.setState({ pending }));
    expect(host.textContent).toContain("只读出一句");
    await act(async () => mocks.selectTab("edit"));
    const rows = Array.from(host.querySelectorAll<HTMLInputElement>("input"), input => input.value);
    expect(rows).toEqual(["原来的字幕"]);
  } finally {
    act(() => useVideoTask.setState({ pending: undefined }));
    mocks.track = original;
  }
});

test("无时间标签的选择不会覆盖原有的歌词", async () => {
  saved["local-fixture"].lyrics = "[00:01.00]previous";
  await act(async () => root.render(<Lyrics />));
  await act(async () => {
    expect(await mocks.choose("untimed")).toBe(false);
  });
  expect(host.textContent).toContain("previous");
  expect(saved["local-fixture"].lyrics).toBe("[00:01.00]previous");
});

test("带逐字时间的歌词按字渲染扫光节点", async () => {
  saved["local-fixture"].lyrics = "[00:01.000]<00:01.000>逐<00:01.500><00:01.500>字<00:02.000>";
  await act(async () => root.render(<Lyrics />));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const sweepSpans = Array.from(host.querySelectorAll<HTMLSpanElement>("span")).filter(
    node => node.style.opacity !== "",
  );
  expect(sweepSpans.map(node => node.textContent)).toEqual(["逐", "字"]);
  // 还没唱到（进度 0）时是暗的
  expect(sweepSpans.every(node => Number(node.style.opacity) < 1)).toBe(true);
});

test("日语歌词开启假名注音时走注音，不渲染逐字扫光节点", async () => {
  settingsState.showLyricsFurigana = true;
  saved["local-fixture"].lyrics = "[00:01.000]<00:01.000>が<00:01.500><00:01.500>ば<00:02.000>";
  await act(async () => root.render(<Lyrics />));
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }

  const sweepSpans = Array.from(host.querySelectorAll<HTMLSpanElement>("span")).filter(
    node => node.style.opacity !== "",
  );
  expect(sweepSpans).toHaveLength(0);
  expect(host.innerHTML).toContain("ruby");
});

test("旧缓存只有行级歌词时，后台升级为逐字歌词后显示扫光", async () => {
  const lrc = "[00:01.00]第一句\n[00:05.00]第二句";
  saved["local-fixture"].lyrics = lrc;
  saved["local-fixture"].externalSource = "netease";
  (window as any).electron.searchNeteaseSongs = async () => ({
    result: { songs: [{ artists: [{ name: "Artist" }], duration: 300_000, id: 1, name: "Fixture" }] },
  });
  (window as any).electron.getNeteaseLyrics = async () => ({
    lrc: { lyric: lrc },
    yrc: {
      lyric: [
        "[1500,1000](1500,300,0)第(1800,300,0)一(2100,400,0)句",
        "[5500,1000](5500,300,0)第(5800,300,0)二(6100,400,0)句",
      ].join("\n"),
    },
  });

  await act(async () => root.render(<Lyrics />));
  for (let i = 0; i < 10; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }

  const sweepSpans = Array.from(host.querySelectorAll<HTMLSpanElement>("span")).filter(
    node => node.style.opacity !== "",
  );
  expect(sweepSpans.length).toBeGreaterThan(0);
  expect(sweepSpans.map(node => node.textContent).join("")).toContain("第一句");
});

test("用户操作歌词滚动时不抢位置，停止操作 2 秒后才回正", async () => {
  saved["local-fixture"].lyrics = "[00:01.00]第一句\n[00:05.00]第二句";
  await act(async () => root.render(<Lyrics />));
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }

  const container = host.querySelector<HTMLElement>(".no-scrollbar");
  expect(container).not.toBeNull();
  expect(host.textContent).toContain("第二句");
  const scrollTo = HTMLElement.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>;
  scrollTo.mockClear();

  vi.useFakeTimers();
  try {
    await act(async () => {
      container!.dispatchEvent(new Event("wheel"));
      usePlayProgress.setState({ currentTime: 6 });
    });

    // 用户浏览期间换行不触发回正
    expect(scrollTo).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1999);
    });
    expect(scrollTo).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(scrollTo).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    await act(async () => {
      usePlayProgress.setState({ currentTime: 0 });
    });
  }
});
