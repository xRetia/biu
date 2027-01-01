import { formatUrlProtocol } from "@/common/utils/url";

import { axiosInstance } from "./request";

export interface GetLyricsByBiliAIResponse {
  font_size?: number;
  font_color?: string;
  background_alpha?: number;
  background_color?: string;
  Stroke?: string;
  type?: string;
  lang?: string;
  version?: string;
  body?: Body[];
}

export interface Body {
  /** 起始时间，秒，2位小数，例如 55.36 */
  from?: number;
  /** 结束时间，秒 */
  to?: number;
  /** 索引，从1开始 */
  sid?: number;
  location?: number;
  content?: string;
  /** AI生成的匹配度0-1小数，例如：0.9999999561403529 */
  music?: number;
}

const ALLOWED_LYRIC_HOSTS = ["hdslb.com", "bilibili.com", "bilivideo.com", "bilivideo.cn", "biliapi.net"];

export function getLyric(url: string) {
  const normalized = formatUrlProtocol(url);
  if (!normalized) {
    return Promise.reject(new Error("无效的歌词地址"));
  }
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    return Promise.reject(new Error("无效的歌词地址"));
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return Promise.reject(new Error("不支持的歌词地址"));
  }
  const host = parsed.hostname.toLowerCase();
  const allowed = ALLOWED_LYRIC_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`));
  if (!allowed) {
    return Promise.reject(new Error("不支持的歌词来源"));
  }
  return axiosInstance.get<GetLyricsByBiliAIResponse>(parsed.toString());
}
