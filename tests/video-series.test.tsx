import { act, type PropsWithChildren, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { Media } from "@/service/user-video-archives-list";

import Series from "@/pages/video-collection/series";

const mocks = vi.hoisted(() => ({
  params: { id: "42" },
  displayMode: "list",
  archives: vi.fn(),
  player: {
    play: vi.fn(),
    playList: vi.fn(),
    addList: vi.fn(),
    list: [{ id: "current", title: "原曲" }],
    playId: "current",
  },
  toast: vi.fn(),
}));

vi.mock("react-router", () => ({ useParams: vi.fn(() => mocks.params) }));
vi.mock("@/service/series-info", () => ({
  getSeriesInfo: async ({ series_id }: { series_id: number }) => ({
    code: 0,
    data: { meta: { mid: 17, series_id, total: 32 } },
  }),
}));
vi.mock("@/service/series-archives", () => ({ getSeriesArchives: mocks.archives }));
vi.mock("@/store/play-list", () => ({
  usePlayList: Object.assign((select: (state: typeof mocks.player) => unknown) => select(mocks.player), {
    getState: () => mocks.player,
  }),
}));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => mocks.displayMode) }));
vi.mock("@/store/user", () => ({ useUser: vi.fn(() => null) }));
vi.mock("@/store/modal", () => ({ useModalStore: vi.fn() }));
vi.mock("@heroui/react", () => ({ addToast: mocks.toast, Spinner: () => "加载中" }));
vi.mock("@/components/scroll-container", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@/pages/video-collection/header", () => ({ default: () => null }));
vi.mock("@/pages/video-collection/collections/menu", () => ({ getContextMenus: () => [] }));
vi.mock("@/common/utils/time", () => ({ formatSecondsToDate: () => "" }));
vi.mock("@/components/empty", () => ({ default: () => "空" }));
vi.mock("@/components/music-list-item/header", () => ({ default: () => null }));
vi.mock("@/components/music-list-item", () => ({
  default: ({ title, onPress }: { title: string; onPress: () => void }) => (
    <button type="button" id={title} onClick={onPress}>
      {title}
    </button>
  ),
}));
vi.mock("@/components/music-card", () => import("@/components/music-list-item"));
vi.mock("@/components/virtual-page-list", () => ({
  default: ({
    items,
    renderItem,
    onLoadMore,
  }: {
    items: Media[];
    renderItem: (item: Media, index: number) => ReactNode;
    onLoadMore: () => void;
  }) => (
    <>
      {items.map(renderItem)}
      <button type="button" id="more" onClick={() => onLoadMore()} />
    </>
  ),
}));
vi.mock("@/components/virtual-grid-page-list", () => import("@/components/virtual-page-list"));
vi.mock("@/pages/video-collection/operation", () => ({
  default: ({ onPlayAll, onAddToPlayList, onKeywordSearch, onOrderChange }) => (
    <>
      <button type="button" id="play" onClick={onPlayAll} />
      <button type="button" id="add" onClick={onAddToPlayList} />
      <button type="button" id="search" onClick={() => onKeywordSearch("LIVE")} />
      <button type="button" id="empty" onClick={() => onKeywordSearch("missing")} />
      <button type="button" id="popular" onClick={() => onOrderChange("play")} />
    </>
  ),
}));

const page = (num: number, total = 32) => ({
  code: 0,
  data: {
    page: { num, total, size: 30 },
    archives: Array.from({ length: Math.min(30, total - (num - 1) * 30) }, (_, i) => {
      const id = (num - 1) * 30 + i + 1;
      return { aid: id, bvid: "BV" + id, title: (id > 30 ? "live" : "song") + id, pubdate: -id, stat: { view: id } };
    }),
  },
});

let root: Root;
let container: HTMLDivElement;
const render = () => act(async () => root.render(<Series />));
const click = (id: string) => act(async () => container.querySelector<HTMLButtonElement>("#" + id)!.click());

beforeEach(() => {
  mocks.params.id = "42";
  mocks.displayMode = "list";
  mocks.player.playId = "current";
  mocks.player.list = [{ id: "current", title: "原曲" }];
  mocks.archives.mockImplementation(async ({ pn }) => page(pn));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

test("系列初始按需加载，播放全部与追加使用完整列表并复用已加载页", async () => {
  await render();
  expect(mocks.archives).toHaveBeenCalledTimes(1);
  await click("play");
  const items = mocks.player.playList.mock.calls[0][0];
  expect(items).toHaveLength(32);
  expect(items[31]).toMatchObject({ type: "mv", bvid: "BV32", ownerMid: 17 });
  await click("add");
  expect(mocks.player.addList).toHaveBeenCalledWith(items);
  expect(mocks.archives).toHaveBeenCalledTimes(2);
  expect(mocks.archives).toHaveBeenLastCalledWith({ mid: 17, series_id: 42, pn: 2, ps: 30, sort: "desc" });
});

test("按播放量排序取完三页，自动补全曲目元数据不应取消排队操作", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  mocks.archives.mockImplementation(async ({ pn }) => (pn === 3 ? pending.promise : page(pn, 62)));
  await render();
  await click("popular");
  await click("play");
  expect(mocks.player.playList).not.toHaveBeenCalled();
  mocks.player.list = [{ id: "current", title: "解析后的标题" }];
  await act(async () => pending.resolve(page(3, 62)));
  expect(mocks.archives.mock.calls.map(([params]) => params.pn)).toEqual([1, 2, 3]);
  const items = mocks.player.playList.mock.calls[0][0];
  expect(items).toHaveLength(62);
  expect(items[0].bvid).toBe("BV62");
  expect(items[61].bvid).toBe("BV1");
});

test("仅后页命中的关键词也能搜到，播放和追加按全部搜索结果排序，空结果不改队列", async () => {
  await render();
  await click("search");
  expect(container.textContent).toBe("live31live32");
  await click("popular");
  await click("play");
  await click("add");
  const items = [expect.objectContaining({ bvid: "BV32" }), expect.objectContaining({ bvid: "BV31" })];
  expect(mocks.player.playList).toHaveBeenCalledWith(items);
  expect(mocks.player.addList).toHaveBeenCalledWith(items);
  await click("empty");
  await click("play");
  await click("add");
  expect(mocks.player.playList).toHaveBeenCalledTimes(1);
  expect(mocks.player.addList).toHaveBeenCalledTimes(1);
});

test("滚动、搜索和连续点击追加共用同一页请求，完成前不提交部分结果", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  await render();
  mocks.archives.mockReturnValueOnce(pending.promise);
  await click("more");
  await click("search");
  await click("add");
  await click("add");
  expect(mocks.archives).toHaveBeenCalledTimes(2);
  expect(container.textContent).toBe("加载中");
  await act(async () => pending.resolve(page(2)));
  expect(mocks.player.addList).toHaveBeenCalledTimes(1);
  expect(mocks.player.addList.mock.calls[0][0]).toHaveLength(2);
});

test("后页出错不播放残缺列表，再次操作可重试", async () => {
  await render();
  mocks.archives.mockResolvedValueOnce({ code: -1 });
  await click("play");
  expect(mocks.player.playList).not.toHaveBeenCalled();
  await click("play");
  expect(mocks.player.playList.mock.calls[0][0]).toHaveLength(32);
});

test.each(["list", "card"])("%s 点单曲等待详情时，先前的播放全部不能抢先覆盖队列", async mode => {
  mocks.displayMode = mode;
  const secondPage = Promise.withResolvers<ReturnType<typeof page>>();
  const pendingTrack = Promise.withResolvers<void>();
  await render();
  mocks.archives.mockReturnValueOnce(secondPage.promise);
  mocks.player.play.mockReturnValueOnce(pendingTrack.promise);
  await click("play");
  await click("song1");
  expect(mocks.player.play).toHaveBeenCalledWith(expect.objectContaining({ bvid: "BV1" }));
  await act(async () => secondPage.resolve(page(2)));
  expect(mocks.player.playList).not.toHaveBeenCalled();
  await act(async () => pendingTrack.resolve());
});

test.each(["route", "keyword", "track"])("后页返回前切换 %s，旧操作不能覆盖新选择", async change => {
  const pending = Promise.withResolvers<ReturnType<typeof page>>();
  await render();
  mocks.archives.mockReturnValueOnce(pending.promise);
  await click("play");
  if (change === "route") {
    mocks.params.id = "43";
    await render();
  } else if (change === "keyword") {
    await click("search");
  } else {
    mocks.player.playId = "new";
  }
  await act(async () => pending.resolve(page(2)));
  expect(mocks.player.playList).not.toHaveBeenCalled();
  if (change === "route") expect(container.textContent).not.toContain("live31");
});
