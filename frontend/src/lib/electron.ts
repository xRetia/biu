import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

function detectPlatform(): AppPlatForm {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (ua.includes("Mac")) return "macos";
  if (ua.includes("Win")) return "windows";
  return "linux";
}

function subscribeEvent<T>(event: string, callback: (payload: T) => void): () => void {
  let unlisten: UnlistenFn | undefined;
  let disposed = false;

  void listen<T>(event, payload => {
    if (!disposed) callback(payload.payload);
  })
    .then(off => {
      if (disposed) off();
      else unlisten = off;
    })
    .catch(() => {});

  return () => {
    disposed = true;
    try {
      unlisten?.();
    } catch {
      // 忽略取消订阅失败
    }
  };
}

const tauriElectron = {
  getStore: (name: string) => invoke("store_get", { name }),
  setStore: (name: string, value: unknown) => invoke("store_set", { name, value }),
  clearStore: (name: string) => invoke("store_clear", { name }),
  getPlatform: () => detectPlatform(),
  getSystemVersion: () => (typeof navigator !== "undefined" ? navigator.userAgent : ""),
  getAppVersion: () => invoke<string>("app_version"),
  isDev: () => Promise.resolve(false),
  isSupportAutoUpdate: () => false,
  checkAppUpdate: () => Promise.resolve({ isUpdateAvailable: false }),
  getFonts: () => invoke<Array<{ familyName?: string }>>("get_fonts"),
  updatePlaybackState: () => {},
  navigate: (cb: (path: string) => void) => subscribeEvent<string>("navigate", cb),
  onPlayerCommand: (cb: (cmd: "prev" | "next" | "toggle") => void) =>
    subscribeEvent<"prev" | "next" | "toggle">("player-command", cb),
  onShortcutCommand: (cb: (cmd: ShortcutCommand) => void) => subscribeEvent<ShortcutCommand>("shortcut-command", cb),
  minimizeWindow: () => {
    void invoke("window_minimize");
  },
  toggleMaximizeWindow: () => {
    void invoke("window_toggle_maximize");
  },
  closeWindow: () => {
    void invoke("window_close");
  },
  isMaximized: () => invoke<boolean>("window_is_maximized"),
  onWindowMaximizeChange: (cb: (isMaximized: boolean) => void) => {
    let disposed = false;
    let last: boolean | undefined;

    const check = async () => {
      if (disposed) return;
      try {
        const value = await invoke<boolean>("window_is_maximized");
        if (!disposed && value !== last) {
          last = value;
          cb(value);
        }
      } catch {
        // 忽略查询失败
      }
    };

    void check();
    const timer = window.setInterval(() => void check(), 400);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  },
  getCookie: () => Promise.resolve(undefined),
} as unknown as ElectronAPI;

export function getElectron(): ElectronAPI | undefined {
  if (typeof window === "undefined" || !isTauri()) return undefined;
  return tauriElectron;
}
