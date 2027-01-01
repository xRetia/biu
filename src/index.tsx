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

  // 提前开始下载应用 chunk，与下面等待 bridgeReady / 迁移的 IPC 并行；
  // bridge 模块加载时已同步注入 window.electron，提前 import 不会读到未初始化的桥接对象。
  const appPromise = import("./app");
  await Promise.all([bridgeReady, migrateLegacyLocalStorage()]);
  const { App } = await appPromise;
  const root = createRoot(document.getElementById("root") as Element);
  root.render(
    <HashRouter>
      <App />
    </HashRouter>,
  );
}

void boot();
