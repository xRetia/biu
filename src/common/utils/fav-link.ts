export type FavFolderLinkTarget =
  | { source: "bilibili"; mediaId: number; fid?: number; mid?: number }
  | { source: "bbplayer"; playlistId: string };

export type BiuShareTarget = { type: "fav"; id: number; title?: string } | { type: "bbp"; id: string; title?: string };

export const BIU_SHARE_BASE = "https://www.biumusic.xyz/share.html";

const LEGACY_BIU_SHARE_HOSTS = new Set(["xretia.github.io", "www.xretia.github.io"]);

const BBP_PLAYLIST_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 判断是否为 Biu 分享页链接（兼容旧版 GitHub Pages 分享页） */
export function isBiuSharePageUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (url.hostname === "www.biumusic.xyz") return normalizedPath === "/share.html";
  return LEGACY_BIU_SHARE_HOSTS.has(url.hostname) && normalizedPath === "/biu/share.html";
}

function isSafeMediaId(value: string): boolean {
  if (!/^[1-9]\d{0,14}$/.test(value)) return false;
  return Number.isSafeInteger(Number(value));
}

/** 生成 Biu 分享页链接，打开后可唤起客户端自动收藏 */
export function getBiuShareLink(target: BiuShareTarget): string {
  const params = new URLSearchParams({ type: target.type, id: String(target.id) });
  if (target.title) params.set("title", target.title);
  return `${BIU_SHARE_BASE}?${params.toString()}`;
}

/** 生成客户端深链 */
export function getBiuDeepLink(target: BiuShareTarget): string {
  const params = new URLSearchParams({ type: target.type, id: String(target.id) });
  return `biu://add?${params.toString()}`;
}

/** 解析 Biu 分享页链接或 biu:// 深链 */
export function parseBiuLink(input: string): BiuShareTarget | null {
  const value = input.trim();
  if (!value) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const isDeepLink = url.protocol === "biu:" && url.hostname === "add";
  const isSharePage = isBiuSharePageUrl(url);
  if (!isDeepLink && !isSharePage) return null;

  const type = url.searchParams.get("type");
  const id = url.searchParams.get("id")?.trim();
  const title = url.searchParams.get("title")?.trim() || undefined;
  if (!type || !id) return null;

  if (type === "fav" && isSafeMediaId(id)) {
    return { type: "fav", id: Number(id), title };
  }
  if (type === "bbp" && BBP_PLAYLIST_ID_PATTERN.test(id)) {
    return { type: "bbp", id, title };
  }

  return null;
}

/** 解析 B 站收藏夹链接、mlid 或 BBPlayer 歌单分享链接 */
export function parseFavFolderLink(input: string): FavFolderLinkTarget | null {
  const value = input.trim();
  if (!value) return null;

  const biuTarget = parseBiuLink(value);
  if (biuTarget) {
    return biuTarget.type === "fav"
      ? { source: "bilibili", mediaId: biuTarget.id }
      : { source: "bbplayer", playlistId: biuTarget.id };
  }

  const bbpMatch = value.match(/^https?:\/\/be\.bbplayer\.roitium\.com\/playlists\/([^/?#]+)/i);
  if (bbpMatch?.[1]) {
    return { source: "bbplayer", playlistId: bbpMatch[1] };
  }

  const mlMatch = value.match(/^(?:ml)?(\d+)$/i);
  if (mlMatch?.[1]) {
    return { source: "bilibili", mediaId: Number(mlMatch[1]) };
  }

  let url: URL;
  try {
    url = new URL(value.startsWith("//") ? `https:${value}` : value);
  } catch {
    return null;
  }

  const isBilibili = url.hostname === "bilibili.com" || url.hostname.endsWith(".bilibili.com");
  if (!isBilibili) return null;

  const mlPath = url.pathname.match(/\/(?:medialist\/(?:detail|play)|list)\/ml(\d+)/i);
  if (mlPath?.[1]) {
    return { source: "bilibili", mediaId: Number(mlPath[1]) };
  }

  const mediaIdParam = url.searchParams.get("media_id");
  if (mediaIdParam && /^\d+$/.test(mediaIdParam)) {
    return { source: "bilibili", mediaId: Number(mediaIdParam) };
  }

  const fidParam = url.searchParams.get("fid");
  if (fidParam && /^\d+$/.test(fidParam)) {
    const fid = Number(fidParam);
    const midParam = url.searchParams.get("mid");
    const midMatch =
      (midParam && /^\d+$/.test(midParam) ? midParam : undefined) ??
      (url.hostname === "space.bilibili.com" ? url.pathname.match(/^\/(\d+)(?:\/|$)/)?.[1] : undefined) ??
      (url.hostname === "m.bilibili.com" ? url.pathname.match(/^\/space\/(\d+)(?:\/|$)/)?.[1] : undefined);

    if (midMatch) {
      const mid = Number(midMatch);
      // 新版 B 站收藏夹地址中的 fid 已经是完整 mlid（末两位等于 up 主 mid 尾号）；
      // 旧格式才是去掉末两位的原始 fid，需要补上 mid 尾号。
      if (fid % 100 === mid % 100) {
        return { source: "bilibili", mediaId: fid, mid };
      }
      return { source: "bilibili", mediaId: fid * 100 + (mid % 100), fid, mid };
    }

    return { source: "bilibili", mediaId: fid, fid };
  }

  return null;
}

/** 生成 B 站收藏夹分享链接，优先使用空间收藏夹地址 */
export function getFavFolderShareLink(info: { id?: number; fid?: number; mid?: number }): string {
  const fid = info.fid ?? (info.id ? Math.floor(info.id / 100) : undefined);
  if (info.mid && fid) {
    return `https://space.bilibili.com/${info.mid}/favlist?fid=${fid}`;
  }
  if (info.id) {
    return `https://www.bilibili.com/medialist/detail/ml${info.id}`;
  }
  return "";
}

export function getBbpPlaylistShareLink(playlistId: string): string {
  return `https://be.bbplayer.roitium.com/playlists/${playlistId}/preview`;
}
