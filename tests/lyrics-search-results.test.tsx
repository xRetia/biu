import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import KugouTab from "@/components/lyrics-search-modal/kugou-tab";
import NeteaseTab from "@/components/lyrics-search-modal/netease-tab";
import QQMusicTab from "@/components/lyrics-search-modal/qqmusic-tab";

vi.mock("@/components/scroll-container", () => ({ default: "div" }));

const onAdoptLyrics = vi.fn(async () => true);
let host: HTMLDivElement;
let root: Root;

const mount = (tab: ReactElement) => act(async () => root.render(tab));
const titleCell = (title: string) =>
  Array.from(host.querySelectorAll("td")).find(cell => cell.textContent?.includes(title))!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test("网易云搜索结果只给逐字歌词打标签，预览采用同一份歌词", async () => {
  const wordLyrics = Promise.withResolvers<GetLyricsByNeteaseResponse>();
  const getNeteaseLyrics = vi.fn(async ({ id }: { id: number }) => {
    if (id === 1) return wordLyrics.promise;
    if (id === 2) return { lrc: { lyric: "[00:01.00]雨后散步" } };
    throw new Error("请求失败");
  });
  vi.stubGlobal("electron", { getNeteaseLyrics });
  const songs = [
    { id: 1, name: "雨停" },
    { id: 2, name: "散步" },
    { id: 3, name: "回家" },
  ];
  await mount(<NeteaseTab songs={songs} loading={false} onAdoptLyrics={onAdoptLyrics} />);

  expect(titleCell("雨停")).toHaveTextContent(/^雨停$/);
  expect(titleCell("散步")).toHaveTextContent(/^散步$/);
  expect(titleCell("回家")).toHaveTextContent(/^回家$/);

  await act(async () => {
    wordLyrics.resolve({ yrc: { lyric: "[1000,800](1000,400,0)雨(1400,400,0)停" } });
  });
  const badge = titleCell("雨停").querySelector("span + span");
  expect(badge).toHaveTextContent(/^逐字$/);
  expect(badge).toHaveClass("rounded-full", "bg-primary", "text-primary-foreground");
  expect(titleCell("散步")).toHaveTextContent(/^散步$/);
  expect(titleCell("散步").querySelector("span + span")).toBeNull();
  expect(titleCell("回家")).toHaveTextContent(/^回家$/);
  expect(titleCell("回家").querySelector("span + span")).toBeNull();

  await act(async () => titleCell("雨停").closest("tr")!.click());
  const adopt = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "采用歌词");
  expect(adopt).toBeDefined();
  await act(async () => adopt!.click());
  expect(onAdoptLyrics).toHaveBeenCalledWith("[00:01.000]<00:01.000>雨<00:01.400><00:01.400>停<00:01.800>", "");
  expect(getNeteaseLyrics.mock.calls.filter(([params]) => params.id === 1)).toHaveLength(1);
});

test("酷狗与 QQ 音乐按实际歌词标记类型", async () => {
  vi.stubGlobal("electron", {
    getKugouLyrics: async () => ({ krc: "[1000,800]<0,400,0>雨<400,400,0>停" }),
    getQQMusicLyrics: async () => ({ lyric: "[00:01.00]雨后散步" }),
  });
  await mount(
    <KugouTab songs={[{ FileHash: "one", SongName: "雨停" }]} loading={false} onAdoptLyrics={onAdoptLyrics} />,
  );
  expect(titleCell("雨停")).toHaveTextContent(/^雨停逐字$/);

  await mount(<QQMusicTab songs={[{ mid: "two", title: "散步" }]} loading={false} onAdoptLyrics={onAdoptLyrics} />);
  expect(titleCell("散步")).toHaveTextContent(/^散步$/);
  expect(titleCell("散步").querySelector("span + span")).toBeNull();
});
