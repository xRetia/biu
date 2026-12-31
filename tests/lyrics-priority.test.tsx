import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Lyrics from "@/components/lyrics";
import { getLyricsAuto } from "@/components/lyrics/get-lyrics";
import { usePlayProgress } from "@/store/play-progress";

const mocks = vi.hoisted(() => ({
  track: { id: "fixture", source: "local", title: "Fixture" },
  choose: vi.fn(),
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
vi.mock("@/store/external-playlist-import", () => ({ useExternalPlaylistImportStore: vi.fn(() => "") }));
vi.mock("@/common/utils/desktop-lyrics", () => ({}));
vi.mock("@/common/utils/mini-player", () => ({}));
vi.mock("@/components/lyrics/get-lyrics", async original => ({
  ...(await original<typeof import("@/components/lyrics/get-lyrics")>()),
  getLyricsAuto: vi.fn(),
}));
vi.mock("@/components/lyrics-search-modal/netease-tab", () => ({
  default: ({ onAdoptLyrics }: { onAdoptLyrics: (text: string) => Promise<boolean> }) => {
    mocks.choose.mockImplementation(onAdoptLyrics);
    return null;
  },
}));
vi.mock("@/components/lyrics-search-modal/qqmusic-tab", () => ({ default: () => null }));
vi.mock("@/components/lyrics-search-modal/kugou-tab", () => ({ default: () => null }));
vi.mock("@/components/lyrics-search-modal/subtitle-tab", () => ({ default: () => null }));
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
    Tabs: wrap,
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
    getStore: async () => structuredClone(saved),
    setStore: async (_: string, entries: Record<string, MusicLyrics>) => {
      saved = entries;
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
