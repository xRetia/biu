import log from "@/common/utils/log";
import { addExternalBbpTracks } from "@/service/external-playlist-bbp";
import { addExternalFavItems } from "@/service/external-playlist-fav";
import { matchExternalPlaylist, type MatchResultItem } from "@/service/external-playlist-match";
import { getFavResourceIds } from "@/service/fav-resource";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";

/** 同一收藏夹/歌单只允许一个后台任务，避免恢复/手动触发时重复请求 */
const runningTasks = new Map<string, Promise<void>>();
/** 用户主动停止的任务 key：后台循环检测到后尽快退出，并跳过收尾的 favPending→favFailed 标记 */
const cancelledTasks = new Set<string>();

/** 停止某个导入任务的后台写入/搜索 */
export function stopExternalPlaylistBackgroundSearch(taskKey: string | number): void {
  const key = String(taskKey);
  cancelledTasks.add(key);
  useExternalPlaylistImportStore.getState().markCancelled(key);
  if (!runningTasks.get(key)) {
    useExternalPlaylistImportStore.getState().finishTask(key);
    cancelledTasks.delete(key);
  }
}

/** 后台搜索进度写入 store 的最小间隔：避免上千首歌每首写一次 localStorage */
const PROGRESS_WRITE_INTERVAL_MS = 3000;
/** 收藏夹写入进度写入间隔 */
const FAV_PROGRESS_WRITE_INTERVAL_MS = 1000;
/** 匹配结果攒够多少首再写一次 store：搜索页可看到分批刷新，也避免每首重写整份任务 */
const RESULT_BATCH_SIZE = 10;

/** 后台把匹配结果写入目标（B 站收藏夹或 BBPlayer 歌单），并把进度/失败状态回写任务 */
async function writeFavoriteMatches(taskKey: string | number, matches: MatchResultItem[], shouldStop?: () => boolean) {
  const key = String(taskKey);
  const task = useExternalPlaylistImportStore.getState().tasks[key];
  const isBbp = task?.target === "bbplayer" && Boolean(task.bbpId);
  const validMatches = matches.filter(item => (isBbp ? Boolean(item.bvid) : Boolean(item.aid)));
  const invalidSongs = matches.filter(item => !(isBbp ? Boolean(item.bvid) : Boolean(item.aid))).map(item => item.song);
  if (!validMatches.length && !invalidSongs.length) return { successCount: 0, failedCount: 0, blocked: false };

  const store = useExternalPlaylistImportStore.getState();
  store.updateFavProgress(key, 0, validMatches.length);
  const failedSongs = [...invalidSongs];
  /** 本次实际尝试写入的歌曲（含无有效 aid/bvid 的失败项），停止时未尝试项保持 favPending */
  const attemptedSongs: ExternalPlaylistItem[] = [...invalidSongs];
  let lastProgressAt = Date.now();

  const onProgress = (done: number, total: number) => {
    const now = Date.now();
    if (done < total && now - lastProgressAt < FAV_PROGRESS_WRITE_INTERVAL_MS) return;
    lastProgressAt = now;
    useExternalPlaylistImportStore.getState().updateFavProgress(key, done, total);
  };

  if (isBbp && task?.bbpId) {
    const added = await addExternalBbpTracks(task.bbpId, validMatches, onProgress, {
      onFailed: item => {
        attemptedSongs.push(item.song);
        failedSongs.push(item.song);
      },
      onSuccess: item => {
        attemptedSongs.push(item.song);
      },
      shouldStop,
    });
    useExternalPlaylistImportStore.getState().applyFavWriteResults(key, failedSongs, attemptedSongs);
    log.info(
      `[external-playlist] 后台写入 BBPlayer 歌单 ${task.bbpId}：${validMatches.length} 首，新增 ${added.successCount} 首${
        added.skippedCount ? `，已存在跳过 ${added.skippedCount} 首` : ""
      }${added.failedCount ? `，失败 ${added.failedCount} 首` : ""}${added.blocked ? "（遇到服务端拒绝，已停止写入）" : ""}${
        added.stopped ? "（用户已停止）" : ""
      }`,
    );
    return {
      successCount: added.successCount + added.skippedCount,
      failedCount: added.failedCount + invalidSongs.length,
      blocked: Boolean(added.blocked),
    };
  }

  const mediaId = task?.mediaId ?? Number(taskKey);
  const added = await addExternalFavItems(mediaId, validMatches, onProgress, {
    onFailed: item => {
      attemptedSongs.push(item.song);
      failedSongs.push(item.song);
    },
    onSuccess: item => {
      attemptedSongs.push(item.song);
    },
    shouldStop,
  });

  useExternalPlaylistImportStore.getState().applyFavWriteResults(key, failedSongs, attemptedSongs);
  log.info(
    `[external-playlist] 后台写入收藏夹 ${mediaId}：${validMatches.length} 首，成功 ${added.successCount} 首${
      added.failedCount ? `，失败 ${added.failedCount} 首` : ""
    }${added.blocked ? "（遇到服务端验证，已停止写入）" : ""}${added.stopped ? "（用户已停止）" : ""}`,
  );

  return {
    successCount: added.successCount,
    failedCount: added.failedCount + invalidSongs.length,
    blocked: Boolean(added.blocked),
  };
}

