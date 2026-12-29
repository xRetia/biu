import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import type { MatchResultItem } from "@/service/external-playlist-match";

/** 导入目标：B 站收藏夹或 BBPlayer 共享歌单 */
export type ExternalPlaylistImportTarget = "bilibili" | "bbplayer";

/** 单首外部歌曲在导入收藏夹/歌单后的匹配状态 */
export interface ExternalPlaylistImportRecord {
  /** 原平台歌曲信息 */
  song: ExternalPlaylistItem;
  /**
   * matched：已匹配到 B 站视频
   * pending：等待后台全站搜索补全
   * unmatched：搜索完成但未匹配到足够可信的视频
   */
  status: "matched" | "pending" | "unmatched";
  /** 匹配成功但加入 B 站收藏夹时失败（412/网络等），需后续重试 */
  favFailed?: boolean;
  /** 匹配成功但收藏夹写入仍在后台进行，尚未确认完成 */
  favPending?: boolean;
  /** 匹配结果（含 B 站视频信息，未匹配时也可能是低分候选） */
  match?: MatchResultItem;
  /** 用户在创建收藏夹前主动从匹配列表移除（不收藏，不计入已匹配/未匹配统计） */
  removed?: boolean;
}

/** 一次“外部歌单 → B 站收藏夹”导入任务 */
export interface ExternalPlaylistImportTask {
  /** B 站收藏夹 mediaId；BBPlayer 目标为 0 */
  mediaId: number;
  /** 导入目标；旧持久化任务没有该字段时按 bilibili 兼容 */
  target?: ExternalPlaylistImportTarget;
  /** BBPlayer 歌单 id（target=bbplayer） */
  bbpId?: string;
  /** 原平台歌单 id */
  playlistId: string;
  title: string;
  source: ExternalPlaylist["source"];
  coverUrl?: string;
  /** 与原歌单曲目一一对应，用于展示每首歌最终匹配到的视频 */
  records: ExternalPlaylistImportRecord[];
  /** searching：后台写入收藏夹/搜索补全中；done：已结束 */
  status: "searching" | "done";
  /** 后台搜索进度（只统计待搜索歌曲） */
  progress: { done: number; total: number };
  /** 当前后台写入收藏夹的进度 */
  favProgress?: { done: number; total: number };
  /** 用户主动停止导入 */
  cancelled?: boolean;
  /** 导入结果弹窗是否已查看（自动弹出只弹一次） */
  resultSeen?: boolean;
  createdAt: number;
  updatedAt: number;
}

interface State {
  /** mediaId（字符串）→ 导入任务；持久化后重启仍可恢复后台搜索 */
  tasks: Record<string, ExternalPlaylistImportTask>;
  /** B 站视频 bvid → 原平台歌曲信息，用于播放时优先绑定原平台歌词 */
  bindings: Record<string, ExternalPlaylistLyricBinding>;
}

interface Action {
  /** 收藏夹创建成功后写入导入任务与歌词绑定 */
  createTask: (params: {
    /** B 站收藏夹 mediaId；BBPlayer 目标传 0 */
    mediaId: number;
    /** 导入目标，默认 bilibili */
    target?: ExternalPlaylistImportTarget;
    /** BBPlayer 歌单 id（target=bbplayer 时必填） */
    bbpId?: string;
    playlist: ExternalPlaylist;
    matched: MatchResultItem[];
    unmatched: MatchResultItem[];
    /** 用户在结果页手动移除、不参与收藏的歌曲 */
    removed?: MatchResultItem[];
  }) => ExternalPlaylistImportTask;
  /** 后台搜索开始/恢复时更新状态 */
  markSearchStarted: (mediaId: number | string, total: number) => void;
  /** 后台搜索进度 */
  updateProgress: (mediaId: number | string, done: number, total: number) => void;
  /** 后台收藏夹/歌单写入进度 */
  updateFavProgress: (mediaId: number | string, done: number, total: number) => void;
  /** 后台搜索结果写回对应歌曲（final=false 时用于逐批刷新，不结束任务） */
  applySearchResults: (
    mediaId: number | string,
    matched: MatchResultItem[],
    unmatched: MatchResultItem[],
    final?: boolean,
  ) => void;
  /** 一批收藏夹/歌单写入结束：清除 favPending，并标记失败项（传 attemptedSongs 时只处理尝试过的歌曲） */
  applyFavWriteResults: (
    mediaId: number | string,
    failedSongs: ExternalPlaylistItem[],
    attemptedSongs?: ExternalPlaylistItem[],
  ) => void;
  /** 结束任务（无待搜索歌曲或搜索异常退出） */
  finishTask: (mediaId: number | string) => void;
  /** 标记任务已被用户主动停止 */
  markCancelled: (mediaId: number | string) => void;
  /** 标记导入结果弹窗已查看 */
  markResultSeen: (mediaId: number | string) => void;
  /** 记录某首歌加入收藏夹/歌单失败，后续可重试 */
  markFavFailed: (mediaId: number | string, song: ExternalPlaylistItem) => void;
  /** 清除收藏失败标记 */
  clearFavFailed: (mediaId: number | string, song: ExternalPlaylistItem) => void;
  /** 确认某首歌已写入收藏夹/歌单 */
  markFavSuccess: (mediaId: number | string, song: ExternalPlaylistItem) => void;
  /** 为缺失封面的匹配结果补写封面（旧任务/旧缓存兼容） */
  setMatchCover: (mediaId: number | string, index: number, cover: string) => void;
  /** 写入一组匹配结果的歌词绑定 */
  setBindingsFromMatches: (matches: MatchResultItem[], source?: ExternalPlaylist["source"]) => void;
}

