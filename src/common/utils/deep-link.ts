import { addToast } from "@heroui/react";

import { useDeepLinkStore } from "@/store/deep-link";
import { useModalStore } from "@/store/modal";

import { isBbpLoggedIn, isBiliLoggedIn } from "./fav-action";
import { parseFavFolderLink } from "./fav-link";
import { parseSyncplayInvite } from "./syncplay-invite";

let lastLink = "";
let lastLinkAt = 0;

function toast(title: string, color: "success" | "warning" | "danger" = "success") {
  addToast({ title, color });
}

/** 处理 biu:// 深链：房间邀请直接打开一起听弹窗，收藏/歌单链接打开导入弹窗 */
export async function handleDeepLink(raw: string): Promise<void> {
  const link = raw.trim();
  if (!link) return;

  // 同一链接可能同时来自主进程事件与启动暂存队列，短时间内去重
  const now = Date.now();
  if (link === lastLink && now - lastLinkAt < 1000) return;
  lastLink = link;
  lastLinkAt = now;

  const invite = parseSyncplayInvite(link);
  if (invite) {
    useModalStore.getState().promptSyncplayInvite(invite);
    return;
  }

  const target = parseFavFolderLink(link);
  if (!target) {
    toast("无法识别分享链接", "warning");
    return;
  }

  const store = useDeepLinkStore.getState();
  if (target.source === "bilibili" && !isBiliLoggedIn()) {
    store.setPendingLink(link);
    store.openImportModal(link);
    toast("请先登录 B 站账号，登录后可继续导入", "warning");
    return;
  }
  if (target.source === "bbplayer" && !isBbpLoggedIn()) {
    store.setPendingLink(link);
    store.openImportModal(link);
    toast("请先登录 BBPlayer 账号，登录后可继续导入", "warning");
    return;
  }

  store.setPendingLink(null);
  store.openImportModal(link);
}

/** 登录成功后重新打开暂存的深链导入弹窗 */
export async function retryPendingDeepLink(): Promise<void> {
  const pending = useDeepLinkStore.getState().pendingLink;
  if (!pending) return;
  useDeepLinkStore.getState().setPendingLink(null);
  lastLink = "";
  lastLinkAt = 0;
  await handleDeepLink(pending);
}
