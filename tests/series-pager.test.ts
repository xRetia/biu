import { expect, test, vi } from "vitest";

import { CollectionType } from "@/common/constants/collection";
import { loadDownloadMedia } from "@/pages/video-collection/download-select-modal/load-media";
import { createSeriesPager } from "@/pages/video-collection/series/pager";

const fetchPage = vi.hoisted(() => vi.fn());
vi.mock("@/service/series-archives", () => ({ getSeriesArchives: fetchPage }));
vi.mock("@/service/user-video-archives-list", () => ({ getUserVideoArchivesList: vi.fn() }));
vi.mock("@/common/utils/fav", () => ({ getAllFavMedia: vi.fn() }));

const video = (id: number) => ({ bvid: "BV" + id, title: "曲目" + id });
const page = (num: number, total: number, archives: unknown[]) => ({
  code: 0,
  data: { page: { num, total, size: 2 }, archives },
});
const pager = (signal = new AbortController().signal) => createSeriesPager(17, 42, signal);
const pages = () => fetchPage.mock.calls.map(([params]) => params.pn);

test("浏览按原始条数结束翻页，页内和跨页重复的视频仅保留首次出现的条目", async () => {
  fetchPage
    .mockResolvedValueOnce(page(1, 4, [video(1), video(1)]))
    .mockResolvedValueOnce(page(2, 4, [{ ...video(1), title: "重复" }, video(2)]));
  const load = pager();
  expect(await load()).toEqual({ archives: [video(1)], total: 4, hasMore: true });
  const result = await load(true);
  expect(result).toEqual({ archives: [video(1), video(2)], total: 4, hasMore: false });
  expect(await load()).toEqual(result);
  expect(pages()).toEqual([1, 2]);
});

test("跨页重叠使原始条数超过总数时，浏览保留末页中的有效记录", async () => {
  fetchPage
    .mockResolvedValueOnce(page(1, 3, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 3, [video(2), video(3)]));
  expect(await pager()(true)).toEqual({ archives: [video(1), video(2), video(3)], total: 3, hasMore: false });
  expect(pages()).toEqual([1, 2]);
});

test("连续整页无有效内容且总数异常大时，不会一直自动翻页", async () => {
  fetchPage.mockImplementation(({ pn }) => {
    if (pn > 10) throw new Error("自动翻页次数过多");
    return page(pn, Number.MAX_SAFE_INTEGER, [null, null]);
  });
  await expect(pager()(true)).rejects.toThrow("系列列表不完整");
  expect(fetchPage).toHaveBeenCalledTimes(10);
});

test("首屏和滚动都跳过整页坏数据，坏标题不会遮掉后面同一视频的有效记录", async () => {
  fetchPage
    .mockResolvedValueOnce(page(1, 9, [null, { ...video(1), bvid: 42 }]))
    .mockResolvedValueOnce(page(2, 9, [{ ...video(1), title: null }, video(1)]))
    .mockResolvedValueOnce(page(3, 9, [video(1), { ...video(2), bvid: " " }]))
    .mockResolvedValueOnce(page(4, 9, [{ ...video(2), title: {} }, video(2)]))
    .mockResolvedValueOnce(page(5, 9, [{ title: "缺少编号" }]));
  const load = pager();
  expect(await load()).toEqual({ archives: [video(1)], total: 9, hasMore: true });
  expect(pages()).toEqual([1, 2]);
  expect(await load()).toEqual({ archives: [video(1), video(2)], total: 9, hasMore: true });
  expect(await load()).toEqual({ archives: [video(1), video(2)], total: 9, hasMore: false });
  expect(pages()).toEqual([1, 2, 3, 4, 5]);
});

test("总数变化时滚动和全量请求共用一次重抓，恢复到原本请求的页后才返回", async () => {
  const retry = Promise.withResolvers<ReturnType<typeof page>>();
  fetchPage
    .mockResolvedValueOnce(page(1, 5, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 5, [video(3), video(4)]))
    .mockResolvedValueOnce(page(3, 7, [video(5), video(6)]))
    .mockReturnValueOnce(retry.promise)
    .mockResolvedValueOnce(page(2, 7, [video(13), video(14)]))
    .mockResolvedValueOnce(page(3, 7, [video(15), video(16)]))
    .mockResolvedValueOnce(page(4, 7, [video(17)]));
  const load = pager();
  await load();
  await load();
  const scroll = load();
  await Promise.resolve();
  expect(pages()).toEqual([1, 2, 3, 1]);
  const all = load(true);
  retry.resolve(page(1, 7, [video(11), video(12)]));
  const archives = [11, 12, 13, 14, 15, 16].map(video);
  expect(await Promise.all([scroll, all])).toEqual([
    { archives, total: 7, hasMore: true },
    { archives: [...archives, video(17)], total: 7, hasMore: false },
  ]);
  expect(pages()).toEqual([1, 2, 3, 1, 2, 3, 4]);
});

