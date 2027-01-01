import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { startDesktopLyricsController } from "@/common/utils/desktop-lyrics";
import SettingsPage from "@/pages/settings";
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

vi.mock("@/common/utils/mini-player", () => ({
  getMainStateSnapshot: () => ({ title: "测试歌", bvid: "BV1", cid: "1" }),
}));
vi.mock("@/store/app-update", () => ({
  // eslint-disable-next-line @eslint-react/hooks-extra/no-unnecessary-use-prefix
  useAppUpdateStore: (select: (s: { isUpdateAvailable: boolean; latestVersion: string }) => unknown) =>
    select({ isUpdateAvailable: false, latestVersion: "" }),
}));
vi.mock("@/components/scroll-container", () => ({
  default: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("@/components/font-select", () => ({ default: () => null }));
vi.mock("@/pages/settings/color-settings", () => ({ ColorItem: () => null }));
vi.mock("@/pages/settings/system-settings", () => ({ SystemSettingsTab: () => null }));
vi.mock("@/pages/settings/appearance-settings", () => ({ AppearanceSettingsTab: () => null }));
vi.mock("@/pages/settings/playback-settings", () => ({ PlaybackSettingsTab: () => null }));
vi.mock("@/pages/settings/menu-settings", () => ({ default: () => null }));
vi.mock("@/pages/settings/shortcut-settings", () => ({ default: () => null }));
vi.mock("@/pages/settings/proxy-settings", () => ({ default: () => null }));

vi.mock("@heroui/react", () => ({
  Form: ({ children }: PropsWithChildren) => <form onSubmit={e => e.preventDefault()}>{children}</form>,
  Tab: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Tabs: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Slider: ({ value, onChange, "aria-label": ariaLabel }: any) => (
    <input type="range" aria-label={ariaLabel} value={value} onChange={e => onChange(Number(e.target.value))} />
  ),
  Switch: ({ isSelected, onValueChange, "aria-label": ariaLabel }: any) => (
    <button
      type="button"
      role="switch"
      aria-label={ariaLabel}
      aria-checked={isSelected ? "true" : "false"}
      onClick={() => onValueChange(!isSelected)}
    />
  ),
}));

const electronMock = {
  getStore: vi.fn(async () => ({})),
  setStore: vi.fn(async () => {}),
  clearStore: vi.fn(async () => {}),
  getAppVersion: vi.fn(async () => "v4.0.0"),
  setDesktopLyricsVisible: vi.fn(),
  setDesktopLyricsLocked: vi.fn(),
  setDesktopLyricsWidth: vi.fn(),
};

let container: HTMLDivElement;
let root: Root | null = null;
let disposeController: (() => void) | null = null;
let lyricsSide: FakeBroadcastChannel;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
  FakeBroadcastChannel.instances.clear();
  for (const fn of Object.values(electronMock)) fn.mockClear();
  (globalThis as any).window.electron = electronMock;

  act(() => {
    useSettings.setState({
      ...defaultAppSettings,
      desktopLyricsEnabled: true,
      desktopLyricsLocked: false,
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
  disposeController?.();
  disposeController = null;
  container.remove();
  vi.unstubAllGlobals();
});

async function mountSettingsAndController() {
  root = createRoot(container);
  await act(async () => {
    root!.render(<SettingsPage />);
  });
  act(() => {
    disposeController = startDesktopLyricsController();
    // 触发一次开关变化确保主同步通道已建立
    useSettings.getState().update({ desktopLyricsEnabled: false });
    useSettings.getState().update({ desktopLyricsEnabled: true });
  });
  lyricsSide = new FakeBroadcastChannel("desktop-lyrics-sync-channel");
}

const switchByLabel = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

test("歌词条工具栏锁定命令会同步到设置页开关，设置页开关也能改回锁定状态", async () => {
  await mountSettingsAndController();
  const lockSwitch = switchByLabel("锁定桌面歌词");
  expect(lockSwitch.getAttribute("aria-checked")).toBe("false");

  const settingsPushed: boolean[] = [];
  lyricsSide.onmessage = ev => {
    if (ev.data?.type === "settings") settingsPushed.push(Boolean(ev.data.settings?.locked));
  };

  // 模拟歌词条点锁定按钮发来的命令
  act(() => {
    lyricsSide.postMessage({ from: "desktop-lyrics", data: { type: "toggleLock" } });
  });

  expect(useSettings.getState().desktopLyricsLocked).toBe(true);
  expect(lockSwitch.getAttribute("aria-checked")).toBe("true");
  expect(electronMock.setDesktopLyricsLocked).toHaveBeenLastCalledWith(true);
  expect(settingsPushed.at(-1)).toBe(true);

  // 在设置页点击开关取消锁定
  act(() => {
    lockSwitch.click();
  });

  expect(useSettings.getState().desktopLyricsLocked).toBe(false);
  expect(lockSwitch.getAttribute("aria-checked")).toBe("false");
  expect(electronMock.setDesktopLyricsLocked).toHaveBeenLastCalledWith(false);

  // 持久化不会陷入循环写盘
  await act(async () => {
    await new Promise(r => setTimeout(r, 30));
  });
  const writesAfterSettle = electronMock.setStore.mock.calls.length;
  await act(async () => {
    await new Promise(r => setTimeout(r, 30));
  });
  expect(electronMock.setStore.mock.calls.length).toBe(writesAfterSettle);
});

test("歌词条「译」命令与设置页译文开关共用同一持久化设置并双向同步", async () => {
  await mountSettingsAndController();
  const transSwitch = switchByLabel("桌面歌词显示译文");
  expect(transSwitch.getAttribute("aria-checked")).toBe("false");

  let lastShowTranslation: boolean | undefined;
  lyricsSide.onmessage = ev => {
    if (ev.data?.type === "settings") lastShowTranslation = ev.data.settings?.showTranslation;
  };

  act(() => {
    lyricsSide.postMessage({ from: "desktop-lyrics", data: { type: "toggleTranslation" } });
  });

  expect(useSettings.getState().desktopLyricsShowTranslation).toBe(true);
  expect(transSwitch.getAttribute("aria-checked")).toBe("true");
  expect(lastShowTranslation).toBe(true);

  act(() => {
    transSwitch.click();
  });

  expect(useSettings.getState().desktopLyricsShowTranslation).toBe(false);
  expect(transSwitch.getAttribute("aria-checked")).toBe("false");
  expect(lastShowTranslation).toBe(false);
});
