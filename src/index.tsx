// 必须先注入 Tauri 兼容层，保证后续模块加载前 window.electron 与 axios 适配器已就绪
/* eslint-disable perfectionist/sort-imports */
import { bridgeReady } from "./tauri/bridge";

import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router";

import { migrateLegacyLocalStorage } from "./tauri/legacy-local-storage";
/* eslint-enable perfectionist/sort-imports */

async function boot() {
  // 托盘菜单是独立的轻量弹窗，不启动完整应用（避免重复注册全局事件/同步逻辑）。
  if (window.location.hash.startsWith("#/tray-menu")) {
    const { default: TrayMenu } = await import("./pages/tray-menu");
    const root = createRoot(document.getElementById("root") as Element);
    root.render(<TrayMenu />);
    return;
  }

  // 迁移可能用旧版 Electron 较新的数据覆盖 localStorage，必须等它完成后再加载应用模块：
  // zustand persist 在模块求值时就会水合 localStorage，提前 import 会让旧内存状态在稍后写盘时
  // 覆盖刚迁移进来的数据（播放队列、进度等）。启动阶段的 chunk 重叠加载因此让位于数据正确性。
  await Promise.all([bridgeReady, migrateLegacyLocalStorage()]);
  const { App } = await import("./app");
  const root = createRoot(document.getElementById("root") as Element);
  root.render(
    <HashRouter>
      <App />
    </HashRouter>,
  );
}

void boot();
