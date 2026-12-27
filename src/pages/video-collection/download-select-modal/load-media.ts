import { CollectionType } from "@/common/constants/collection";
import { getAllFavMedia } from "@/common/utils/fav";
import { getSeriesArchives } from "@/service/series-archives";
import { getUserVideoArchivesList } from "@/service/user-video-archives-list";

interface DownloadSource {
  id: string;
  type: CollectionType;
  outputFileType: MediaDownloadOutputFileType;
  seriesMid?: number;
}

type DownloadMedia = Pick<MediaDownloadInfo, "bvid" | "sid" | "title" | "cover">;

export const loadDownloadMedia = async (
  { id, type, outputFileType, seriesMid }: DownloadSource,
  signal: AbortSignal,
): Promise<DownloadMedia[]> => {
  if (!id) throw new Error("缺少列表编号");

  if (type === CollectionType.Favorite) {
    const favorites = await getAllFavMedia({ id });
    return favorites
      .filter(item => outputFileType === "audio" || item.type === "mv")
      .map(({ bvid, sid, title, cover }) => ({ bvid, sid, title, cover }));
  }

  if (type === CollectionType.VideoCollections) {
    const res = await getUserVideoArchivesList({ season_id: Number(id) });
    if (res.code !== 0 || !Array.isArray(res.data?.medias)) throw new Error("合集加载失败");
    return res.data.medias.map(({ bvid, title, cover }) => ({ bvid, title, cover }));
  }

  if (type !== CollectionType.VideoSeries || !seriesMid) throw new Error("缺少系列信息");

  // 系列和合集的编号可能相同。必须按系列作者和系列编号逐页取全，失败时不提交残缺列表。
  const videos: DownloadMedia[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  for (let pn = 1; ; pn++) {
    if (signal.aborted) return [];
    const res = await getSeriesArchives({ mid: seriesMid, series_id: Number(id), sort: "desc", pn, ps: 30 });
    if (signal.aborted) return [];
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
    for (const { bvid, title, pic } of archives) {
      if (!bvid || seen.has(bvid)) throw new Error("系列内容已变化");
      seen.add(bvid);
      videos.push({ bvid, title, cover: pic });
    }
    if (videos.length === total) return videos;
    if (!archives.length || videos.length > total) throw new Error("系列列表不完整");
  }
};
