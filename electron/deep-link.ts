import { app, type BrowserWindow } from "electron";
import path from "node:path";

import { channel } from "./ipc/channel";

const MAX_LINKS = 8;
const MAX_URL_LEN = 2048;

let pendingDeepLinks: string[] = [];

/** 校验并规范化深链，只接受 biu://add?type=fav|bbp&id=... */
export function normalizeDeepLink(raw: string): string | null {
  const value = raw.trim().replace(/^"+|"+$/g, "");
  if (!value || value.length > MAX_URL_LEN) return null;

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