/**
 * 启动（或恢复）某个外部歌单收藏夹的后台任务。
 *
 * 顺序：
 * 1. 先把已经匹配但尚未写入收藏夹的歌曲批量写入；
 * 2. 再对剩余 pending 歌曲做全站搜索补全；
 * 3. 新匹配到的歌曲继续写入收藏夹。
 *
 * 整个过程不阻塞 UI，任务状态和进度写入持久化 store，侧边栏黄色感叹号与搜索页据此展示。
 */
export function startExternalPlaylistBackgroundSearch(taskKey: string | number): Promise<void> {
  const key = String(taskKey);
  const running = runningTasks.get(key);
  if (running) return running;

  const task = useExternalPlaylistImportStore.getState().tasks[key];
  if (!task) return Promise.resolve();

  const pendingRecords = task.records.filter(record => record.status === "pending");
  const favMatches = task.records
    .filter(record => record.status === "matched" && record.favPending && record.match)
    .map(record => record.match!);

  if (!pendingRecords.length && !favMatches.length) {
    useExternalPlaylistImportStore.getState().finishTask(key);
    return Promise.resolve();
  }

  const store = useExternalPlaylistImportStore.getState();
  store.markSearchStarted(key, pendingRecords.length);
  if (favMatches.length) store.updateFavProgress(key, 0, favMatches.length);

  const shouldStop = () => cancelledTasks.has(key);

  let lastProgressAt = 0;
  /** 逐首结果先攒一小批再写 store，搜索页能边搜边看到新匹配，同时避免每首写一次 localStorage */
  const pendingResults = new Map<number, MatchResultItem>();
  const flushPendingResults = () => {
    if (!pendingResults.size) return;
    const items = [...pendingResults.values()];
    pendingResults.clear();
    useExternalPlaylistImportStore.getState().applySearchResults(
      key,
      items.filter(item => item.matched),
      items.filter(item => !item.matched),
      false,
    );
  };

  const promise = (async () => {
    try {
      let favBlocked = false;
      if (favMatches.length) {
        const initialWrite = await writeFavoriteMatches(key, favMatches, shouldStop);
        favBlocked = initialWrite.blocked;
      }

      if (pendingRecords.length && !shouldStop()) {
        // 收藏接口被风控不影响全站搜索补全：照常搜索匹配，但暂停自动写入收藏夹，
        // 新匹配项在 finally 中转为 favFailed，供用户稍后通过「补全收藏夹」一次性写入。
        const result = await matchExternalPlaylist(
          pendingRecords.map(record => record.song),
          (done, total) => {
            const now = Date.now();
            if (done < total && now - lastProgressAt < PROGRESS_WRITE_INTERVAL_MS) return;
            lastProgressAt = now;
            useExternalPlaylistImportStore.getState().updateProgress(key, done, total);
          },
          {
            directSearch: true,
            shouldStop,
            onResult: (item, index) => {
              pendingResults.set(index, item);
              if (pendingResults.size >= RESULT_BATCH_SIZE) flushPendingResults();
            },
          },
        );

        flushPendingResults();
        useExternalPlaylistImportStore.getState().applySearchResults(key, result.matched, result.unmatched);

        if (result.matched.length && !favBlocked && !shouldStop()) {
          await writeFavoriteMatches(key, result.matched, shouldStop);
        }
      }
    } catch (error) {
      log.warn(`[external-playlist] 后台处理失败：taskKey=${key}`, error);
    } finally {
      const cancelled = cancelledTasks.has(key);
      const current = useExternalPlaylistImportStore.getState().tasks[key];
      if (current && !cancelled) {
        for (const record of current.records) {
          if (record.status === "matched" && record.favPending) {
            useExternalPlaylistImportStore.getState().markFavFailed(key, record.song);
          }
        }
      }
      useExternalPlaylistImportStore.getState().finishTask(key);
      runningTasks.delete(key);
      cancelledTasks.delete(key);
    }
  })();

  runningTasks.set(key, promise);
  return promise;
}

