import { afterEach, expect, test } from "vitest";

import { loadGeetestScript } from "@/common/utils/geetest";

import tauri from "../src-tauri/tauri.conf.json";

const sources = (name: "script-src" | "style-src") => tauri.app.security.csp[name].split(" ");

afterEach(() => {
  document.querySelectorAll("script").forEach(script => script.remove());
});

test("内容安全策略允许加载极验脚本", async () => {
  const loading = loadGeetestScript();
  const script = document.querySelector<HTMLScriptElement>("script[src*=geetest]")!;
  expect(sources("script-src")).toContain(new URL(script.src).origin);
  script.onload?.(new Event("load"));
  await loading;
});

test("外部脚本只放行极验的三个地址", () => {
  // 脚本能控制整个界面，增加来源前必须确认；不要改成通配符、https: 或 unsafe-*
  expect(sources("script-src")).toEqual([
    "'self'",
    "https://static.geetest.com",
    "https://api.geetest.com",
    "https://gcaptcha4.geetest.com",
  ]);
  expect(sources("style-src")).toEqual(["'self'", "'unsafe-inline'", "https://static.geetest.com"]);
});
