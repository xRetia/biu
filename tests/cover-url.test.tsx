import { act } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import { formatUrlProtocol } from "@/common/utils/url";
import Image from "@/components/image";

import tauri from "../src-tauri/tauri.conf.json";

test.each([
  ["http://i0.hdslb.com/bfs/archive/a.jpg", "https://i0.hdslb.com/bfs/archive/a.jpg"],
  ["//i0.hdslb.com/bfs/archive/a.jpg", "https://i0.hdslb.com/bfs/archive/a.jpg"],
  ["https://i0.hdslb.com/bfs/archive/a.jpg", "https://i0.hdslb.com/bfs/archive/a.jpg"],
  ["http://p1.music.126.net/a.jpg", "https://p1.music.126.net/a.jpg"],
  ["http://localhost.example.com/a.jpg", "https://localhost.example.com/a.jpg"],
])("远程图片统一用 https：%s", (url, expected) => {
  expect(formatUrlProtocol(url)).toBe(expected);
});

test.each([
  "http://127.0.0.1:6511/stream/abc",
  "http://localhost:5678/cover.jpg",
  "http://asset.localhost/cover.jpg",
  "data:image/png;base64,AAAA",
  "blob:http://tauri.localhost/1",
  "",
  undefined,
])("本机地址和空值保持不变：%s", url => {
  expect(formatUrlProtocol(url)).toBe(url);
});

test("B 站返回 http 封面时，图片地址符合内容安全策略", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // 策略不放行远程 http，所以 http 封面必须在显示前升级
  expect(tauri.app.security.csp["img-src"].split(" ")).not.toContain("http:");
  const container = document.createElement("div");
  const root = createRoot(container);
  await act(async () =>
    root.render(<Image src="http://i2.hdslb.com/bfs/archive/a.jpg" params="672w_378h_1c.avif" alt="封面" />),
  );
  expect(container.querySelector("img")?.getAttribute("src")).toBe(
    "https://i2.hdslb.com/bfs/archive/a.jpg@672w_378h_1c.avif",
  );
  await act(async () => root.unmount());
});
