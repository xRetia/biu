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

type Selected = Pick<MusicLyrics, "tLyrics" | "edited" | "offset"> & { lyrics: string };

/**
 * 换上用户选择的歌词。choose 在缓存锁内拿到此刻的歌词，返回 undefined 表示不再适合写入。
 * 换了歌词后，改过的标记随之清除，除非 choose 明确保留。
 */
export async function replaceLyrics(
  key: string,
  bvid: string | undefined,
  choose: (previous: MusicLyrics | undefined) => Selected | undefined,
) {
  let written = false;
  await updateLyricsCacheByKey(key, previous => {
    const next = choose(previous);
    if (!next) return previous;
    written = true;
    return {
      ...previous,
      tLyrics: undefined,
      edited: undefined,
      ...next,
      externalSource: "user",
      externalBindingKey: undefined,
    };
  });
  if (written) broadcastLyricsCacheRefresh(bvid, bvid ? undefined : key);
  return written;
}

/** 用户主动选择的版本优先于自动搜歌。 */
export function saveSelectedLyrics(
  key: string,
  bvid: string | undefined,
  lyrics: string,
  tLyrics?: string,
  edited?: boolean,
) {
  return replaceLyrics(key, bvid, () => ({ lyrics, tLyrics, edited: edited || undefined }));
}

/**
 * 保存逐句修改。edit 在缓存锁内拿到最新的歌词，缓存里还没有歌词时拿到 undefined。
 * 它返回 undefined 表示改不上去，此时什么也不写。
 */
export async function saveEditedLyrics(
  key: string,
  bvid: string | undefined,
  edit: (current: MusicLyrics | undefined) => { lyrics: string; tLyrics?: string } | undefined,
) {
  let saved: MusicLyrics | undefined;
  await updateLyricsCacheByKey(key, previous => {
    const text = edit(previous?.lyrics ? previous : undefined);
    if (!text) return previous;
    saved = { ...previous, ...text, externalSource: "user", externalBindingKey: undefined, edited: true };
    return saved;
  });
  if (saved) broadcastLyricsCacheRefresh(bvid, bvid ? undefined : key);
  return saved;
}

/** 逐字搜索可能比视频提取或手动选词更晚返回。只给发起搜索时的同一份原文和译文升级。 */
export async function saveWordUpgrade(
  key: string,
  cached: MusicLyrics,
  sourceKey: string,
  replacement?: { lyrics: string; tLyrics: string },
) {
  let applied = false;
  const entry = await updateLyricsCacheByKey(key, previous => {
    if (
      !previous ||
      previous.externalSource === "user" ||
      previous.lyrics !== cached.lyrics ||
      previous.tLyrics !== cached.tLyrics ||
      previous.externalSource !== cached.externalSource ||
      previous.externalBindingKey !== cached.externalBindingKey
    )
      return previous;
    applied = true;
    return { ...previous, ...replacement, wordsChecked: true, wordsCheckedWith: sourceKey };
  });
  return { entry, applied };
}
