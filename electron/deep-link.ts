import { app, type BrowserWindow } from "electron";
import path from "node:path";

import { channel } from "./ipc/channel";

const MAX_LINKS = 8;
const MAX_URL_LEN = 2048;

let pendingDeepLinks: string[] = [];

/** 校验并规范化深链：biu://add?type=fav|bbp&id=... 或 biu://room?host=...&port=...&room=... */
export function normalizeDeepLink(raw: string): string | null {
  const value = raw.trim().replace(/^"+|"+$/g, "");
  if (!value || value.length > MAX_URL_LEN) return null;

  if (value.startsWith("biu://room?")) {
    return normalizeRoomDeepLink(value, value.slice("biu://room?".length));
  }
  if (value.startsWith("biu://room/?")) {
    // Windows ShellExecute 会把 biu://room? 规范成 biu://room/?
    return normalizeRoomDeepLink(value, value.slice("biu://room/?".length));
  }

  let query: string;
  if (value.startsWith("biu://add?")) {
    query = value.slice("biu://add?".length);
  } else if (value.startsWith("biu://add/?")) {
    // Windows ShellExecute 会把 biu://add? 规范成 biu://add/?
    query = value.slice("biu://add/?".length);
  } else {
    return null;
  }
  let kind: string | undefined;
  let id: string | undefined;

  for (const pair of query.split("&")) {
    const index = pair.indexOf("=");
    if (index <= 0) return null;
    const key = pair.slice(0, index);
    const val = pair.slice(index + 1);
    if (key === "type") {
      if (kind !== undefined) return null;
      kind = val;
    } else if (key === "id") {
      if (id !== undefined) return null;
      id = val;
    } else {
      return null;
    }
  }

  if (!kind || !id) return null;
  if (kind === "fav") {
    return /^[1-9]\d{0,14}$/.test(id) ? value : null;
  }
  if (kind === "bbp") {
    return /^[A-Za-z0-9_-]{1,64}$/.test(id) ? value : null;
  }
  return null;
}

function isAsciiGraphic(value: string) {
  return /^[\x21-\x7e]*$/.test(value);
}

function decodeAsciiPercent(value: string): string | null {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "%") {
      const hex = value.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
      const byte = parseInt(hex, 16);
      if (byte > 0x7f) return null;
      out += String.fromCharCode(byte);
      i += 2;
    } else {
      out += ch;
    }
  }
  return out;
}

/** 返回是否为 ws/wss 前缀地址；不符合房间 host 规则时返回 null */
function validRoomHost(value: string): boolean | null {
  const decoded = decodeAsciiPercent(value)?.trim();
  if (!decoded || decoded.length > 128) return null;
  const lower = decoded.toLowerCase();
  const wsScheme = ["wss://", "ws://"].find(scheme => lower.startsWith(scheme));
  if (wsScheme) {
    const authority = decoded.slice(wsScheme.length);
    return authority.length > 0 && /^[A-Za-z0-9._:[\]-]+$/.test(authority) ? true : null;
  }
  return /^[A-Za-z0-9._:-]+$/.test(decoded) ? false : null;
}

/** 校验一起听房间邀请深链；参数在链接里已做 URL 编码，这里只接受 ASCII 可见字符 */
function normalizeRoomDeepLink(value: string, query: string): string | null {
  if (!query) return null;
  let host: string | undefined;
  let port: string | undefined;
  let room: string | undefined;
  let password: string | undefined;

  for (const pair of query.split("&")) {
    const index = pair.indexOf("=");
    if (index < 0) return null;
    const key = pair.slice(0, index);
    const val = pair.slice(index + 1);
    if (key === "host") {
      if (host !== undefined) return null;
      host = val;
    } else if (key === "port") {
      if (port !== undefined) return null;
      port = val;
    } else if (key === "room") {
      if (room !== undefined) return null;
      room = val;
    } else if (key === "password") {
      if (password !== undefined) return null;
      password = val;
    } else {
      return null;
    }
  }

  if (host === undefined || room === undefined) return null;
  const isWsHost = validRoomHost(host);
  if (isWsHost === null) return null;
  if (port !== undefined) {
    if (!/^\d{1,5}$/.test(port)) return null;
    const portNumber = Number(port);
    if (!Number.isInteger(portNumber) || portNumber <= 0 || portNumber > 65535) return null;
  } else if (!isWsHost) {
    return null;
  }
  if (!room || room.length > 400 || !isAsciiGraphic(room)) return null;
  if (password !== undefined && (password.length > 256 || !isAsciiGraphic(password))) return null;
  return value;
}

export function extractDeepLinks(args: string[]): string[] {
  const links: string[] = [];
  for (const arg of args) {
    const link = normalizeDeepLink(arg);
    if (link) links.push(link);
  }
  return links;
}

export function enqueueDeepLink(link: string) {
  pendingDeepLinks = pendingDeepLinks.filter(item => item !== link);
  pendingDeepLinks.push(link);
  if (pendingDeepLinks.length > MAX_LINKS) {
    pendingDeepLinks = pendingDeepLinks.slice(-MAX_LINKS);
  }
}

export function takePendingDeepLinks(): string[] {
  const links = pendingDeepLinks;
  pendingDeepLinks = [];
  return links;
}

/** 注册 biu:// 协议（开发模式需要显式带上 Electron 入口参数） */
export function registerProtocolClient() {
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient("biu", process.execPath, [path.resolve(process.argv[1])]);
    }
    return;
  }
  app.setAsDefaultProtocolClient("biu");
}

/** 处理深链：写入待处理队列并通知已创建的主窗口；返回是否包含有效深链 */
export function handleDeepLinks(links: string[], getMainWindow: () => BrowserWindow | null): boolean {
  let handled = false;
  for (const raw of links) {
    const link = normalizeDeepLink(raw);
    if (!link) continue;
    handled = true;
    enqueueDeepLink(link);
    const win = getMainWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel.deepLink.received, link);
    }
  }
  return handled;
}
