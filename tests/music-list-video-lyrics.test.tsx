import { act, type PropsWithChildren, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { ContextMenuItem } from "@/components/context-menu";

import MusicListItem from "@/components/music-list-item";

const { extractListLyrics, toast } = vi.hoisted(() => ({ extractListLyrics: vi.fn(), toast: vi.fn() }));
vi.mock("@/components/lyrics/video/from-list", () => ({ extractListLyrics }));
vi.mock("@/components/image", () => ({ default: () => null }));
vi.mock("react-router", () => ({ useNavigate: vi.fn(() => vi.fn()) }));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => "compact") }));
vi.mock("@/store/play-list", () => ({
  usePlayList: vi.fn((select: (state: unknown) => unknown) =>
    select({ playId: "now", list: [{ id: "now", type: "mv", bvid: "BVplaying" }] }),
  ),
  isSame: () => false,
}));

// 保留真实的右键和三点菜单，只替换 HeroUI 的浮层定位和 Listbox 事件。
vi.mock("@heroui/react", () => ({
  addToast: toast,
  Button: ({ children, as, onDoubleClick }: PropsWithChildren<{ as?: string; onDoubleClick?: () => void }>) =>
    as === "div" ? <div onDoubleClick={onDoubleClick}>{children}</div> : <button type="button">{children}</button>,
  Popover: ({
    children,
    isOpen,
    onOpenChange,
  }: {
    children: ReactElement[];
    isOpen: boolean;
    onOpenChange: (value: boolean) => void;
  }) => (isOpen ? children[1] : <div onClick={() => onOpenChange(true)}>{children[0]}</div>),
  PopoverTrigger: ({ children }: PropsWithChildren) => children,
  PopoverContent: ({ children }: PropsWithChildren) => children,
  ListboxItem: ({ children }: PropsWithChildren) => children,
  Listbox: ({ children, onAction }: { children: ReactElement[]; onAction: (key: string) => void }) => (
    <div role="listbox">
      {children.map(item => (
        <button key={item.key} type="button" onClick={() => onAction(String(item.key))}>
          {item}
        </button>
      ))}
    </div>
  ),
}));

const onPress = vi.fn();
const onMenuAction = vi.fn();
let root: Root;
let host: HTMLDivElement;
let menus: ContextMenuItem[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", { videoLyrics: {} });
  host = document.createElement("div");
  root = createRoot(host);
  menus = [
    { key: "play-next", label: "下一首播放" },
    { key: "download-video", label: "下载视频" },
  ];
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function openRow(entry: "右键" | "三点", type: "audio" | "mv", bvid?: string) {
  act(() =>
    root.render(
      <MusicListItem
        title="列表曲目"
        type={type}
        bvid={bvid}
        menus={menus}
        onPress={onPress}
        onMenuAction={onMenuAction}
      />,
    ),
  );
  act(() => {
    if (entry === "三点") host.querySelector("button")!.click();
    else host.firstElementChild!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
  });
  return Array.from(host.querySelectorAll<HTMLButtonElement>('[role="listbox"] button'));
}

test.each(["右键", "三点"] as const)("%s菜单提取所点视频，不触发播放或原页面动作", async entry => {
  const buttons = openRow(entry, "mv", "BVselected");
  expect(buttons.map(button => button.textContent)).toEqual(["下一首播放", "一键提取歌词", "下载视频"]);
  expect(menus).toHaveLength(2);
  expect(extractListLyrics).not.toHaveBeenCalled();
  act(() => buttons[1].click());
  expect(host.querySelector('[role="listbox"]')).toBeNull();
  await vi.waitFor(() => expect(extractListLyrics).toHaveBeenCalledWith("BVselected"));
  expect(extractListLyrics).toHaveBeenCalledOnce();
  expect(onPress).not.toHaveBeenCalled();
  expect(onMenuAction).not.toHaveBeenCalled();
});

test.each(["无视频能力", "音频", "缺少 BV 号", "不可播放"])("%s时不显示提取，原有操作仍可用", reason => {
  if (reason === "无视频能力") vi.stubGlobal("electron", {});
  if (reason === "不可播放") menus[1].hidden = true;
  const buttons = openRow(
    "三点",
    reason === "音频" ? "audio" : "mv",
    reason === "缺少 BV 号" ? undefined : "BVselected",
  );
  expect(buttons.some(button => button.textContent === "一键提取歌词")).toBe(false);
  act(() => buttons[0].click());
  expect(onMenuAction).toHaveBeenCalledWith("play-next");
  expect(extractListLyrics).not.toHaveBeenCalled();
});

test("提取失败时提示并保持当前播放", async () => {
  extractListLyrics.mockRejectedValueOnce(new Error("failed"));
  const buttons = openRow("右键", "mv", "BVselected");
  act(() => buttons[1].click());
  await vi.waitFor(() => expect(toast).toHaveBeenCalledWith(expect.objectContaining({ color: "danger" })));
  expect(onPress).not.toHaveBeenCalled();
  expect(onMenuAction).not.toHaveBeenCalled();
});
