import { CollectionType } from "@/common/constants/collection";
import { getAllFavMedia } from "@/common/utils/fav";
import { getUserVideoArchivesList } from "@/service/user-video-archives-list";

import { createSeriesPager } from "../series/pager";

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
  const load = createSeriesPager(seriesMid, Number(id), signal, "download");
  const result = await load(true);
  return result?.archives.map(({ bvid, title, pic }) => ({ bvid, title, cover: pic })) ?? [];
};
