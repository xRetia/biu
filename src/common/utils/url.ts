export const getUrlParams = (url: string) => {
  const urlParams = new URLSearchParams(url.split("?")[1]);
  return Object.fromEntries(urlParams.entries());
};

const LOCAL_URL = /^(data:|blob:|http:\/\/(127\.0\.0\.1|([\w-]+\.)?localhost)([:/]|$))/i;

/**
 * 统一成 https 地址：补全 // 开头的，升级远程的 http。B 站接口仍会返回 http 封面和头像，
 * 而内容安全策略（tauri.conf.json 的 img-src）只放行 https 和本机地址。本机地址、data 和 blob 原样返回。
 */
export const formatUrlProtocol = (url?: string) => {
  if (!url || LOCAL_URL.test(url)) return url;
  return url.startsWith("http") ? url.replace(/^http:/, "https:") : `https:${url}`;
};

const getBiliVideoLink = (data: { type: "mv" | "audio"; bvid?: string; sid?: string | number; pageIndex?: number }) => {
  return `https://www.bilibili.com/${data?.type === "mv" ? `video/${data?.bvid}${(data.pageIndex ?? 0) > 1 ? `?p=${data.pageIndex}` : ""}` : `audio/au${data?.sid}`}`;
};

export const openBiliVideoLink = (data: {
  type: "mv" | "audio";
  bvid?: string;
  sid?: string | number;
  pageIndex?: number;
}) => {
  window.electron.openExternal(getBiliVideoLink(data));
};
