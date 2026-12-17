import { session, type Cookie, type CookiesSetDetails } from "electron";
import log from "electron-log";

import { getBiliTicket } from "./web-bili-ticket";
import { getWebBuvid } from "./web-buvid";

const setCookie = async (details: Partial<CookiesSetDetails>) => {
  await session.defaultSession.cookies.set({
    ...details,
    url: "https://bilibili.com/",
    domain: ".bilibili.com",
    path: "/",
    secure: true,
    sameSite: "no_restriction",
    httpOnly: false,
  });

  await session.defaultSession.cookies.flushStore();
};

/**
 * 过期时间：259260 秒，3天零1分钟
 */
async function injectBiliTicketCookie() {
  const ticket = await getBiliTicket();

  const expirationDate = Math.floor(Date.now() / 1000 + 259260);

  await setCookie({
    name: "bili_ticket",
    value: ticket,
    expirationDate,
  });

  await setCookie({
    name: "bili_ticket_expires",
    value: String(expirationDate),
    expirationDate,
  });
}

/**
 * buvid4: 过期时间：30天
 */
async function injectBuvidCookie() {
  const buvid = await getWebBuvid();

  await setCookie({
    name: "buvid4",
    value: buvid.b_4,
    expirationDate: Math.floor(Date.now() / 1000 + 30 * 24 * 3600),
  });
}

/**
 * 页面以 file:// 加载，对 bilibili.com 属于跨站请求，Chromium 只会发送
 * SameSite=None 的 Cookie；B 站下发的登录 Cookie 未声明 SameSite（默认按 Lax 处理），
 * 不重写的话登录后请求 /x/web-interface/nav 等接口不会带上 SESSDATA，仍显示未登录。
 */
async function ensureCrossSiteCookie(cookie: Cookie) {
  const domain = cookie.domain;
  if (!domain || (domain !== "bilibili.com" && !domain.endsWith(".bilibili.com"))) return;
  if (cookie.sameSite === "no_restriction") return;

  await session.defaultSession.cookies.set({
    url: "https://bilibili.com/",
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path,
    secure: true,
    httpOnly: cookie.httpOnly,
    sameSite: "no_restriction",
    ...(cookie.expirationDate ? { expirationDate: cookie.expirationDate } : {}),
  });

  await session.defaultSession.cookies.flushStore();
}

function setupCookieAutoRefresh() {
  session.defaultSession.cookies.on("changed", async (_event, cookie, cause, removed) => {
    if (!removed) {
      try {
        await ensureCrossSiteCookie(cookie);
      } catch (err) {
        log.warn("[cookies] rewrite sameSite failed", cookie.name, err);
      }
      return;
    }

    const name = cookie.name;
    const expired = cause === "expired" || cause === "expired-overwrite";
    if (!expired) return;
    if (name === "buvid4") {
      try {
        await injectBuvidCookie();
      } catch (err) {
        log.warn("[cookies] auto refresh buvid4 failed", err);
      }
      return;
    }

    if (name === "bili_ticket" || name === "bili_ticket_expires") {
      try {
        await injectBiliTicketCookie();
      } catch (err) {
        log.warn("[cookies] auto refresh bili_ticket failed", err);
      }
    }
  });
}

export async function injectAuthCookie() {
  setupCookieAutoRefresh();
  const results = await Promise.allSettled([injectBiliTicketCookie(), injectBuvidCookie()]);
  const failures = results.filter(r => r.status === "rejected");
  if (failures.length) {
    failures.forEach(f => log.warn("[cookies] inject failed:", f.reason));
  }
}

export const getCookieString = async () => {
  const cookies = await session.defaultSession.cookies.get({ url: "https://bilibili.com" });
  return cookies.map(cookie => `${cookie.name}=${cookie.value}`).join("; ");
};
