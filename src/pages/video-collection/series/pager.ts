import { getSeriesArchives, type SeriesArchive } from "@/service/series-archives";

const MAX_SERIES_PAGES = 1_000;
const MAX_FILTERED_PAGES = 10;

/** 同一系列的滚动、搜索和批量操作共用已校验的分页及在途请求。 */
export function createSeriesPager(
  mid: number,
  seriesId: number,
  signal: AbortSignal,
  mode: "browse" | "download" = "browse",
) {
  const videos: SeriesArchive[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let received = 0;
  let pn = 1;
  let restarted = false;
  let pending: Promise<void> | undefined;

  const hasMore = () => total === undefined || received < total;
  const reset = () => {
    videos.length = 0;
    seen.clear();
    total = undefined;
    received = 0;
    pn = 1;
  };

  const next = async () => {
    const targetPage = pn;
    const previousLength = videos.length;
    let filteredPages = 0;
    while (!signal.aborted && hasMore()) {
      if (pn > MAX_SERIES_PAGES || filteredPages >= MAX_FILTERED_PAGES) throw new Error("系列列表不完整");
      const res = await getSeriesArchives({ mid, series_id: seriesId, sort: "desc", pn, ps: 30 });
      if (signal.aborted) return;
      const { page, archives } = res.data ?? {};
      if (
        res.code !== 0 ||
        page?.num !== pn ||
        !Number.isSafeInteger(page.total) ||
        page.total < 0 ||
        !Array.isArray(archives)
      ) {
        throw new Error("系列加载失败");
      }
      if (total !== undefined && total !== page.total) {
        if (mode === "download" || restarted) throw new Error("系列内容已变化");
        // 新旧分页不能拼在一起。浏览时允许从头恢复一次，重抓也由同一在途请求共享。
        restarted = true;
        filteredPages = 0;
        reset();
        continue;
      }
      total = page.total;
      // 接口总数可能包含重复或失效的条目。按原始条数翻页，仅用有效条数校验是否超出总数。
      received += archives.length;
      const before = videos.length;
      for (const video of archives) {
        if (
          typeof video?.bvid !== "string" ||
          !video.bvid ||
          /\s/.test(video.bvid) ||
          seen.has(video.bvid) ||
          typeof video.title !== "string" ||
          !video.title.trim()
        ) {
          if (mode === "download") throw new Error("系列内容已变化");
          continue;
        }
        seen.add(video.bvid);
        videos.push(video);
      }
      if (videos.length > total || (!archives.length && received < total)) throw new Error("系列列表不完整");
      filteredPages = videos.length === before ? filteredPages + 1 : 0;
      pn++;
      // 恢复原请求的页深度，整页被过滤时继续翻页，避免列表没有新行触发滚动。
      if (pn > targetPage && videos.length > previousLength) return;
    }
  };

  const collect = async (all: boolean) => {
    // 先等在途页完成校验，不能在该页抛错、尚未重置时读到半成品。
    while (!signal.aborted && (pending || hasMore())) {
      pending ??= next()
        .catch(error => {
          reset();
          restarted = false;
          if (signal.aborted) return;
          throw error;
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
      if (!all) break;
    }
    if (signal.aborted) return;
    return { archives: videos.slice(), total: total ?? 0, hasMore: hasMore() };
  };

  // 搜索或批量操作已经在补全时，稍后的滚动也应观察同一次成功或失败。
  let full: ReturnType<typeof collect> | undefined;
  return (all = false) => {
    if (full) return full;
    if (!all) return collect(false);
    full = collect(true).finally(() => {
      full = undefined;
    });
    return full;
  };
}
