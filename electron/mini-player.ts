import { BrowserWindow } from "electron";
import isDev from "electron-is-dev";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { appSettingsStore } from "./store";
import { getDesktopMaterial } from "./system-material";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let miniPlayer: BrowserWindow | null = null;

/** 当前窗口用的模糊引擎：glasstron accent 路径 / 原生 backgroundMaterial / 页面自绘 */
let blurEngine: "css" | "glasstron" | "native" = "css";

/** 悬浮窗面板尺寸：窗口 = 面板，材质/底色直接铺满，不再内嵌一层 CSS 胶囊 */
const PANEL_WIDTH = 340;
const PANEL_HEIGHT = 88;

// Accent 材质覆盖整个窗口，不能留出会显示矩形底色的边距。
const PANEL_MARGIN = 0;

/** 纯色底板对应的窗口底色（深色不是纯黑，压住屏幕边缘更舒服） */
const SOLID_BACKGROUND: Record<"light" | "dark", string> = {
  light: "#FAFAFC",
  dark: "#1A1A1E",
};

/** 桌面实时材质：Win11 亚克力 / macOS vibrancy，其余平台（Win10、Linux）没有 */
const desktopMaterial = getDesktopMaterial();

/**
 * glasstron（@jellybrick fork）带预编译的 dwm 原生插件，走
 * SetWindowCompositionAttribute 的 accent 亚克力路径，不经过 Electron 的
 * backgroundMaterial。加载失败时回退原生路径，功能不缺席只是表现退回平台行为。
 */
async function loadGlasstron() {
  try {
    const mod = await import("@jellybrick/glasstron");
    return mod.BrowserWindow as typeof BrowserWindow;
  } catch (error) {
    console.warn("[mini-player] glasstron 加载失败，回退系统材质：", error);
    return null;
  }
}

/** 挂在 BrowserWindow 上的 glasstron 扩展（运行时由 glasstron 注入） */
interface GlasstronWindow extends BrowserWindow {
  blurType?: string;
  setBlur?: (blur: boolean) => Promise<void>;
  getDWM?: () => {
    setAcrylic: (tint: number) => void;
    setWindowCompositionAttribute: (mode: number, tint: number) => void;
  };
}

/**
 * accent 亚克力的色调（COLORREF = 0x00BBGGRR）。
 * glasstron 的 setAcrylic() 默认用 0x404040 —— alpha 0x40 的深灰，
 * 糊完桌面后再压一层深灰蒙版，面板看着发暗（#9 真机反馈）。
 * 改成 alpha=0：只保留模糊，不叠任何色调。
 */
const ACRYLIC_TINT = 0x00ffffff;

/**
 * 直接调 DWM 句柄设 accent 亚克力，绕开 glasstron setBlur() 里的默认深灰 tint。
 */
function applyAcrylic(win: GlasstronWindow) {
  win.blurType = "acrylic";
  const dwm = win.getDWM?.();
  if (!dwm) {
    void win.setBlur?.(true);
    return false;
  }
  dwm.setAcrylic(ACRYLIC_TINT);
  return true;
}

/**
 * 切换悬浮窗底板。
 *
 * 原生路径：亚克力由 DWM 合成，实时糊「此刻窗口后面的画面」，零开销；
 * 代价是 Win11 在窗口失焦时会禁用材质只留灰底（系统设计，Electron 无受支持 API 绕开），
 * 且投影只有开/关。这就是 #9 引入 glasstron 路径的原因。
 *
 * glasstron 路径（方案 D）：窗口逐像素透明，模糊走 accent 亚克力；
 * 阴影改由页面在透明边距里自绘，强度可调。
 *
 * Win10 / Linux 没有任何系统材质，窗口保持透明，底板由页面画（见 .mini-panel--css）：
 * 一层接近不透明的磨砂渐变，否则桌面会直接透过 20% 的亚克力色调，字根本读不清。
 */
