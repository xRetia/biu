import { useEffect } from "react";

import { invoke } from "@tauri-apps/api/core";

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

/** 复刻旧 Electron 版托盘菜单的深色圆角菜单外观（样式参数取自旧版截图实测：118×209、圆角 8px、#1f1f1f）。 */
const TrayMenu = () => {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeMenu();
      }
    };
    const handleBlur = () => closeMenu();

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
    <div className="tray-menu" role="menu">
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
          box-sizing: border-box;
          width: 100vw;
          height: 100vh;
          padding: 13px 0 11px;
          border-radius: 8px;
          background: #1f1f1f;
          color: #e3e3e3;
          font-family: "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif;
          font-size: 12px;
          font-weight: 400;
          line-height: 28px;
          overflow: hidden;
          user-select: none;
          -webkit-user-select: none;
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
          background: #2d2d2d;
        }
        .tray-menu-item:active {
          background: #3a3a3a;
        }
        .tray-menu-separator {
          height: 1px;
          margin: 7px 0 9px;
          background: #5e5e5e;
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