const songKey = (song: ExternalPlaylistItem) =>
  `${song.title}\u0000${song.artist}\u0000${song.duration ?? ""}\u0000${song.sourceId ?? ""}`;

/** 按对象引用或歌曲字段在任务记录里找原歌单中的那首 */
function findRecordBySong(records: ExternalPlaylistImportRecord[], song: ExternalPlaylistItem) {
  return records.find(record => record.song === song) ?? records.find(record => songKey(record.song) === songKey(song));
}

const toBinding = (song: ExternalPlaylistItem, source: ExternalPlaylist["source"]): ExternalPlaylistLyricBinding => ({
  source,
  sourceId: song.sourceId,
  title: song.title,
  translatedTitle: song.translatedTitle,
  artist: song.artist,
  duration: song.duration,
});

/**
 * 合并同一 bvid 的新旧歌词绑定：
 * - 已有非 manual 平台绑定时不被 manual 覆盖（手动歌单没有上游歌曲 ID，覆盖会让原平台精确歌词失效）；
 * - source 与 sourceId 必须来自同一平台，只有同平台重新匹配且新结果缺 ID 时才沿用旧 ID。
 */
function mergeBinding(
  previous: ExternalPlaylistLyricBinding | undefined,
  next: ExternalPlaylistLyricBinding,
): ExternalPlaylistLyricBinding {
  const updatedAt = Date.now();
  if (previous && previous.source !== "manual" && next.source === "manual") {
    return { ...previous, updatedAt };
  }
  return {
    ...next,
    sourceId: next.sourceId ?? (previous?.source === next.source ? previous.sourceId : undefined),
    updatedAt,
  };
}

/**
 * 找出与初始匹配结果对应的歌曲。
 * matchExternalPlaylist 会原样携带传入的 song 对象，因此优先按对象引用匹配；
 * 对经过持久化/重新构造的调用再退回歌曲字段 key。
 */
function findResult(
  song: ExternalPlaylistItem,
  results: Map<ExternalPlaylistItem, MatchResultItem>,
  fallbackResults: Map<string, MatchResultItem>,
) {
  return results.get(song) ?? fallbackResults.get(songKey(song));
}

function buildResultsMap(items: MatchResultItem[]) {
  const byRef = new Map<ExternalPlaylistItem, MatchResultItem>();
  const byKey = new Map<string, MatchResultItem>();
  for (const item of items) {
    byRef.set(item.song, item);
    if (!byKey.has(songKey(item.song))) byKey.set(songKey(item.song), item);
  }
  return { byRef, byKey };
}

/** 判断未匹配项是否值得交给后台重试：待全站搜索或搜索请求失败 */
const shouldRetryInBackground = (item: MatchResultItem) => !item.matched && (item.pendingSearch || item.searchFailed);

/**
 * 持久化时只保留最近几个已结束任务，避免反复导入后 `external-playlist-imports`
 * 不断膨胀占满 localStorage（实测多个千首歌单任务会超过配额，导致创建收藏夹报错）。
 * 正在运行的任务全部保留，确保后台任务可恢复。
 */
const MAX_PERSISTED_TASKS = 3;
/** 持久化最多保留的歌词绑定数量：超出后按最近更新时间淘汰，避免长期导入撑爆 localStorage */
const MAX_PERSISTED_BINDINGS = 3000;

function pruneBindings(bindings: Record<string, ExternalPlaylistLyricBinding>) {
  const entries = Object.entries(bindings);
  if (entries.length <= MAX_PERSISTED_BINDINGS) return bindings;
  const keep = entries.sort((a, b) => (b[1].updatedAt ?? 0) - (a[1].updatedAt ?? 0)).slice(0, MAX_PERSISTED_BINDINGS);
  return Object.fromEntries(keep);
}