/**
 * 按收藏夹当前内容，补写缺失的匹配歌曲。
 * 收藏接口 412 导致旧任务只有一部分歌曲时，页面可点「补全收藏夹」：
 * 先读收藏夹已有的 aid 集合，再只收藏缺失的匹配结果，避免重复收藏。
 */
export async function repairExternalPlaylistFavFolder(
  taskKey: string | number,
  onProgress?: (done: number, total: number) => void,
): Promise<{ missing: number; successCount: number; failedCount: number; blocked?: boolean }> {
  const key = String(taskKey);
  const task = useExternalPlaylistImportStore.getState().tasks[key];
  if (!task) return { missing: 0, successCount: 0, failedCount: 0 };
  const records = task.records;

  if (task.target === "bbplayer" && task.bbpId) {
    const matched = records
      .filter(record => !record.removed && record.status === "matched" && record.match?.bvid)
      .map(record => record.match!);
    if (!matched.length) {
      return { missing: 0, successCount: 0, failedCount: 0 };
    }
    const added = await addExternalBbpTracks(task.bbpId, matched, onProgress, {
      onFailed: item => {
        useExternalPlaylistImportStore.getState().markFavFailed(key, item.song);
      },
      onSuccess: item => {
        useExternalPlaylistImportStore.getState().markFavSuccess(key, item.song);
      },
    });
    const missing = added.successCount + added.failedCount;
    log.info(
      `[external-playlist] 补全 BBPlayer 歌单 ${task.bbpId}：新增 ${added.successCount} 首${
        added.failedCount ? `，失败 ${added.failedCount} 首` : ""
      }${added.skippedCount ? `，已存在 ${added.skippedCount} 首` : ""}${added.blocked ? "（遇到服务端拒绝，已停止）" : ""}`,
    );
    return { missing, successCount: added.successCount, failedCount: added.failedCount, blocked: added.blocked };
  }

  const mediaId = task.mediaId;
  const idsRes = await getFavResourceIds({ media_id: mediaId, platform: "web" });
  if (idsRes.code !== 0 || !idsRes.data) {
    throw new Error(idsRes.message || "读取收藏夹内容失败，请稍后重试");
  }

  const existingIds = new Set(idsRes.data.map(item => item.id));
  const missingRecords = records.filter(
    record => !record.removed && record.status === "matched" && record.match?.aid && !existingIds.has(record.match.aid),
  );
  if (!missingRecords.length) {
    return { missing: 0, successCount: 0, failedCount: 0 };
  }

  // 成功/失败状态完全以 addExternalFavItems 的逐条回调为准，
  // 不再按「不在 failedKeys 里即成功」反推（回调与计数不一致时会把未写入项误标成功）
  const added = await addExternalFavItems(
    mediaId,
    missingRecords.map(record => record.match!),
    onProgress,
    {
      onFailed: item => {
        useExternalPlaylistImportStore.getState().markFavFailed(key, item.song);
      },
      onSuccess: item => {
        useExternalPlaylistImportStore.getState().markFavSuccess(key, item.song);
      },
    },
  );

  log.info(
    `[external-playlist] 补全收藏夹 ${mediaId}：缺失 ${missingRecords.length} 首，成功 ${added.successCount} 首${
      added.failedCount ? `，失败 ${added.failedCount} 首` : ""
    }${added.blocked ? "（遇到服务端验证/风控，已停止）" : ""}`,
  );

  return { missing: missingRecords.length, ...added };
}

/**
 * 应用启动/侧边栏挂载时恢复未完成的后台任务：
 * 上次退出时还在 searching 的任务继续写入收藏夹/搜索；没有剩余工作的任务直接结束。
 */
export function resumeExternalPlaylistSearches(): void {
  const { tasks } = useExternalPlaylistImportStore.getState();
  for (const [taskKey, task] of Object.entries(tasks)) {
    if (task.status !== "searching") continue;
    const hasPendingSearch = task.records.some(record => record.status === "pending");
    const hasPendingFavorites = task.records.some(record => record.status === "matched" && record.favPending);
    if (!hasPendingSearch && !hasPendingFavorites) {
      useExternalPlaylistImportStore.getState().finishTask(taskKey);
      continue;
    }
    void startExternalPlaylistBackgroundSearch(taskKey);
  }
}
