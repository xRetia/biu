import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/** 与 Electron 版双向同步的 localStorage 键（排除登录 token 等会话密钥）。 */
export const SYNC_LOCAL_STORAGE_KEYS = [
  "play-list-store",
  "play-current-time",
  "search-history",
  "favorites-cache",
  "fav-folder-items-cache",
  "bbp-playlist-cache",
  "full-screen-player-settings",
];

const LOCAL_UPDATED_AT_KEY = "__biu_ls_local_updated_at";
const SYNC_DEBOUNCE_MS = 500;

interface SyncResult {
  apply: [string, string][];
}

let rawSetItem: Storage["setItem"] | null = null;
let rawRemoveItem: Storage["removeItem"] | null = null;
let watchersInstalled = false;
let suppressWatch = false;
let syncTimer: number | null = null;
let syncing = false;
let syncAgain = false;

function isSyncedKey(key: string): boolean {
  return SYNC_LOCAL_STORAGE_KEYS.includes(key);
}

function collectEntries(): [string, string][] {
  const entries: [string, string][] = [];
  for (const key of SYNC_LOCAL_STORAGE_KEYS) {
    const value = localStorage.getItem(key);
    if (value !== null) entries.push([key, value]);
  }
  return entries;
}

function getLocalUpdatedAt(): number | null {
  const raw = localStorage.getItem(LOCAL_UPDATED_AT_KEY);
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function markLocalUpdatedAt(): void {
  rawSetItem?.call(localStorage, LOCAL_UPDATED_AT_KEY, String(Date.now()));
}

async function invokeSync(allowApply: boolean): Promise<void> {
  if (!isTauri()) return;
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  try {
    const result = await invoke<SyncResult>("legacy_local_storage_sync", {
      entries: collectEntries(),
      localUpdatedAt: getLocalUpdatedAt(),
      allowApply,
    });

    if (allowApply && Array.isArray(result?.apply) && result.apply.length > 0) {
      suppressWatch = true;
      try {
        for (const [key, value] of result.apply) {
          if (isSyncedKey(key)) rawSetItem?.call(localStorage, key, value);
        }
      } finally {
        suppressWatch = false;
      }
    }
  } catch (error) {
    console.warn("[legacy-local-storage] sync failed", error);
  } finally {
    syncing = false;
    if (syncAgain) {
      syncAgain = false;
      scheduleSync();
    }
  }
}

function scheduleSync(): void {
  if (syncTimer !== null) window.clearTimeout(syncTimer);
  syncTimer = window.setTimeout(() => {
    syncTimer = null;
    void invokeSync(false);
  }, SYNC_DEBOUNCE_MS);
}

function installWatchers(): void {
  if (watchersInstalled || typeof Storage === "undefined") return;
  watchersInstalled = true;
  rawSetItem = Storage.prototype.setItem;
  rawRemoveItem = Storage.prototype.removeItem;

  try {
    Storage.prototype.setItem = function (key: string, value: string) {
      rawSetItem?.call(this, key, value);
      if (!suppressWatch && this === window.localStorage && isSyncedKey(key)) {
        markLocalUpdatedAt();
        scheduleSync();
      }
    };
    Storage.prototype.removeItem = function (key: string) {
      rawRemoveItem?.call(this, key);
      if (!suppressWatch && this === window.localStorage && isSyncedKey(key)) {
        markLocalUpdatedAt();
        scheduleSync();
      }
    };
  } catch (error) {
    console.warn("[legacy-local-storage] watcher install failed", error);
  }
}

async function syncNow(allowApply: boolean): Promise<void> {
  if (!isTauri()) return;
  await invoke("legacy_local_storage_sync", {
    entries: collectEntries(),
    localUpdatedAt: getLocalUpdatedAt(),
    allowApply,
  });
}

async function handleQuitRequested(): Promise<void> {
  // 播放列表的节流落盘可能还有未刷新的快照，退出前先同步落盘再同步给旧版
  window.dispatchEvent(new Event("biu:flush-persist"));
  try {
    const { usePlayProgress } = await import("@/store/play-progress");
    usePlayProgress.getState().saveCurrentTime(true);
  } catch (error) {
    console.warn("[legacy-local-storage] save progress before quit failed", error);
  }
  try {
    await syncNow(false);
  } catch (error) {
    console.warn("[legacy-local-storage] sync before quit failed", error);
  }
  try {
    await invoke("app_quit");
  } catch (error) {
    console.warn("[legacy-local-storage] quit failed", error);
  }
}

/**
 * 启动时与 Electron 版做一次双向合并（导入 Electron 较新的数据，或把 Tauri 较新数据写回 Electron），
 * 之后监听 Tauri 侧对同步键的修改并防抖写回 Electron，使两个版本的播放队列/当前歌曲/进度等互通。
 */
export async function migrateLegacyLocalStorage(): Promise<void> {
  if (!isTauri()) return;
  installWatchers();
  await invokeSync(true);
  void listen("app-quit-requested", () => {
    void handleQuitRequested();
  }).catch(error => {
    console.warn("[legacy-local-storage] listen quit event failed", error);
  });
  window.addEventListener("beforeunload", () => {
    void invoke("legacy_local_storage_sync", {
      entries: collectEntries(),
      localUpdatedAt: getLocalUpdatedAt(),
      allowApply: false,
    }).catch(() => {});
  });
}