function pruneTasks(tasks: Record<string, ExternalPlaylistImportTask>) {
  const entries = Object.entries(tasks);
  if (entries.length <= MAX_PERSISTED_TASKS) return tasks;

  const searching = entries.filter(([, task]) => task.status === "searching");
  const completed = entries
    .filter(([, task]) => task.status !== "searching")
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const remainingSlots = Math.max(0, MAX_PERSISTED_TASKS - searching.length);
  const keepKeys = new Set([...searching, ...completed.slice(0, remainingSlots)].map(([key]) => key));
  return Object.fromEntries(entries.filter(([key]) => keepKeys.has(key)));
}

/** 持久化时去掉 match.song 重复的歌曲信息，恢复时用 record.song 补回，显著压缩任务体积 */
function compactTasksForPersist(tasks: Record<string, ExternalPlaylistImportTask>) {
  return Object.fromEntries(
    Object.entries(pruneTasks(tasks)).map(([key, task]) => [
      key,
      {
        ...task,
        records: task.records.map(record => {
          if (!record.match) return record;
          const compactMatch = { ...record.match };
          delete (compactMatch as Partial<MatchResultItem>).song;
          return { ...record, match: compactMatch };
        }),
      },
    ]),
  );
}

const safeLocalStorage = {
  getItem: (name: string) => localStorage.getItem(name),
  setItem: (name: string, value: string) => {
    try {
      localStorage.setItem(name, value);
    } catch (error) {
      // 任务状态必须尽量落盘；配额不足时先淘汰可重建的搜索缓存再重试一次
      const isQuotaError = (error as { name?: string } | undefined)?.name === "QuotaExceededError";
      if (!isQuotaError) {
        console.warn("[external-playlist] 导入任务持久化失败", error);
        return;
      }
      try {
        localStorage.removeItem("external-playlist:search-cache:v2");
        localStorage.removeItem("external-playlist:search-cache:v1");
        localStorage.setItem(name, value);
      } catch (firstRetryError) {
        // 仍不足时再释放 Rhea 全量投稿缓存（下次匹配会重新拉取），保证任务状态落盘
        try {
          localStorage.removeItem("external-playlist:rhea-archives:v1");
          localStorage.setItem(name, value);
        } catch (retryError) {
          console.warn(
            "[external-playlist] 导入任务持久化失败（localStorage 配额不足）",
            retryError ?? firstRetryError,
          );
        }
      }
    }
  },
  removeItem: (name: string) => localStorage.removeItem(name),
};

