import { StoreNameMap } from "@shared/store";

/** 手动选用歌词后通知覆盖窗刷新（覆盖窗按当前曲目身份匹配，避免旧曲刷新干扰）。 */
export function broadcastLyricsCacheRefresh(bvid?: string, localKey?: string) {
  for (const channelName of ["play-list-store-sync-channel", "desktop-lyrics-sync-channel"]) {
    try {
      const channel = new BroadcastChannel(channelName);
      channel.postMessage({
        from: "main",
        type: "lyricsCacheRefresh",
        bvid,
        localKey,
        ts: Date.now(),
      });
      channel.close();
    } catch {
      // 无覆盖窗时静默忽略
    }
  }
}

export async function readLyricsCacheEntry(bvid: string, cid: string): Promise<MusicLyrics | undefined> {
  return readLyricsCacheByKey(`${bvid}-${cid}`);
}

export async function readLyricsCacheByKey(key: string): Promise<MusicLyrics | undefined> {
  if (!key) return undefined;
  const store = await window.electron.getStore(StoreNameMap.LyricsCache);
  return store?.[key];
}

let pendingUpdate: Promise<unknown> = Promise.resolve();

async function runSerialized<T>(task: () => Promise<T>): Promise<T> {
  if (typeof navigator !== "undefined" && navigator.locks) {
    return (await navigator.locks.request("biu:lyrics-cache", task)) as T;
  }
  const result = pendingUpdate.then(task, task);
  pendingUpdate = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** 与歌词写入共用同一把锁，避免清理操作和旧缓存快照并发恢复数据。 */
export function runLyricsCacheSerialized<T>(task: () => Promise<T>): Promise<T> {
  return runSerialized(task);
}

/** 所有窗口共用整份歌词缓存。锁内重读、合并并写入，返回原对象表示保留当前版本。 */
export async function updateLyricsCacheByKey(
  key: string,
  update: (previous?: MusicLyrics) => MusicLyrics | undefined,
): Promise<MusicLyrics | undefined> {
  if (!key) return Promise.resolve(undefined);

  return runSerialized(async () => {
    const store = await window.electron.getStore(StoreNameMap.LyricsCache);
    const previous = store?.[key];
    // 无 Web Locks 时，Promise 队列只能串行化当前窗口。覆盖窗仍显示结果，由主窗口统一落盘。
    if (!globalThis.navigator?.locks && /^#\/(mini-player|desktop-lyrics)(?:[/?]|$)/.test(window.location.hash)) {
      return previous;
    }
    const next = update(previous);
    if (next && next !== previous) await window.electron.setStore(StoreNameMap.LyricsCache, { ...store, [key]: next });
    return next;
  });
}

export function updateLyricsCacheEntry(
  bvid: string,
  cid: string,
  update: (previous?: MusicLyrics) => MusicLyrics | undefined,
): Promise<MusicLyrics | undefined> {
  return updateLyricsCacheByKey(`${bvid}-${cid}`, update);
}
