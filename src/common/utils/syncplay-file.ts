import type { PlayData, PlayDataType } from "@/store/play-list";

import { formatUrlProtocol } from "@/common/utils/url";

/**
 * Syncplay 协议里没有“曲目 ID”概念，客户端只靠 `file.name` 字符串互相匹配。
 * Biu 把曲目标识编码进一个自定义 scheme 字符串。
 *
 * Syncplay 服务器对播放列表总字符数有 10000 的上限（Python len 按字符数算，中文记 1 个字符），
 * 旧版 `biu://mv/<bvid>/<page>?<encoded-json>#<title>` 单首就要 300~900 字符，十几首就会超限；
 * 新格式 v3 把元数据用紧凑 base64url 编码、标题原文放在 `#` 后（中文不再膨胀），单P 不带 cid/page：
 *   biu://3/<base64url("m|bvid|cid|pageIndex")>#<title>  或  biu://3/<base64url("a|sid||")>#<title>
 * 单首约 45~65 字符，队列可同步 170 首左右。解码兼容 v2 与旧格式。
 */
const FILE_SCHEME = "biu://";
const FILE_PREFIX_V2 = "biu://2/";
const FILE_PREFIX_V3 = "biu://3/";
const TITLE_MAX_LENGTH = 18;

export interface SyncplayTrack {
  type: PlayDataType;
  bvid?: string;
  cid?: string;
  sid?: number;
  pageIndex?: number;
  title: string;
  ownerName?: string;
  cover?: string;
  duration?: number;
}

export interface SyncplayFilePayload extends SyncplayTrack {
  /** 分P 或单曲时长，秒 */
  duration: number;
}

function encodeBase64Url(text: string) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeBase64Url(encoded: string): string | undefined {
  try {
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  } catch {
    return undefined;
  }
}

