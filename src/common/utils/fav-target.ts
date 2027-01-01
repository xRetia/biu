import type { PlayData } from "@/store/play-list";

import { getWebInterfaceView } from "@/service/web-interface-view";

export interface FavoriteTarget {
  rid: string;
  type: 2 | 12;
}

/**
 * 解析收藏弹窗所需的 B 站资源 id：视频优先用队列里的 aid，缺失时按 bvid 反查；
 * 本地音频没有 sid，直接抛错由调用方提示，避免打开一个空收藏弹窗静默失败。
 */
export async function resolveFavoriteTarget(
  item: Pick<PlayData, "type" | "aid" | "sid" | "bvid" | "source">,
): Promise<FavoriteTarget> {
  if (item.type === "mv") {
    const aid = item.aid?.trim();
    if (aid) return { rid: aid, type: 2 };
    if (!item.bvid) throw new Error("缺少视频信息，无法收藏");
    const res = await getWebInterfaceView({ bvid: item.bvid }, { skipGeetest: true });
    const aidValue = res?.data?.aid;
    if (res?.code !== 0 || !aidValue) throw new Error("无法获取视频信息，收藏失败");
    return { rid: String(aidValue), type: 2 };
  }
  if (item.sid === undefined || item.sid === null || !Number.isFinite(Number(item.sid))) {
    throw new Error(item.source === "local" ? "本地歌曲不支持 B 站收藏" : "缺少音频信息，无法收藏");
  }
  return { rid: String(item.sid), type: 12 };
}
