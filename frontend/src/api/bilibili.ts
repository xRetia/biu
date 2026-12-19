import { invoke } from "@tauri-apps/api/core";

import type { BiliResponse, PlayurlData, RcmdData, SearchData, VideoViewData } from "./types";

export function getVideoView(bvid: string) {
  return invoke<BiliResponse<VideoViewData>>("bili_video_view", { bvid });
}

export function getPlayurl(bvid: string, cid: number) {
  return invoke<BiliResponse<PlayurlData>>("bili_playurl", { bvid, cid });
}

export function getRegionRcmd(displayId: number, requestCount = 20) {
  return invoke<BiliResponse<RcmdData>>("bili_rcmd", { displayId, requestCount });
}

export function searchVideos(keyword: string, page: number, pageSize = 20) {
  return invoke<BiliResponse<SearchData>>("bili_search", { keyword, page, pageSize });
}
