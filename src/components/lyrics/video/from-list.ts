import { addToast } from "@heroui/react";
import { create } from "zustand";

import { getWebInterfaceView } from "@/service/web-interface-view";
import { usePlayList, type PlayData } from "@/store/play-list";

import { cancelVideoTask, extractCurrentLyrics, useVideoTask, type Applied } from "./one-click";

interface ListRequest {
  id: symbol;
  bvid: string;
  title: string;
  part?: string;
  hidden?: boolean;
  job?: AbortController;
  result?: Applied;
}

// 虚拟列表会随滚动卸载歌曲行。预览只跟随本次点击，不跟随后续播放或列表重排。
export const useListLyrics = create<{ request?: ListRequest }>(() => ({}));

function validCid(cid?: string | number) {
  return typeof cid === "number" ? Number.isSafeInteger(cid) && cid > 0 : !!cid && /^[1-9]\d*$/.test(cid);
}

async function resolveItem(bvid: string): Promise<PlayData> {
  const current = usePlayList.getState().getPlayItem();
  if (current?.type === "mv" && current.bvid === bvid && validCid(current.cid)) return { ...current };

  const response = await getWebInterfaceView({ bvid });
  const data = response?.data;
  const first = data?.pages?.find(page => page.page === 1) ?? data?.pages?.[0];
  const cid = first?.cid ?? data?.cid;
  if (
    response?.code !== 0 ||
    !data ||
    (data.bvid && data.bvid !== bvid) ||
    (first?.page && first.page !== 1) ||
    !validCid(cid)
  ) {
    throw new Error("无法读取原视频信息");
  }
  const totalPage = Math.max(data.pages?.length || 0, data.videos || 1);
  return {
    id: `${bvid}-${cid}`,
    type: "mv",
    title: data.title || bvid,
    aid: data.aid ? String(data.aid) : undefined,
    bvid,
    cid: String(cid),
    hasMultiPart: totalPage > 1,
    totalPage,
    pageIndex: 1,
    pageTitle: totalPage > 1 ? first?.part : undefined,
    duration: first?.duration ?? (totalPage === 1 ? data.duration : undefined),
  };
}

function clearRequest() {
  if (useVideoTask.getState().onManualChoice) useVideoTask.setState({ onManualChoice: undefined });
  useListLyrics.setState({ request: undefined });
}

export function closeListLyrics(id: symbol, cancel = false) {
  const { request } = useListLyrics.getState();
  if (request?.id !== id) return;
  if (!request.result && !cancel) {
    useListLyrics.setState({ request: { ...request, hidden: true } });
    return;
  }
  const pending = useVideoTask.getState().pending;
  if (cancel && pending && pending.abort === request.job) {
    if (pending.committing) return;
    cancelVideoTask();
  }
  clearRequest();
}

export async function extractListLyrics(bvid: string) {
  if (!bvid.trim()) return;
  const active = useListLyrics.getState().request;
  if (active && !active.result) {
    useListLyrics.setState({ request: { ...active, hidden: false } });
    if (active.bvid !== bvid) addToast({ title: "请等待当前提取完成，或先取消提取" });
    return;
  }
  if (useVideoTask.getState().pending) {
    addToast({ title: "已有视频正在提取歌词" });
    return;
  }
  const id = Symbol();
  const current = () => useListLyrics.getState().request;
  // 查询元数据时还不知道目标 cid。只记录本次等待中该稿件手选过的分 P，自动补译不触发。
  const manualKeys = new Set<string>();
  useVideoTask.setState({
    onManualChoice: key => {
      if (key.startsWith(`${bvid}-`)) manualKeys.add(key);
    },
  });
  useListLyrics.setState({ request: { id, bvid, title: bvid } });
  try {
    const item = await resolveItem(bvid);
    const request = current();
    if (request?.id !== id) return;
    useVideoTask.setState({ onManualChoice: undefined });
    if (manualKeys.has(`${bvid}-${item.cid}`)) {
      addToast({ title: "已保留你新选择的歌词" });
      return;
    }
    if (useVideoTask.getState().pending) {
      addToast({ title: "已有视频正在提取歌词" });
      return;
    }
    const part =
      item.hasMultiPart || (item.totalPage ?? 0) > 1 || (item.pageIndex ?? 0) > 1
        ? [item.pageIndex ? `P${item.pageIndex}` : "当前分 P", item.pageTitle].filter(Boolean).join(" · ")
        : undefined;
    const task = extractCurrentLyrics(item);
    const job = useVideoTask.getState().pending?.abort;
    useListLyrics.setState({ request: { ...request, title: item.title, part, job } });
    const result = await task;
    const view = current();
    if (!result || view?.id !== id || view.hidden || result.key !== `${bvid}-${item.cid}`) return;
    useListLyrics.setState({ request: { ...view, result } });
  } catch {
    if (current()?.id === id) addToast({ title: "无法读取原视频信息，请稍后重试", color: "warning" });
  } finally {
    const view = current();
    if (view?.id === id && !view.result) clearRequest();
  }
}
