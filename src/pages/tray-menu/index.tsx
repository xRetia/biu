import { useEffect, useState } from "react";

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { normalizeTrayThemeMode, parseTrayThemeMode, resolveTrayTheme, type TrayThemeMode } from "./theme";

type MenuEntry = { key: string; label: string } | "separator";

const MENU_ITEMS: MenuEntry[] = [
  { key: "toggle_play", label: "播放/暂停" },
  { key: "prev", label: "上一曲" },
  { key: "next", label: "下一曲" },
  { key: "toggle_window", label: "显示/隐藏界面" },
  "separator",
  { key: "settings", label: "设置" },
  { key: "quit", label: "退出程序" },
];

const closeMenu = () => {
  void invoke("tray_menu_action", { action: "close" }).catch(() => {});
};

/** 复刻旧 Electron 版托盘菜单的圆角菜单外观；亮暗跟随应用设置（system 时跟随系统）。 */
const TrayMenu = () => {
  const [themeMode, setThemeMode] = useState<TrayThemeMode>("system");
  const [themeReady, setThemeReady] = useState(false);
  const [systemDark, setSystemDark] = useState(
    () => window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
  );
  const resolvedTheme = resolveTrayTheme(themeMode, systemDark);

  useEffect(() => {
    const media = window.matchMedia?.("(prefers-color-scheme: dark)");
    if (!media) return;
    const handleChange = (event: MediaQueryListEvent) => setSystemDark(event.matches);
    setSystemDark(media.matches);
    media.addEventListener("change", handleChange);
    return () => media.removeEventListener("change", handleChange);
  }, []);

  useEffect(() => {
    let disposed = false;
    const refreshTheme = () => {
      void invoke<unknown>("store_get", { name: "app-settings" })
        .then(store => {
          if (disposed) return;
          setThemeMode(parseTrayThemeMode(store));
          setThemeReady(true);
        })
        .catch(() => {
          if (!disposed) setThemeReady(true);
        });
    };
    refreshTheme();

    let unlisten: (() => void) | undefined;
    void listen<string>("tray-menu-theme", event => {
      if (!disposed) setThemeMode(normalizeTrayThemeMode(event.payload));
    }).then(off => {
      if (disposed) off();
      else unlisten = off;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      }
    };
    const handleBlur = () => {
      const timer = window.setTimeout(() => {
        if (!document.hasFocus()) closeMenu();
      }, 200);
      return () => window.clearTimeout(timer);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("blur", handleBlur);

    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("blur", handleBlur);
    };
  }, []);

  const handleAction = (action: string) => {
    void invoke("tray_menu_action", { action }).catch(() => {});
  };

  return (
    <div className="tray-menu" data-theme={resolvedTheme} role="menu" style={{ opacity: themeReady ? 1 : 0 }}>
      <style>{`
        html, body, #root {
          margin: 0;
          padding: 0;
          width: 100%;
          height: 100%;
          overflow: hidden;
          background: transparent !important;
        }
        .tray-menu {
          --tray-bg: #1f1f1f;
          --tray-fg: #e3e3e3;
          --tray-hover: #2d2d2d;
          --tray-active: #3a3a3a;
          --tray-separator: #5e5e5e;
          --tray-border: #454545;
          --tray-shadow: 0 4px 12px rgb(0 0 0 / 45%), 0 1px 3px rgb(0 0 0 / 30%);
          box-sizing: border-box;
          margin: 10px;
          width: calc(100vw - 20px);
          height: calc(100vh - 20px);
          /* 1px 边框占掉 2px，内边距同步收 2px，保证 6 项菜单 + 分隔线仍完整放得下 */
          padding: 12px 0 10px;
          border: 1px solid var(--tray-border);
          border-radius: 8px;
          background: var(--tray-bg);
          color: var(--tray-fg);
          box-shadow: var(--tray-shadow);
          font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
          font-size: 12px;
          font-weight: 400;
          line-height: 28px;
          overflow: hidden;
          user-select: none;
          -webkit-user-select: none;
        }
        .tray-menu[data-theme="light"] {
          --tray-bg: #f7f7f7;
          --tray-fg: #1f1f1f;
          --tray-hover: #e9e9e9;
          --tray-active: #dddddd;
          --tray-separator: #c8c8c8;
          --tray-border: #e0e0e0;
          --tray-shadow: 0 4px 12px rgb(0 0 0 / 20%), 0 1px 3px rgb(0 0 0 / 10%);
        }
        .tray-menu-item {
          display: block;
          box-sizing: border-box;
          width: 100%;
          height: 28px;
          margin: 0;
          padding: 0 12px 0 20px;
          border: 0;
          outline: none;
          background: transparent;
          color: inherit;
          font: inherit;
          line-height: 28px;
          text-align: left;
          overflow: hidden;
          white-space: nowrap;
          cursor: default;
        }
        .tray-menu-item:hover {
          background: var(--tray-hover);
        }
        .tray-menu-item:active {
          background: var(--tray-active);
        }
        .tray-menu-separator {
          height: 1px;
          margin: 7px 0 9px;
          background: var(--tray-separator);
        }
      `}</style>
      {MENU_ITEMS.map((item, index) =>
        item === "separator" ? (
          <div key={`separator-${index}`} className="tray-menu-separator" role="separator" />
        ) : (
          <button
            key={item.key}
            type="button"
            className="tray-menu-item"
            role="menuitem"
            onClick={() => handleAction(item.key)}
          >
            {item.label}
          </button>
        ),
      )}
    </div>
  );
};

export default TrayMenu;