export function applyMiniPlayerBackdrop(mode: MiniPlayerBackdrop) {
  if (!miniPlayer || miniPlayer.isDestroyed()) return;

  if (blurEngine === "glasstron") {
    const glass = miniPlayer as GlasstronWindow;
    if (mode === "acrylic") {
      try {
        applyAcrylic(glass);
      } catch (error) {
        console.warn("[mini-player] accent 亚克力切换失败，回退 setBlur：", error);
        void glass.setBlur?.(true);
      }
    } else {
      void glass.setBlur?.(false);
    }
    return;
  }

  if (mode === "acrylic" && desktopMaterial === "acrylic") {
    miniPlayer.setBackgroundMaterial("acrylic");
    miniPlayer.setBackgroundColor("#00000000");
    return;
  }

  miniPlayer.setBackgroundMaterial("none");

  if (process.platform === "darwin") {
    // 纯色底板下必须摘掉 vibrancy，否则实色下面还糊着桌面
    miniPlayer.setVibrancy(mode === "acrylic" ? "under-window" : null);
  }

  if (desktopMaterial === "none") {
    // 没有材质的窗口始终透明，纯色底板也交给页面画，四角才能是圆的
    miniPlayer.setBackgroundColor("#00000000");
    return;
  }

  miniPlayer.setBackgroundColor(mode === "acrylic" ? "#00000000" : SOLID_BACKGROUND[mode]);
}

/** 读取持久化的底板模式，窗口创建时就按它设置，避免开机先闪一下亚克力 */
function persistedBackdrop(): MiniPlayerBackdrop {
  const value = appSettingsStore.get("appSettings.miniPlayerBackdrop");
  return value === "light" || value === "dark" ? value : "acrylic";
}

const createMiniPlayer = async () => {
  const backdrop = persistedBackdrop();
  const glassWindow = process.platform === "win32" && desktopMaterial === "acrylic" ? await loadGlasstron() : null;

  if (glassWindow && backdrop === "acrylic") {
    blurEngine = "glasstron";
    miniPlayer = new glassWindow({
      title: "Biu Mini Player",
      show: true,
      // 系统阴影画不了透明窗口；阴影由页面在边距里自绘
      hasShadow: false,
      width: PANEL_WIDTH + PANEL_MARGIN * 2,
      height: PANEL_HEIGHT + PANEL_MARGIN * 2,
      resizable: false,
      // Win11 给透明窗口也保留系统圆角，材质按圆角矩形裁切
      roundedCorners: true,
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
    const glass = miniPlayer as GlasstronWindow;
    try {
      applyAcrylic(glass);
    } catch (error) {
      console.warn("[mini-player] accent 亚克力设置失败，回退 setBlur：", error);
      void glass.setBlur?.(true);
    }
  } else {
    blurEngine = desktopMaterial === "none" ? "css" : "native";
    miniPlayer = new BrowserWindow({
      title: "Biu Mini Player",
      show: true,
      // 阴影交给系统：材质窗口自带投影，且按窗口形状（含圆角）裁切，不会在面板里留脏边
      hasShadow: true,
      width: PANEL_WIDTH,
      height: PANEL_HEIGHT,
      resizable: false,
      // 保留 Win11 默认圆角：材质只能沿窗口矩形（带系统圆角）整块绘制，这正是我们要的形状
      roundedCorners: true,
      center: true,
      // 隐藏窗口标题栏和窗口按钮
      frame: false,
      // 系统材质（Win11 亚克力 / macOS vibrancy）必须 opaque 才拿得到；
      // 没有材质的平台保持逐像素透明，由页面自己把底板画出来
      transparent: desktopMaterial === "none",
      backgroundColor: desktopMaterial === "none" || backdrop === "acrylic" ? "#00000000" : SOLID_BACKGROUND[backdrop],
      backgroundMaterial: desktopMaterial === "acrylic" && backdrop === "acrylic" ? "acrylic" : "none",
      vibrancy: desktopMaterial === "vibrancy" && backdrop === "acrylic" ? "under-window" : undefined,
      visualEffectState: desktopMaterial === "vibrancy" && backdrop === "acrylic" ? "active" : undefined,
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
  }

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
  // 告诉页面底板怎么画：system=窗口有系统材质只叠色调；custom=glasstron 自绘框（面板内缩 + 自绘阴影）；
  // none=整块底板由页面画
  const materialParam = blurEngine === "glasstron" ? "custom" : desktopMaterial === "none" ? "none" : "system";
  const extraQuery: Record<string, string> = materialParam === "custom" ? { margin: String(PANEL_MARGIN) } : {};
  miniPlayer.loadFile(indexPath, {
    hash: "mini-player",
    query: { material: materialParam, ...extraQuery },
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