/** 把 Biu 播放项编码成 Syncplay 播放列表/文件信息里的 name 字段；本地曲目无法共享，返回 undefined */
export function encodeSyncplayFile(track: SyncplayTrack): string | undefined {
  if (track.type === "mv" && !track.bvid) return undefined;
  if (track.type === "audio" && (track.sid === undefined || !Number.isFinite(Number(track.sid)))) return undefined;
  const title = (track.title || "")
    .replace(/[|#\r\n]/g, " ")
    .trim()
    .slice(0, TITLE_MAX_LENGTH);
  if (track.type === "mv") {
    const hasPage = Boolean(track.pageIndex && track.pageIndex > 0);
    // 单P 不写 cid/page（播放时按 bvid 补全），多P 保留 cid + pageIndex 保证分P 正确
    const cid = hasPage && track.cid ? track.cid : "";
    const page = hasPage ? String(track.pageIndex) : "";
    return `${FILE_PREFIX_V3}${encodeBase64Url(`m|${track.bvid}|${cid}|${page}`)}#${title}`;
  }
  return `${FILE_PREFIX_V3}${encodeBase64Url(`a|${track.sid}||`)}#${title}`;
}

/** 解析 Syncplay 播放列表里的 name；不是 Biu 生成的条目返回 undefined */
export function decodeSyncplayFile(raw: string | undefined | null): SyncplayFilePayload | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  if (raw.startsWith(FILE_PREFIX_V3)) {
    const rest = raw.slice(FILE_PREFIX_V3.length);
    const hashIndex = rest.indexOf("#");
    const body = hashIndex >= 0 ? rest.slice(0, hashIndex) : rest;
    const title = hashIndex >= 0 ? rest.slice(hashIndex + 1) : "";
    const text = decodeBase64Url(body);
    if (!text) return undefined;
    const [kind, id, cid, page] = text.split("|");
    if (kind === "m") {
      if (!id) return undefined;
      const pageIndex = page ? Number(page) : undefined;
      return {
        type: "mv",
        bvid: id,
        cid: cid || undefined,
        pageIndex: Number.isFinite(pageIndex) ? pageIndex : undefined,
        title,
        duration: 0,
      };
    }
    if (kind === "a") {
      const sid = Number(id);
      if (!Number.isFinite(sid) || !sid) return undefined;
      return { type: "audio", sid, title, duration: 0 };
    }
    return undefined;
  }
  if (raw.startsWith(FILE_PREFIX_V2)) {
    const text = decodeBase64Url(raw.slice(FILE_PREFIX_V2.length));
    if (!text) return undefined;
    const parts = text.split("|");
    if (parts.length < 5) return undefined;
    const [kind, id, cid, page, ...rest] = parts;
    const title = rest.join("|");
    if (kind === "m") {
      if (!id) return undefined;
      const pageIndex = page ? Number(page) : undefined;
      return {
        type: "mv",
        bvid: id,
        cid: cid || undefined,
        pageIndex: Number.isFinite(pageIndex) ? pageIndex : undefined,
        title,
        duration: 0,
      };
    }
    if (kind === "a") {
      const sid = Number(id);
      if (!Number.isFinite(sid) || !sid) return undefined;
      return { type: "audio", sid, title, duration: 0 };
    }
    return undefined;
  }
  if (!raw.startsWith(FILE_SCHEME)) return undefined;
  // 旧格式兼容：biu://<type>/<id>[/<page>]?<encoded-json>#<title>
  const hashIndex = raw.indexOf("#");
  const withoutHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
  const queryIndex = withoutHash.indexOf("?");
  if (queryIndex < 0) return undefined;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(decodeURIComponent(withoutHash.slice(queryIndex + 1))) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const type = parsed.type;
  if (type !== "mv" && type !== "audio") return undefined;
  const bvid = typeof parsed.bvid === "string" && parsed.bvid ? parsed.bvid : undefined;
  const sid = typeof parsed.sid === "number" ? parsed.sid : parsed.sid !== undefined ? Number(parsed.sid) : undefined;
  if (type === "mv" && !bvid) return undefined;
  if (type === "audio" && (!Number.isFinite(sid) || !sid)) return undefined;
  const duration = typeof parsed.duration === "number" ? parsed.duration : Number(parsed.duration) || 0;
  return {
    type,
    bvid,
    cid: typeof parsed.cid === "string" ? parsed.cid : undefined,
    sid: Number.isFinite(sid) ? sid : undefined,
    pageIndex: typeof parsed.pageIndex === "number" ? parsed.pageIndex : undefined,
    title: typeof parsed.title === "string" ? parsed.title : "",
    ownerName: typeof parsed.ownerName === "string" ? parsed.ownerName : undefined,
    cover: typeof parsed.cover === "string" ? formatUrlProtocol(parsed.cover) : undefined,
    duration: Number.isFinite(duration) ? duration : 0,
  };
}

/** Biu 播放项 → Syncplay 曲目信息 */
export function trackFromPlayData(item: PlayData): SyncplayTrack {
  return {
    type: item.type,
    bvid: item.bvid,
    cid: item.cid,
    sid: item.sid,
    pageIndex: item.pageIndex,
    title: item.pageTitle || item.title,
    ownerName: item.ownerName,
    cover: item.pageCover || item.cover,
    duration: item.duration,
  };
}

/** 由曲目信息生成房间内队列条目；无法共享的曲目返回 undefined */
export function syncplayFileForTrack(
  track: SyncplayTrack,
): { name: string; duration: number; size: number } | undefined {
  const name = encodeSyncplayFile(track);
  if (!name) return undefined;
  return {
    name,
    duration: Math.max(0, Math.round(track.duration ?? 0)),
    size: 0,
  };
}

/** 判断两个 Syncplay name 是否指向同一首歌（按类型/ID/分P 比较，忽略标题差异） */
export function isSameSyncplayName(a: string | undefined, b: string | undefined): boolean {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  if (a === b) return true;
  const decodedA = decodeSyncplayFile(a);
  const decodedB = decodeSyncplayFile(b);
  if (decodedA && decodedB) {
    return (
      decodedA.type === decodedB.type &&
      decodedA.bvid === decodedB.bvid &&
      decodedA.sid === decodedB.sid &&
      (decodedA.pageIndex ?? 1) === (decodedB.pageIndex ?? 1)
    );
  }
  const key = (value: string) => value.split("?")[0];
  return key(a) === key(b);
}
