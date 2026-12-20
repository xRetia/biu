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
