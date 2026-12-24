import { BIU_SHARE_BASE } from "@/common/utils/fav-link";

export interface SyncplayRoomInvite {
  host: string;
  port: number;
  room: string;
  password?: string;
}

const INVITE_HOST_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const INVITE_WS_HOST_PATTERN = /^wss?:\/\/[A-Za-z0-9._:[\]-]{1,128}$/i;
const INVITE_PORT_PATTERN = /^\d{1,5}$/;
const ROOM_MAX_LENGTH = 35;
const PASSWORD_MAX_LENGTH = 64;

function isValidHost(host: string) {
  return INVITE_HOST_PATTERN.test(host) || INVITE_WS_HOST_PATTERN.test(host);
}

function hasControlChar(value: string) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidRoom(room: string) {
  return room.length > 0 && room.length <= ROOM_MAX_LENGTH && !hasControlChar(room);
}

function buildInviteParams(invite: SyncplayRoomInvite) {
  const params = new URLSearchParams({ host: invite.host, port: String(invite.port), room: invite.room });
  if (invite.password) params.set("password", invite.password);
  return params;
}

/** 生成客户端深链：已安装 Biu 时直接唤起并填入房间信息 */
export function buildSyncplayDeepLink(invite: SyncplayRoomInvite): string {
  return `biu://room?${buildInviteParams(invite).toString()}`;
}

/** 生成网页分享链接：打开后由分享页唤起客户端，未安装时跳转下载页 */
export function buildSyncplayShareLink(invite: SyncplayRoomInvite): string {
  const params = new URLSearchParams({ type: "room" });
  for (const [key, value] of buildInviteParams(invite)) params.set(key, value);
  return `${BIU_SHARE_BASE}?${params.toString()}`;
}

/** 解析房间深链（biu://room?...）或房间分享页链接 */
export function parseSyncplayInvite(input: string): SyncplayRoomInvite | null {
  const value = input.trim();
  if (!value) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const isDeepLink = url.protocol === "biu:" && url.hostname === "room";
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  const isSharePage =
    url.protocol === "https:" &&
    (url.hostname === "xretia.github.io" || url.hostname === "www.xretia.github.io") &&
    normalizedPath === "/biu/share.html" &&
    url.searchParams.get("type") === "room";
  if (!isDeepLink && !isSharePage) return null;

  const host = (url.searchParams.get("host") || "").trim();
  const portValue = (url.searchParams.get("port") || "").trim();
  const room = (url.searchParams.get("room") || "").trim();
  const password = url.searchParams.get("password") || "";
  if (!isValidHost(host)) return null;
  const isWsHost = /^wss?:\/\//i.test(host);
  let port = 443;
  if (!isWsHost) {
    if (!INVITE_PORT_PATTERN.test(portValue)) return null;
    port = Number(portValue);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  }
  if (!isValidRoom(room)) return null;
  if (password.length > PASSWORD_MAX_LENGTH) return null;

  return { host, port, room, password: password || undefined };
}