export const useExternalPlaylistImportStore = create<State & Action>()(
  persist(
    immer((set, get) => ({
      tasks: {},
      bindings: {},

      setBindingsFromMatches: (matches, source = "manual") => {
        if (!matches.length) return;
        set(state => {
          for (const item of matches) {
            if (!item.bvid) continue;
            state.bindings[item.bvid] = mergeBinding(state.bindings[item.bvid], toBinding(item.song, source));
          }
        });
      },

      createTask: ({ mediaId, target = "bilibili", bbpId, playlist, matched, unmatched, removed = [] }) => {
        const { byRef, byKey } = buildResultsMap([...matched, ...unmatched]);
        const removedSongRefs = new Set(removed.map(item => item.song));
        const removedKeys = new Set(removed.map(item => songKey(item.song)));
        const now = Date.now();
        const records: ExternalPlaylistImportRecord[] = playlist.items.map(song => {
          const result = findResult(song, byRef, byKey);
          if (result?.matched) return { song, status: "matched", favPending: true, match: result };
          if (removedSongRefs.has(song) || removedKeys.has(songKey(song))) {
            return { song, status: "unmatched" as const, removed: true };
          }
          return {
            song,
            status: result && shouldRetryInBackground(result) ? "pending" : "unmatched",
            match: result,
          };
        });

        const bindings: Record<string, ExternalPlaylistLyricBinding> = {};
        for (const result of matched) {
          if (!result.bvid) continue;
          bindings[result.bvid] = toBinding(result.song, playlist.source);
        }

        const pendingCount = records.filter(record => record.status === "pending").length;
        const task: ExternalPlaylistImportTask = {
          mediaId,
          target,
          ...(bbpId ? { bbpId } : {}),
          playlistId: playlist.id,
          title: playlist.title,
          source: playlist.source,
          coverUrl: playlist.coverUrl,
          records,
          status: pendingCount || matched.length ? "searching" : "done",
          progress: { done: 0, total: pendingCount },
          favProgress: { done: 0, total: matched.length },
          createdAt: now,
          updatedAt: now,
        };

        const taskKey = target === "bbplayer" && bbpId ? bbpId : String(mediaId);
        set(state => {
          state.tasks[taskKey] = task;
          for (const [bvid, binding] of Object.entries(bindings)) {
            state.bindings[bvid] = mergeBinding(state.bindings[bvid], binding);
          }
        });

        return task;
      },

      markSearchStarted: (taskKey, total) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          task.status = "searching";
          task.progress = { done: 0, total };
          task.updatedAt = Date.now();
        });
      },

      updateProgress: (taskKey, done, total) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task || task.status === "done") return;
          task.progress = { done, total };
          task.updatedAt = Date.now();
        });
      },

      updateFavProgress: (taskKey, done, total) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          task.status = "searching";
          task.favProgress = { done, total };
          task.updatedAt = Date.now();
        });
      },

      applySearchResults: (taskKey, matched, unmatched, final = true) => {
        const { byRef, byKey } = buildResultsMap([...matched, ...unmatched]);
        const source = get().tasks[String(taskKey)]?.source ?? "manual";
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;

          task.records = task.records.map(record => {
            if (record.status !== "pending") return record;
            const result = findResult(record.song, byRef, byKey);
            if (!result) return final ? { ...record, status: "unmatched" as const } : record;
            return {
              ...record,
              status: result.matched ? ("matched" as const) : ("unmatched" as const),
              favPending: result.matched ? true : undefined,
              match: result,
            };
          });
          if (final) {
            task.progress = { done: task.progress.total, total: task.progress.total };
          }
          task.updatedAt = Date.now();
        });

        get().setBindingsFromMatches(matched, source);
      },

      applyFavWriteResults: (taskKey, failedSongs, attemptedSongs) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          const failedKeys = new Set(failedSongs.map(songKey));
          const attemptedKeys = attemptedSongs ? new Set(attemptedSongs.map(songKey)) : null;
          for (const record of task.records) {
            if (record.status !== "matched" || !record.favPending) continue;
            if (attemptedKeys && !attemptedKeys.has(songKey(record.song))) continue;
            record.favPending = false;
            record.favFailed = failedKeys.has(songKey(record.song));
          }
          const total = task.favProgress?.total ?? 0;
          task.favProgress = { done: total, total };
          task.updatedAt = Date.now();
        });
      },

      markCancelled: taskKey => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          task.cancelled = true;
          task.updatedAt = Date.now();
        });
      },

      markResultSeen: taskKey => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          task.resultSeen = true;
        });
      },

      finishTask: taskKey => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          if (!task) return;
          // 任务中止前尚未处理的 pending 记录标记为搜索失败（区别于真的低分未匹配），
          // 避免 UI 永远停在「待搜索」且 resumeExternalPlaylistSearches 不会恢复它们。
          for (const record of task.records) {
            if (record.status === "pending") {
              record.status = "unmatched";
              record.match = record.match
                ? { ...record.match, matched: false, source: null, searchFailed: true, pendingSearch: false }
                : {
                    song: record.song,
                    score: 0,
                    matched: false,
                    source: null,
                    searchFailed: true,
                    pendingSearch: false,
                    bvid: "",
                    aid: 0,
                    biliTitle: "",
                    biliAuthor: "",
                  };
            }
          }
          task.progress = { done: task.progress.total, total: task.progress.total };
          task.status = "done";
          task.updatedAt = Date.now();
        });
      },

      markFavFailed: (taskKey, song) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          const record = findRecordBySong(task?.records ?? [], song);
          if (!task || !record || record.status !== "matched") return;
          record.favFailed = true;
          record.favPending = false;
          task.updatedAt = Date.now();
        });
      },

      markFavSuccess: (taskKey, song) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          const record = findRecordBySong(task?.records ?? [], song);
          if (!task || !record || record.status !== "matched") return;
          record.favFailed = false;
          record.favPending = false;
          task.updatedAt = Date.now();
        });
      },

      clearFavFailed: (taskKey, song) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          const record = findRecordBySong(task?.records ?? [], song);
          if (!task || !record) return;
          record.favFailed = false;
          record.favPending = false;
          task.updatedAt = Date.now();
        });
      },

      setMatchCover: (taskKey, index, cover) => {
        set(state => {
          const task = state.tasks[String(taskKey)];
          const record = task?.records[index];
          if (!task || !record?.match?.bvid || record.match.cover === cover) return;
          record.match.cover = cover;
          task.updatedAt = Date.now();
        });
      },
    })),
    {
      name: "external-playlist-imports",
      storage: createJSONStorage(() => safeLocalStorage),
      partialize: state =>
        ({
          tasks: compactTasksForPersist(state.tasks),
          bindings: pruneBindings(state.bindings),
        }) as unknown as State,
      merge: (persistedState, currentState) => {
        const persisted = persistedState as Partial<State> | undefined;
        const tasks = persisted?.tasks ?? {};
        for (const task of Object.values(tasks)) {
          for (const record of task.records) {
            if (record.match && !record.match.song) {
              record.match.song = record.song;
            }
          }
        }
        return {
          ...currentState,
          tasks,
          bindings: persisted?.bindings ?? currentState.bindings,
        };
      },
      version: 1,
    },
  ),
);
