import { BrowserWindow } from "electron";
import isDev from "electron-is-dev";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let miniPlayer: BrowserWindow | null = null;

/** 悬浮窗面板尺寸 */
const PANEL_WIDTH = 340;
const PANEL_HEIGHT = 58;

/** 面板四周留给自绘投影的透明边距：上沿不留（贴屏幕顶时不该有缝），只有下方放淡投影 */
const GUTTER_TOP = 0;
const GUTTER_X = 10;
const GUTTER_BOTTOM = 20;

/**
 * 迷你播放器窗口。
 *
 * 底板统一由页面绘制（半透明胶囊 + 1px 浅边框 + 自绘投影），窗口本身只负责
 * 逐像素透明和拖动区域。这样 Win / macOS / Linux 表现一致，也不再受
 * Windows「失焦禁用系统材质只留灰底」的限制（#9）。
 */
const createMiniPlayer = () => {
  miniPlayer = new BrowserWindow({
    title: "Biu Mini Player",
    show: true,
    // 阴影由页面在透明边距里画，系统投影关掉
    hasShadow: false,
    width: PANEL_WIDTH + GUTTER_X * 2,
    height: PANEL_HEIGHT + GUTTER_TOP + GUTTER_BOTTOM,
    resizable: false,
    // 形状（胶囊圆角）由页面绘制，不需要系统窗口圆角
    roundedCorners: false,
    center: true,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    titleBarOverlay: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      webSecurity: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: isDev,
      spellcheck: false,
    },
  });

  miniPlayer.webContents.setWindowOpenHandler(() => {
    return { action: "deny" };
  });

  miniPlayer.webContents.on("before-input-event", (event, input) => {
    if ((input.control || input.meta) && input.key.toLowerCase() === "r") {
      event.preventDefault();
    }
  });

  miniPlayer.webContents.on("context-menu", e => {
    e.preventDefault();
  });

  if (process.platform === "win32") {
    // 拦截 WM_INITMENU (0x0116) 消息，阻止系统菜单
    miniPlayer.hookWindowMessage(0x0116, () => {
      miniPlayer?.setEnabled(false);
      setTimeout(() => {
        miniPlayer?.setEnabled(true);
      }, 100);
      return true;
    });
  }

  const indexPath = path.resolve(__dirname, "../dist/web/index.html");
  miniPlayer.loadFile(indexPath, {
    hash: "mini-player",
    query: { gutter: `${GUTTER_TOP},${GUTTER_X},${GUTTER_BOTTOM}` },
  });
};

const destroyMiniPlayer = () => {
  if (miniPlayer) {
    if (!miniPlayer.isDestroyed()) {
      miniPlayer.destroy();
    }
    miniPlayer = null;
  }
};

export { miniPlayer, createMiniPlayer, destroyMiniPlayer };
