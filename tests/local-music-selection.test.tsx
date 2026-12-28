import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import LocalMusicPage from "@/pages/local-music";

const session = vi.hoisted(() => ({
  settings: { localMusicDirs: ["first", "second"] },
  play: vi.fn(),
  add: vi.fn(),
}));

vi.mock("@/store/settings", () => ({
  useSettings: vi.fn((read: (settings: typeof session.settings) => unknown) => read(session.settings)),
}));
vi.mock("@/store/modal", () => ({ useModalStore: vi.fn(() => ({})) }));
vi.mock("@/store/play-list", () => ({
  usePlayList: Object.assign((select: (s: { list: never[] }) => unknown) => select({ list: [] }), {
    getState: () => ({ playList: session.play, addList: session.add }),
  }),
}));
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getTotalSize: () => count * 42,
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: index * 42 })),
  })),
}));
vi.mock("@/components/scroll-container", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@/components/empty", () => ({ default: () => null }));
vi.mock("@/pages/local-music/item", () => ({ default: ({ data }: { data: LocalMusicItem }) => <p>{data.title}</p> }));
vi.mock("@/components/icon-button", () => ({
  default: ({ tooltip, onPress }: { tooltip: string; onPress: () => void }) => (
    <button type="button" onClick={onPress}>
      {tooltip}
    </button>
  ),
}));
vi.mock("@/components/search-button", () => ({
  default: ({ onSearch }: { onSearch: (query: string) => void }) => (
    <input onInput={event => onSearch(event.currentTarget.value)} />
  ),
}));
vi.mock("@heroui/react", () => ({
  addToast: vi.fn(),
  SelectItem: () => null,
  Select: ({ onSelectionChange }: { onSelectionChange: (value: Set<string>) => void }) => (
    <button type="button" onClick={() => onSelectionChange(new Set(["second"]))}>
      第二个目录
    </button>
  ),
  Button: ({ children, onPress }: PropsWithChildren<{ onPress: () => void }>) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
}));

test("播放全部和添加列表使用同一组目录及搜索结果，空结果不播放整个曲库", async () => {
  const tracks = [
    { id: "A", title: "Blue", dir: "first", path: "first/Blue.flac" },
    { id: "B", title: "Blue live", dir: "second", path: "second/Blue live.flac" },
    { id: "C", title: "Yellow", dir: "second", path: "second/Yellow.flac" },
  ];
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", { scanLocalMusic: async () => tracks });
  const container = document.createElement("div");
  const root = createRoot(container);
  const find = (name: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === name);
  const search = (query: string) => {
    const input = container.querySelector("input")!;
    input.value = query;
    act(() => {
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  try {
    await act(async () => root.render(<LocalMusicPage />));
    act(() => find("第二个目录")!.click());
    act(() => find("播放全部")!.click());
    expect(session.play).toHaveBeenLastCalledWith([
      expect.objectContaining({ id: "B" }),
      expect.objectContaining({ id: "C" }),
    ]);
    search("BLUE");
    act(() => find("播放全部")!.click());
    act(() => find("添加到播放列表")!.click());
    expect(session.play).toHaveBeenLastCalledWith([expect.objectContaining({ id: "B" })]);
    expect(session.add).toHaveBeenLastCalledWith(session.play.mock.calls.at(-1)![0]);
    search("nothing");
    expect(find("播放全部")).toBeUndefined();
    expect(find("添加到播放列表")).toBeUndefined();
    expect(session.play).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
