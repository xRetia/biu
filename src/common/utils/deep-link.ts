import { addToast } from "@heroui/react";

import { useDeepLinkStore } from "@/store/deep-link";

import {
  collectBiliFavFolder,
  isBbpLoggedIn,
  isBiliLoggedIn,
  previewFavLink,
  subscribeBbpPlaylist,
} from "./fav-action";
import { parseFavFolderLink } from "./fav-link";

const DUPLICATE_WINDOW_MS = 5_000;
const recentLinks = new Map<string, number>();

function isDuplicate(link: string): boolean {
  const now = Date.now();
  for (const [key, time] of recentLinks) {
    if (now - time > DUPLICATE_WINDOW_MS) recentLinks.delete(key);
  }
  const last = recentLinks.get(link);
  if (last !== undefined && now - last <= DUPLICATE_WINDOW_MS) return true;
  recentLinks.set(link, now);
  return false;
}

function toast(title: string, color: "success" | "warning" | "danger" = "success") {
  addToast({ title, color });
}

/** 处理 biu:// 深链：已登录时直接收藏/订阅，未登录时挂起等待登录 */
export async function handleDeepLink(raw: string): Promise<void> {
  const link = raw.trim();
  if (!link) return;

  const target = parseFavFolderLink(link);
  if (!target) {
    toast("无法识别分享链接", "warning");
    return;
  }

  if (target.source === "bilibili" && !isBiliLoggedIn()) {
    useDeepLinkStore.getState().setPendingLink(link);
    toast("请先登录 B 站账号，登录后将自动收藏", "warning");
    return;
  }
  if (target.source === "bbplayer" && !isBbpLoggedIn()) {
    useDeepLinkStore.getState().setPendingLink(link);
    toast("请先登录 BBPlayer 账号，登录后将自动订阅", "warning");
    return;
  }

  if (isDuplicate(link)) return;

  try {
    const preview = await previewFavLink(target);
    if (preview.source === "bilibili") {
      const result = await collectBiliFavFolder(preview.info);
      const title = preview.info.title || "未命名收藏夹";
      toast(
        result === "already" ? `已在收藏夹中：${title}` : `已自动收藏：${title}`,
        result === "already" ? "warning" : "success",
      );
    } else {
      const result = await subscribeBbpPlaylist(preview.data);
      const title = preview.data.playlist.title;
      toast(
        result === "already" ? `已订阅歌单：${title}` : `已自动订阅：${title}`,
        result === "already" ? "warning" : "success",
      );
    }
    useDeepLinkStore.getState().setPendingLink(null);
  } catch (error: any) {
    toast(error?.message || "自动添加收藏失败", "danger");
    useDeepLinkStore.getState().setPendingLink(null);
  }
}

/** 登录成功后重试暂存的深链 */
export async function retryPendingDeepLink(): Promise<void> {
  const pending = useDeepLinkStore.getState().pendingLink;
  if (!pending) return;
  useDeepLinkStore.getState().setPendingLink(null);
  await handleDeepLink(pending);
}
