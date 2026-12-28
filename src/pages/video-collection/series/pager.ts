import { getSeriesArchives, type SeriesArchive } from "@/service/series-archives";

/** 同一系列的滚动、搜索和批量操作共用已校验的分页及在途请求。 */
export function createSeriesPager(mid: number, seriesId: number, signal: AbortSignal) {
  const videos: SeriesArchive[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  let pn = 1;
  let pending: Promise<void> | undefined;

  const next = async () => {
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
    total ??= page.total;
    if (total !== page.total) throw new Error("系列内容已变化");
    for (const video of archives) {
      if (!video.bvid || seen.has(video.bvid)) throw new Error("系列内容已变化");
      seen.add(video.bvid);
      videos.push(video);
    }
    if (videos.length > total || (!archives.length && videos.length !== total)) {
      throw new Error("系列列表不完整");
    }
    pn++;
  };

  return async (all = false) => {
    while (!signal.aborted && videos.length !== total) {
      pending ??= next()
        .catch(error => {
          // 页码、总数或内容变化后，从第一页重试，避免混用两个版本。
          videos.length = 0;
          seen.clear();
          total = undefined;
          pn = 1;
          throw error;
        })
        .finally(() => {
          pending = undefined;
        });
      await pending;
      if (!all) break;
    }
    if (signal.aborted) return;
    return { archives: videos.slice(), total: total ?? 0 };
  };
}
