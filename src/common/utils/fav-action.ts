import type { BBPPlaylistPreview } from "@/service/bbp-types";

import { CollectionType } from "@/common/constants/collection";
import { bbpPlaylistPreview } from "@/service/bbp-playlist-preview";
import { postFavFolderFav } from "@/service/fav-folder-fav";
import { getFavFolderInfo, type FavFolderInfoData } from "@/service/fav-folder-info";
import { postFavFolderUnfav } from "@/service/fav-folder-unfav";
import { useBBPPlaylistStore } from "@/store/bbp-playlist";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useFavoritesStore } from "@/store/favorite";
import { useUser } from "@/store/user";

import type { FavFolderLinkTarget } from "./fav-link";

export type FavLinkPreview =
  | { source: "bilibili"; info: FavFolderInfoData }
  | { source: "bbplayer"; data: BBPPlaylistPreview };

export type CollectResult = "collected" | "already" | "removed";

export function isBiliLoggedIn(): boolean {
  return useUser.getState().user?.isLogin === true;
}

export function isBbpLoggedIn(): boolean {
  return Boolean(useBBPTokenStore.getState().token);
}

/** 解析链接对应的收藏夹/歌单信息 */
export async function previewFavLink(target: FavFolderLinkTarget): Promise<FavLinkPreview> {
  if (target.source === "bbplayer") {
    const data = await bbpPlaylistPreview({ id: target.playlistId });
    return { source: "bbplayer", data };
  }

  const res = await getFavFolderInfo({ media_id: target.mediaId });
  if (res.code === 0 && res.data) {
    return { source: "bilibili", info: res.data };
  }

  // 部分用户会把完整 mlid 填进 fid 参数，解析失败时再按原始 fid 尝试一次
  const rawFid = target.fid && target.fid !== target.mediaId ? target.fid : undefined;
  if (rawFid) {
    const fallback = await getFavFolderInfo({ media_id: rawFid });
    if (fallback.code === 0 && fallback.data) {
      return { source: "bilibili", info: fallback.data };
    }
  }

  throw new Error(res.message && res.message !== "0" ? res.message : "收藏夹不存在或无权访问");
}

/** 收藏 B 站收藏夹，已收藏时返回 already */
export async function collectBiliFavFolder(info: FavFolderInfoData): Promise<CollectResult> {
  if (!isBiliLoggedIn()) {
    throw new Error("请先登录 B 站账号");
  }
  if (info.fav_state === 1) {
    return "already";
  }

  const res = await postFavFolderFav({ media_id: info.id, platform: "web" });
  if (res.code !== 0) {
    throw new Error(res.message || "收藏失败");
  }

  useFavoritesStore.getState().addCollectedFavorite({
    id: info.id,
    title: info.title || "未命名收藏夹",
    cover: info.cover,
    type: CollectionType.Favorite,
    mid: info.upper?.mid,
    source: "bilibili",
  });
  return "collected";
}

/** 取消收藏 B 站收藏夹 */
export async function unfavoriteBiliFavFolder(info: FavFolderInfoData): Promise<CollectResult> {
  if (!isBiliLoggedIn()) {
    throw new Error("请先登录 B 站账号");
  }
  if (info.fav_state !== 1) {
    return "already";
  }

  const res = await postFavFolderUnfav({ media_id: info.id, platform: "web" });
  if (res.code !== 0) {
    throw new Error(res.message || "取消收藏失败");
  }

  useFavoritesStore.getState().rmCollectedFavorite(`bili:${info.id}`);
  return "removed";
}

/** 订阅 BBPlayer 歌单，已订阅时返回 already */
export async function subscribeBbpPlaylist(data: BBPPlaylistPreview): Promise<CollectResult> {
  if (!isBbpLoggedIn()) {
    throw new Error("请先登录 BBPlayer 账号");
  }

  const playlistId = data.playlist.id;
  if (useBBPPlaylistStore.getState().playlists.some(item => item.id === playlistId)) {
    return "already";
  }

  await useBBPPlaylistStore.getState().subscribePlaylist(playlistId);
  await useFavoritesStore.getState().updateCollectedFavorites(useUser.getState().user?.mid ?? "");
  return "collected";
}
