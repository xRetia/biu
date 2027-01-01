import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { DesktopLyricsViewSettings } from "@/common/utils/desktop-lyrics";

import DesktopLyrics from "@/pages/desktop-lyrics";
import { useSettings } from "@/store/settings";
import { defaultAppSettings } from "@shared/settings/app-settings";

class FakeBroadcastChannel {
  static instances = new Set<FakeBroadcastChannel>();
  name: string;
  onmessage: ((ev: { data: any }) => void) | null = null;

  constructor(name: string) {
    this.name = name;
    FakeBroadcastChannel.instances.add(this);
  }

  postMessage(data: any) {
    for (const other of FakeBroadcastChannel.instances) {
      if (other !== this && other.name === this.name) other.onmessage?.({ data });
    }
  }

  close() {
    FakeBroadcastChannel.instances.delete(this);
  }
}

vi.mock("@/components/marquee-text", () => ({
  default: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

class FakeResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const baseView: DesktopLyricsViewSettings = {
  fontFamily: "system-ui",
  fontSize: 32,
  locked: false,
  color: "#ffffff",
  activeColor: "#5a9e7c",
  lineMode: "single",
  furigana: false,
  showTranslation: false,
};

let container: HTMLDivElement;
let root: Root | null = null;
let mainSide: FakeBroadcastChannel;
let receivedCommands: any[];
let hitHandler: ((inside: boolean) => void) | undefined;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  FakeBroadcastChannel.instances.clear();
  receivedCommands = [];
  hitHandler = undefined;

  mainSide = new FakeBroadcastChannel("desktop-lyrics-sync-channel");
  mainSide.onmessage = ev => {
    if (ev.data?.from === "desktop-lyrics" && ev.data.data?.type !== "init") {
      receivedCommands.push(ev.data.data);
    }
  };

  act(() => {
    useSettings.setState({
      ...defaultAppSettings,
      desktopLyricsShowTranslation: false,
    });
  });

  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
  vi.unstubAllGlobals();
});

async function mountAndPushState(
  cacheEntry: Record<string, unknown>,
  translateMock?: (texts: string[]) => Promise<string[]>,
  stateOverrides?: Record<string, unknown>,
  viewOverrides?: Partial<DesktopLyricsViewSettings>,
) {
  const store: Record<string, any> = { "BV1-1": { ...cacheEntry } };
  (globalThis as any).window.electron = {
    getLyricsCacheEntry: vi.fn(async (key: string) => store[key]),
    setLyricsCacheEntry: vi.fn(async (key: string, entry: Record<string, any>) => {
      store[key] = entry;
    }),
    translateLyrics: vi.fn(async (texts: string[]) => (translateMock ? translateMock(texts) : [])),
    setDesktopLyricsHitRect: vi.fn(async () => {}),
    onDesktopLyricsHit: (cb: (inside: boolean) => void) => {
      hitHandler = cb;
      return () => {};
    },
  };

  root = createRoot(container);
  await act(async () => {
    root!.render(<DesktopLyrics />);
  });

  await act(async () => {
    mainSide.postMessage({ from: "main", type: "settings", settings: { ...baseView, ...viewOverrides } });
    mainSide.postMessage({
      from: "main",
      type: "state",
      state: {
        title: "少女A",
        ownerName: "鏡音リン",
        bvid: "BV1",
        cid: "1",
        isPlaying: true,
        currentTime: 4,
        duration: 242,
        rate: 1,
        ...stateOverrides,
      },
      ts: Date.now(),
    });
    await new Promise(r => setTimeout(r, 20));
  });

  act(() => hitHandler?.(true));
}

test("歌词条点「译」在原文下方显示译文副行并通知主窗口，再点只隐藏译文、原文保留", async () => {
  await mountAndPushState({
    lyrics: "[00:01.000]早い早い早い\n[00:05.000]追いつけないよ",
    tLyrics: "[00:01.000]快快快\n[00:05.000]追不上啊",
  });

  expect(container.querySelector(".desktop-lyrics-translation")).toBeNull();
  expect(container.querySelector(".desktop-lyrics-text--fill")?.textContent).toBe("早い早い早い");

  const translateBtn = container.querySelector<HTMLButtonElement>('button[aria-label="显示译文（原文下方）"]')!;
  act(() => translateBtn.click());

  const originalLine = container.querySelector(".desktop-lyrics-text--fill")!;
  const translationLine = container.querySelector(".desktop-lyrics-translation .desktop-lyrics-text--fill")!;
  expect(originalLine.textContent).toBe("早い早い早い");
  expect(translationLine.textContent).toBe("快快快");
  // DOM 顺序上译文行在原文行后面（下方）
  expect(originalLine.compareDocumentPosition(translationLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(receivedCommands).toEqual([{ type: "toggleTranslation" }]);

  const hideBtn = container.querySelector<HTMLButtonElement>('button[aria-label="隐藏译文副行（当前：原文 + 译文）"]')!;
  act(() => hideBtn.click());

  expect(container.querySelector(".desktop-lyrics-translation")).toBeNull();
  expect(container.querySelector(".desktop-lyrics-text--fill")?.textContent).toBe("早い早い早い");
  expect(receivedCommands).toHaveLength(2);
});

test("桌面歌词有逐字时间时按字推进上色比例，而不是整行匀速", async () => {
  await mountAndPushState({ lyrics: "[00:01.000]<00:01.000>前<00:02.000>后\n[00:04.000]下一句" }, undefined, {
    currentTime: 2.5,
    isPlaying: false,
  });

  const fill = container.querySelector<HTMLElement>(".desktop-lyrics-text--fill")!;
  expect(fill.textContent).toBe("前后");
  // 逐字：前唱完(1/2) + 后唱了 1/4 → 0.625；整行匀速只会是 (2.5-1)/(4-1) ≈ 0.5
  expect(fill.style.getPropertyValue("--lyric-active-frac")).toBe("0.6250");
});

test("前奏未进第一句时桌面歌词与主歌词一样停在第一句", async () => {
  await mountAndPushState({ lyrics: "[00:05.000]第一句\n[00:10.000]第二句" }, undefined, { currentTime: 1 });

  expect(container.querySelector(".desktop-lyrics-text--fill")?.textContent).toBe("第一句");
});

test("双行模式当前句在上、下一句在下，和主歌词顺序一致", async () => {
  await mountAndPushState(
    { lyrics: "[00:01.000]第一句\n[00:05.000]第二句\n[00:09.000]第三句" },
    undefined,
    { currentTime: 6 },
    { lineMode: "double" },
  );

  const rows = Array.from(container.querySelectorAll<HTMLElement>(".desktop-lyrics-row")).map(row =>
    row.textContent?.trim(),
  );
  expect(rows[0]).toContain("第二句");
  expect(rows[0]).not.toContain("第三句");
  expect(rows[1]).toContain("第三句");
});

test("缓存只有原文时桌面歌词走单飞补翻并写回缓存，开启译文后原文与译文副行同时显示", async () => {
  const translateMock = vi.fn(async (texts: string[]) => texts.map(t => `中:${t}`));
  await mountAndPushState({ lyrics: "[00:01.000]早い早い早い\n[00:05.000]追いつけないよ" }, translateMock);

  // 补翻与广播缓存刷新完成后译文已就绪，开启译文副行显示
  await act(async () => {
    await new Promise(r => setTimeout(r, 20));
  });
  expect(translateMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    mainSide.postMessage({
      from: "main",
      type: "settings",
      settings: { ...baseView, showTranslation: true },
    });
    await new Promise(r => setTimeout(r, 10));
  });

  expect(container.querySelector(".desktop-lyrics-text--fill")?.textContent).toBe("早い早い早い");
  expect(container.querySelector(".desktop-lyrics-translation .desktop-lyrics-text--fill")?.textContent).toBe(
    "中:早い早い早い",
  );
});
