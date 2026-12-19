import { invoke, isTauri } from "@tauri-apps/api/core";

/** 旧数据存在时也不覆盖的键：token 需与当前 cookie 会话保持一致 */
const PRESERVE_NEW_KEYS = new Set(["user-token"]);

/**
 * 迁移旧 Electron 版（file:// 源）的 localStorage 数据到当前 WebView2 源。
 * 除 refresh token 外，旧版数据会覆盖当前值（旧 Electron 版为主数据），
 * Rust 侧迁移完成后写标记文件，仅执行一次。
 */
export async function migrateLegacyLocalStorage(): Promise<void> {
  if (!isTauri()) return;
  try {
    const entries = await invoke<[string, string][]>("legacy_local_storage");
    if (!Array.isArray(entries) || entries.length === 0) return;
    for (const [key, value] of entries) {
      if (typeof key !== "string" || typeof value !== "string") continue;
      if (PRESERVE_NEW_KEYS.has(key) && localStorage.getItem(key) !== null) continue;
      localStorage.setItem(key, value);
    }
  } catch (error) {
    console.error("[legacy-local-storage] migrate failed", error);
  }
}