test("系列缩短后重抓只返回新版数据，不强求旧页码", async () => {
  fetchPage
    .mockResolvedValueOnce(page(1, 3, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 1, []))
    .mockResolvedValueOnce(page(1, 1, [video(3)]));
  expect(await pager()(true)).toEqual({ archives: [video(3)], total: 1, hasMore: false });
  expect(pages()).toEqual([1, 2, 1]);
});

test("全量加载中切回浏览共享同一次结果，后续失败不能先返回半份列表", async () => {
  const delayed = Promise.withResolvers<ReturnType<typeof page>>();
  fetchPage
    .mockResolvedValueOnce(page(1, 6, [video(1), video(2)]))
    .mockReturnValueOnce(delayed.promise)
    .mockResolvedValueOnce(page(3, 6, []));
  const load = pager();
  await load();
  const full = load(true);
  const browsing = load();
  delayed.resolve(page(2, 6, [video(3), video(4)]));
  const results = await Promise.allSettled([full, browsing]);
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(pages()).toEqual([1, 2, 3]);
});

test("同一页未完成校验时，新请求不会读到未通过校验的数据", async () => {
  fetchPage.mockResolvedValueOnce(page(1, 1, [video(1), video(2)]));
  const load = pager();
  const first = load();
  await Promise.resolve();
  const results = await Promise.allSettled([first, load(true)]);
  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  expect(pages()).toEqual([1]);
});

test("重抓后总数再次变化会停止，手动重试从第一页重新开始", async () => {
  fetchPage
    .mockResolvedValueOnce(page(1, 3, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 5, [video(3), video(4)]))
    .mockResolvedValueOnce(page(1, 5, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 5, [video(3), video(4)]))
    .mockResolvedValueOnce(page(3, 6, [video(5), video(6)]))
    .mockResolvedValueOnce(page(1, 1, [video(7)]));
  const load = pager();
  await expect(load(true)).rejects.toThrow("系列内容已变化");
  expect(pages()).toEqual([1, 2, 1, 2, 3]);
  expect(await load()).toEqual({ archives: [video(7)], total: 1, hasMore: false });
});

test("重抓中取消会终止所有等待者，不请求后页", async () => {
  const controller = new AbortController();
  fetchPage
    .mockResolvedValueOnce(page(1, 3, [video(1), video(2)]))
    .mockResolvedValueOnce(page(2, 4, [video(3), video(4)]))
    .mockImplementationOnce(async () => {
      controller.abort();
      return page(1, 4, [video(1), video(2)]);
    });
  const load = pager(controller.signal);
  await load();
  expect(await Promise.all([load(), load(true)])).toEqual([undefined, undefined]);
  expect(pages()).toEqual([1, 2, 1]);
});

test("提前空页不继续请求，重试后正常空系列可结束", async () => {
  fetchPage.mockResolvedValueOnce(page(1, 10, [])).mockResolvedValueOnce(page(1, 0, []));
  const load = pager();
  await expect(load(true)).rejects.toThrow("系列列表不完整");
  expect(await load()).toEqual({ archives: [], total: 0, hasMore: false });
  expect(pages()).toEqual([1, 1]);
});

test.each([page(2, 3, [video(2)]), page(2, 3, [{ title: "无编号" }]), page(2, 4, [video(3), video(4)])])(
  "下载遇到重复、缺项或总数变化直接失败，不自动重抓 %#",
  async response => {
    fetchPage.mockResolvedValueOnce(page(1, 3, [video(1), video(2)])).mockResolvedValueOnce(response);
    const source = { type: CollectionType.VideoSeries, id: "42", seriesMid: 17, outputFileType: "audio" } as const;
    await expect(loadDownloadMedia(source, new AbortController().signal)).rejects.toThrow("系列内容已变化");
    expect(pages()).toEqual([1, 2]);
  },
);
