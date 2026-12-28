import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import Lyrics from "@/components/lyrics";
import { getLyricsAuto } from "@/components/lyrics/get-lyrics";

const mocks = vi.hoisted(() => ({
  track: { id: "fixture", source: "local", title: "Fixture" },
  choose: vi.fn(),
  toast: vi.fn(),
}));

vi.mock("@/store/play-list", () => {
  const state = { playId: mocks.track.id, getPlayItem: () => mocks.track };
  return { usePlayList: Object.assign((read: (s: typeof state) => unknown) => read(state), { getState: () => state }) };
});
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => false) }));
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
