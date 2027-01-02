import { addToast } from "@heroui/react";
import { shuffle } from "es-toolkit/array";
import { remove } from "es-toolkit/array";
import { uniqueId } from "es-toolkit/compat";
import { create } from "zustand";
import { persist, type PersistStorage, type StorageValue } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import { getPlayModeList, PlayMode } from "@/common/constants/audio";
import { type AudioSource, getAudioUrl, getDashUrl, isAudioSourceSupported, isUrlValid } from "@/common/utils/audio";
import { ensureLocalCover } from "@/common/utils/local-audio";
import log from "@/common/utils/log";
import { beginPlayReport, endPlayReport, reportHeartbeat } from "@/common/utils/play-report";
import { stripHtml } from "@/common/utils/str";
import { getSyncplayControlHooks, getSyncplayHooks, isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { formatUrlProtocol } from "@/common/utils/url";
import { getAudioSongInfo } from "@/service/audio-song-info";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { resolvePlayableAudioUrl } from "@/tauri/audio-proxy";

import { usePlayProgress } from "./play-progress";
import { useSettings } from "./settings";

export type PlayDataType = "mv" | "audio";

export interface PlayData {
  id: string;
  /** 视频标题 */
  title: string;
  /** 类型 */
  type: PlayDataType;
  /** 视频id */
  bvid?: string;
  /** 音频id */
  sid?: number;
  /** 视频aid,部分视频操作需要，例如收藏 */
  aid?: string;
  /** 视频分集id */
  cid?: string;
  /** 视频封面 */
  cover?: string;
  /** UP name */
  ownerName?: string;
  /** up mid */
  ownerMid?: number;
  /** 是否为多集视频 */
  hasMultiPart?: boolean;
  /** 分集标题 */
  pageTitle?: string;
  /** 分集封面 */
  pageCover?: string;
  /** 分集id */
  pageIndex?: number;
  /** 视频总分集数 */
  totalPage?: number;
  /** 视频时长 单位为秒 */
  duration?: number;
  /** 视频音频url */
  audioUrl?: string;
  /** 视频url */
  videoUrl?: string;
  /** 是否为无损音频 */
  isLossless?: boolean;
  /** 是否为杜比音频 */
  isDolby?: boolean;
  /** 来源 */
  source?: "local" | "online";
}

interface State {
  // 播放/暂停
  isPlaying: boolean;
  // 静音
  isMuted: boolean;
  // 音量 0-1
  volume: number;
  // 播放模式
  playMode: PlayMode;
  // 播放速率（0.5x - 2.0x）
  rate: number;
  // 总时长（秒）
  duration: number | undefined;
  /** 播放队列 */
  list: PlayData[];
  /** 当前播放视频id */
  playId?: string;
  /** 下一个播放视频id */
  nextId?: string;
  /** 是否在随机播放模式下保持视频分集顺序 */
  shouldKeepPagesOrderInRandomPlayMode: boolean;
  /** 随机模式是否使用新版随机（无放回：一轮内不重复，上一首/下一首沿播放历史双向切换） */
  useShuffleBagRandom: boolean;
}

export interface PlayItem {
  type: PlayDataType;
  id?: string;
  source?: "local" | "online";
  audioUrl?: string;
  title: string;
  bvid?: string;
  sid?: number;
  /** 视频分P序号（从 1 开始），不传按第 1P 处理 */
  pageIndex?: number;
  /** 视频 cid（一起听远程曲目可携带，省去重新查稿件） */
  cid?: string;
  /** 时长（秒） */
  duration?: number;
  cover?: string;
  ownerName?: string;
  ownerMid?: number;
}

interface Action {
  togglePlay: () => void;
  toggleMute: () => void;
  setVolume: (volume: number) => void; // 0-1
  togglePlayMode: () => void;
  setRate: (rate: number) => void; // 0.5-2.0
  seek: (s: number) => void;
  setShouldKeepPagesOrderInRandomPlayMode: (shouldKeep: boolean) => void;
  setUseShuffleBagRandom: (enabled: boolean) => void;

  init: VoidFunction;
  play: (params: PlayItem, origin?: "room-sync") => Promise<void>;
  playListItem: (id: string, origin?: "room-sync") => Promise<void>;
  /** 切到列表中已存在的曲目并记录随机已听/历史（房间同步切歌用） */
  switchToExistingTrack: (id: string) => void;
  playList: (items: PlayItem[]) => Promise<void>;
  addToNext: (item: PlayItem) => void;
  addList: (items: PlayItem[]) => void;
  delPage: (id: string) => void;
  del: (id: string) => void;
  clear: () => void;
  next: () => Promise<void>;
  /** 内部自动推进，沿用下一首算法，不覆盖正在加载的用户选曲。 */
  advanceQueue: () => Promise<void>;
  prev: () => Promise<void>;

  getAudio: () => HTMLAudioElement;
  getPlayItem: () => PlayData | undefined;
}

const idGenerator = () => `${Date.now()}${uniqueId()}`;

const getMVData = async (bvid: string) => {
  const res = await getWebInterfaceView({ bvid });
  const hasMultiPart = (res?.data?.pages?.length ?? 0) > 1;

  return (
    res?.data?.pages?.map(item => ({
      id: idGenerator(),
      type: "mv" as PlayDataType,
      bvid,
      aid: String(res?.data?.aid),
      cid: String(item.cid),
      title: res?.data?.title,
      cover: formatUrlProtocol(res?.data?.pic),
      ownerName: res?.data?.owner?.name,
      ownerMid: res?.data?.owner?.mid,
      hasMultiPart,

      pageIndex: item.page,
      pageTitle: hasMultiPart ? item.part : res?.data?.title,
      pageCover: hasMultiPart
        ? formatUrlProtocol(item.first_frame || res?.data?.pic)
        : formatUrlProtocol(res?.data?.pic),
      totalPage: res?.data?.pages?.length,
      duration: item.duration,
    })) || []
  );
};

const getAudioData = async (sid: number) => {
  const res = await getAudioSongInfo({ sid });

  return [
    {
      id: idGenerator(),
      type: "audio" as PlayDataType,
      sid,
      title: res?.data?.title || "",
      cover: formatUrlProtocol(res?.data?.cover || ""),
      duration: res?.data?.duration || 0,
      ownerName: res?.data?.author || "",
      ownerMid: res?.data?.uid || 0,
    },
  ];
};

const toastError = (title: string) => {
  addToast({
    title,
    color: "danger",
  });
};

const sanitizeTitle = (title: string) => stripHtml(title);

const handlePlayError = (error: any) => {
  const errorMsg = error?.message || error?.name || "";
  if (!errorMsg.includes("interrupted") && !errorMsg.includes("NotAllowed")) {
    toastError(error instanceof Error ? error.message : "获取播放链接失败");
  }
};

/** 取播放数据失败后的重试间隔：B 站接口偶发风控（412/-352）或网络抖动，隔一会儿再试大多能成功 */
const PLAY_DATA_RETRY_DELAY_MS = 1000;
/** 自动跳过前的停顿，让用户看得到提示 */
const SKIP_UNPLAYABLE_DELAY_MS = 1500;
/**
 * 连续这么多首都播不了就停下，避免把整张歌单一路跳完。
 * 收藏夹里常有连着几个已失效的视频，取 5 而不是 3，减少误停
 */
const MAX_CONSECUTIVE_PLAY_FAILURES = 5;

/** 连续播放失败次数：真正开始出声（playing 事件）、清空或替换播放列表时清零 */
let consecutivePlayFailures = 0;
// 每次发起播放都创建新的控制器，防止 A → B → A 后旧请求或延迟跳歌仍然生效。
let playback: AbortController | undefined;
let starting = false;
let restoringQueue = false;
// 列表外的手动点歌需先异步补齐信息，此时还没有新的 playId。
let selectionId = 0;
// selectionId 在每次换曲时变化；队列请求只应被更新的主动选曲或编辑取代。
// 不写进持久化状态，避免每次操作都额外保存一遍播放列表。
let queueRevision = 0;
export const getQueueRevision = () => queueRevision;
export function markQueueEdit() {
  queueRevision++;
}
const START_TIMEOUT_MS = 8000;

const resetPlaybackFailureState = () => {
  consecutivePlayFailures = 0;
  playback?.abort();
};

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** 接口返回空数据或抛错时重试一次。切歌和暂停后丢弃过期结果。 */
async function fetchWithRetry<T>(task: () => Promise<T>, isUsable: (result: T) => boolean, signal: AbortSignal) {
  for (let attempt = 1; attempt <= 2 && !signal.aborted; attempt += 1) {
    try {
      const result = await task();
      if (signal.aborted) return;
      if (isUsable(result)) return result;
    } catch {
      if (signal.aborted) return;
      log.warn(`[play] 获取播放数据失败（第 ${attempt} 次）`);
    }
    if (attempt === 1) await wait(PLAY_DATA_RETRY_DELAY_MS);
  }
}

const skipUnplayable = (playItem: PlayData, signal: AbortSignal) => {
  const { playId, list, playMode } = usePlayList.getState();
  if (signal.aborted || playId !== playItem.id) return;

  const title = playItem.pageTitle || playItem.title || "当前歌曲";
  // 一起听中不自动跳歌：跳过会通过房间钩子广播切歌，容易多端互相触发
  if (isSyncplayActive()) {
    toastError(`《${title}》无法播放，请稍后重试或切歌`);
    return;
  }
  consecutivePlayFailures += 1;

  const isLastInSequence = playMode === PlayMode.Sequence && list.at(-1)?.id === playId;
  if (list.length <= 1 || isLastInSequence) {
    consecutivePlayFailures = 0;
    toastError(`《${title}》无法播放`);
    return;
  }

  if (consecutivePlayFailures >= MAX_CONSECUTIVE_PLAY_FAILURES) {
    consecutivePlayFailures = 0;
    toastError(`连续 ${MAX_CONSECUTIVE_PLAY_FAILURES} 首无法播放，已停止。可能是网络或登录问题，也可能这些视频已失效`);
    return;
  }

  toastError(`《${title}》无法播放，已跳到下一首`);
  const timer = setTimeout(() => {
    const current = usePlayList.getState();
    if (signal.aborted || isSyncplayActive() || current.playId !== playItem.id || current.list.length <= 1) return;
    if (current.playMode === PlayMode.Sequence && current.list.at(-1)?.id === current.playId) return;
    void current.advanceQueue();
  }, SKIP_UNPLAYABLE_DELAY_MS);
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
};

const updateMediaSession = ({ title, artist, cover }: { title: string; artist?: string; cover?: string }) => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      artwork: cover ? [{ src: formatUrlProtocol(cover)! }] : [],
    });
  }
};

const createAudio = (): HTMLAudioElement => {
  const audio = new Audio();
  audio.preload = "metadata";
  audio.controls = false;
  audio.crossOrigin = "anonymous";
  return audio;
};

export const audio = createAudio();

/**
 * 新版随机（无放回随机 + 双向播放历史）：
 * - 下一首：历史里还有前进记录 → 沿原随机顺序前进；到历史末尾才抽新歌并追加
 * - 上一首：历史里还有后退记录 → 沿历史后退；到历史开头才抽新歌并插到前面
 * - 随机顺序一旦抽出来就固定，来回切换不会重新洗牌
 * - 一轮播完后清空已听集合，历史保留
 */
let randomPlayedIds = new Set<string>();
/** 本次会话播放记录：按播放顺序排列，允许跨轮重复，不设上限 */
let randomHistory: string[] = [];
/** 当前歌在 randomHistory 里的位置；-1 表示还没有记录 */
let randomHistoryIndex = -1;

const resetRandomPlaybackState = () => {
  randomPlayedIds = new Set();
  randomHistory = [];
  randomHistoryIndex = -1;
};

const startNewRandomRound = () => {
  randomPlayedIds = new Set();
};

/**
 * 从本轮还没听过的歌里随机抽一首。
 * excludeIds 用于开新一轮时排除当前歌。
 * 返回 undefined 表示没有可抽的歌。
 */
const pickUnplayedId = (list: PlayData[], excludeIds: Set<string> = new Set()) => {
  const listIdSet = new Set(list.map(item => item.id));
  randomPlayedIds = new Set([...randomPlayedIds].filter(id => listIdSet.has(id)));

  const candidates = list
    .filter(item => !randomPlayedIds.has(item.id) && !excludeIds.has(item.id))
    .map(item => item.id);
  if (!candidates.length) return undefined;

  const nextId = shuffle(candidates)[0];
  if (nextId) {
    randomPlayedIds.add(nextId);
  }
  return nextId;
};

/**
 * 随机模式下「播放全部」的起始歌。
 * 不能永远从列表第一首开始，否则每次点收藏夹播放听到的都是同一首。
 * 保持分集顺序时只在每组分集的第 1 集里抽，避免从半截开始播。
 */
const pickPlayListStartId = (list: PlayData[], keepPagesOrder: boolean) => {
  if (list.length <= 1) return list[0]?.id;

  const candidates = keepPagesOrder ? list.filter(item => !item.pageIndex || item.pageIndex === 1) : list;
  const pool = candidates.length ? candidates : list;

  return shuffle(pool.map(item => item.id))[0] ?? list[0].id;
};

/** 把历史里已经不在当前列表的歌曲清掉，并同步游标位置 */
const pruneRandomHistory = (list: PlayData[]) => {
  if (!randomHistory.length) return;

  const listIdSet = new Set(list.map(item => item.id));
  let removedBeforeCurrent = 0;
  const kept: string[] = [];

  for (let index = 0; index < randomHistory.length; index += 1) {
    const id = randomHistory[index];
    if (listIdSet.has(id)) {
      kept.push(id);
    } else if (index < randomHistoryIndex) {
      removedBeforeCurrent += 1;
    }
  }

  randomHistory = kept;
  randomHistoryIndex = Math.max(-1, Math.min(kept.length - 1, randomHistoryIndex - removedBeforeCurrent));
};

/** 确保游标指向当前歌；当前歌不在历史里时，以它为起点重新记录 */
const syncRandomHistoryCursor = (currentId: string) => {
  if (randomHistoryIndex >= 0 && randomHistory[randomHistoryIndex] === currentId) return;

  const found = randomHistory.lastIndexOf(currentId);
  if (found !== -1) {
    randomHistoryIndex = found;
    return;
  }

  randomHistory = [currentId];
  randomHistoryIndex = 0;
};

/**
 * 把新歌接到当前歌后面，丢掉原来的前进记录。
 * 当前歌不在历史里（刚启动/列表变化）：以当前歌为起点重新记录。
 */
const appendToRandomHistory = (currentId: string | undefined, nextId: string) => {
  if (currentId) {
    syncRandomHistoryCursor(currentId);
  } else {
    randomHistory = [];
    randomHistoryIndex = -1;
  }

  randomHistory = randomHistory.slice(0, randomHistoryIndex + 1);
  randomHistory.push(nextId);
  randomHistoryIndex = randomHistory.length - 1;
};

/**
 * 手动选歌/手动下一首：标记为已听，下一首随机不会再抽到它，并写入播放记录。
 */
const noteManualRandomPlay = (currentId: string | undefined, nextId: string) => {
  if (currentId) {
    randomPlayedIds.add(currentId);
  }
  randomPlayedIds.add(nextId);
  appendToRandomHistory(currentId, nextId);
};

/**
 * 随机抽下一首：
 * 1. 历史里还有前进记录（用户按过上一首）→ 沿原随机顺序前进，不重新抽
 * 2. 已经在历史末尾 → 只从本轮还没听过的歌里抽，抽完开新一轮
 * 返回 undefined 表示无歌可播。
 */
const pickNextRandomId = (list: PlayData[], currentId: string) => {
  pruneRandomHistory(list);
  syncRandomHistoryCursor(currentId);

  if (randomHistoryIndex + 1 < randomHistory.length) {
    randomHistoryIndex += 1;
    return randomHistory[randomHistoryIndex];
  }

  randomPlayedIds.add(currentId);

  let nextId = pickUnplayedId(list);
  if (!nextId) {
    // 本轮已听完全部歌：开新一轮。当前歌只在这一次抽取里排除，不写入新一轮已听集合，
    // 否则每轮会少一首歌。
    startNewRandomRound();
    nextId = pickUnplayedId(list, new Set([currentId]));
  }
  if (nextId) {
    appendToRandomHistory(currentId, nextId);
  }
  return nextId;
};

/**
 * 上一首：
 * 1. 历史里还有后退记录 → 沿历史后退
 * 2. 已经在历史开头 → 从本轮还没听过的歌里抽一首，插到历史前面继续向前
 * 返回 undefined 表示无歌可播。
 */
const stepRandomHistoryBackward = (list: PlayData[], currentId: string) => {
  pruneRandomHistory(list);
  syncRandomHistoryCursor(currentId);

  if (randomHistoryIndex > 0) {
    randomHistoryIndex -= 1;
    return randomHistory[randomHistoryIndex];
  }

  randomPlayedIds.add(currentId);

  let prevId = pickUnplayedId(list, new Set([currentId]));
  if (!prevId) {
    // 本轮已听完全部歌：开新一轮，继续往历史前面随机
    startNewRandomRound();
    prevId = pickUnplayedId(list, new Set([currentId]));
  }

  if (prevId) {
    randomHistory.unshift(prevId);
    randomHistoryIndex = 0;
  }
  return prevId;
};

// Stall 检测：独立于 timeupdate 事件的定时器兜底
// timeupdate 仅在 currentTime 变化时触发，音频卡死后不再发 timeupdate
// 因此必须用 setInterval 独立轮询才能检测到真正的卡死
let _stallCheckInterval: ReturnType<typeof setInterval> | null = null;
let _stallLastTime = 0;
let _stallLastChangeTs = 0;
let _stallTriggered = false;

const resetStallState = () => {
  _stallLastTime = 0;
  _stallLastChangeTs = Date.now();
  _stallTriggered = false;
};

/** 刷新 stall 追踪时间戳（不重置 _stallTriggered） */
const touchStallTracking = () => {
  _stallLastTime = audio.currentTime;
  _stallLastChangeTs = Date.now();
};

const stopStallDetection = () => {
  if (_stallCheckInterval) {
    clearInterval(_stallCheckInterval);
    _stallCheckInterval = null;
  }
};

const updatePlaybackState = () => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.playbackState = audio.paused ? "paused" : "playing";
  }

  if (window.electron && window.electron.updatePlaybackState) {
    window.electron.updatePlaybackState(!audio.paused);
  }
};

/** play() 在拿到元数据前也可能一直挂起，此时时长为 NaN，中途卡顿检测无法接管。 */
async function tryStart(signal: AbortSignal) {
  const { promise, resolve } = Promise.withResolvers<"timeout" | "cancelled">();
  const timer = setTimeout(() => resolve("timeout"), START_TIMEOUT_MS);
  const cancel = () => resolve("cancelled");
  signal.addEventListener("abort", cancel, { once: true });

  try {
    const result = await Promise.race([audio.play(), promise]);
    if (signal.aborted || result === "cancelled") return "cancelled";
    if (result !== "timeout") return "playing";
    audio.pause();
    log.warn("[play] 起播超时，尝试其他音源");
  } catch (error) {
    const name = (error as DOMException)?.name;
    if (signal.aborted || name === "AbortError" || name === "NotAllowedError") return "cancelled";
    if (name !== "NotSupportedError" && name !== "NetworkError" && name !== "EncodingError") {
      handlePlayError(error);
      return "cancelled";
    }
    log.warn("[play] 起播失败", { name, code: audio.error?.code });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
  return "failed";
}

const updatePositionState = () => {
  if ("mediaSession" in navigator) {
    const dur = audio.duration;
    if (!Number.isNaN(dur) && dur !== Infinity) {
      navigator.mediaSession.setPositionState({
        duration: dur,
        playbackRate: audio.playbackRate,
        position: audio.currentTime,
      });
    }
  }
};

export const isSame = (
  item1?: { type: "mv" | "audio"; sid?: number; bvid?: string; source?: "local" | "online"; id?: string },
  item2?: { type: "mv" | "audio"; sid?: number; bvid?: string; source?: "local" | "online"; id?: string },
) => {
  if (!item1 || !item2) {
    return false;
  }
  if (item1.source === "local" || item2.source === "local") {
    return Boolean(item1.id) && Boolean(item2.id) && item1.id === item2.id;
  }
  if (item1.type !== item2.type) {
    return false;
  }
  if (item1.type === "mv") {
    return Boolean(item1.bvid) && Boolean(item2.bvid) && item1.bvid === item2.bvid;
  }
  if (item1.type === "audio") {
    return item1.sid !== undefined && item2.sid !== undefined && item1.sid === item2.sid;
  }
  return false;
};

const shouldReportPlayRecord = (item?: { type: PlayDataType; source?: "local" | "online" }) =>
  !isSyncplayActive() && item?.type === "mv" && item?.source !== "local";

/**
 * 队列去重键：同一 bvid 的不同分集算不同条目（pageIndex 不同），
 * 同一分集才算重复。裸 MV 条目没有 pageIndex，按第一集处理。
 */
const getPlayItemIdentity = (item: Pick<PlayData, "type" | "bvid" | "sid" | "pageIndex" | "source" | "id">) => {
  if (item.source === "local" && item.id) {
    return `local:${item.id}`;
  }
  if (item.type === "mv" && item.bvid) {
    return `mv:${item.bvid}:${item.pageIndex ?? 1}`;
  }
  if (item.type === "audio" && item.sid !== undefined) {
    return `audio:${item.sid}`;
  }
  return `id:${item.id ?? ""}`;
};

const dedupePlayData = (items: PlayData[]) => {
  const keyToKeptId = new Map<string, string>();
  const removedIdToKeptId = new Map<string, string>();
  const kept: PlayData[] = [];

  for (const item of items) {
    const key = getPlayItemIdentity(item);
    const keptId = keyToKeptId.get(key);

    if (keptId === undefined) {
      keyToKeptId.set(key, item.id);
      kept.push(item);
    } else {
      removedIdToKeptId.set(item.id, keptId);
    }
  }

  return { kept, removedIdToKeptId };
};

type PersistedPlayListState = Pick<
  State,
  | "isMuted"
  | "volume"
  | "playMode"
  | "rate"
  | "duration"
  | "list"
  | "playId"
  | "nextId"
  | "shouldKeepPagesOrderInRandomPlayMode"
  | "useShuffleBagRandom"
>;

const PLAY_LIST_STORE_NAME = "play-list-store";
/** 音量/时长等高频状态连续变化时合并写盘，避免每次 set 都全量 stringify + 写 localStorage。 */
const PERSIST_FLUSH_DELAY_MS = 400;

let pendingPersist: StorageValue<PersistedPlayListState> | null = null;
let persistTimer: number | null = null;

function flushPlayListPersist() {
  if (persistTimer !== null) {
    window.clearTimeout(persistTimer);
    persistTimer = null;
  }
  if (!pendingPersist) return;
  const value = pendingPersist;
  pendingPersist = null;
  try {
    window.localStorage.setItem(PLAY_LIST_STORE_NAME, JSON.stringify(value));
  } catch {
    // 存储不可用或超配额时丢弃本次快照，不能阻塞交互
  }
}

const playListStorage: PersistStorage<PersistedPlayListState> = {
  getItem: name => {
    try {
      const raw = window.localStorage.getItem(name);
      return raw ? (JSON.parse(raw) as StorageValue<PersistedPlayListState>) : null;
    } catch {
      return null;
    }
  },
  setItem: (name, value) => {
    if (name !== PLAY_LIST_STORE_NAME) return;
    pendingPersist = value;
    if (persistTimer === null) persistTimer = window.setTimeout(flushPlayListPersist, PERSIST_FLUSH_DELAY_MS);
  },
  removeItem: name => {
    pendingPersist = null;
    if (persistTimer !== null) {
      window.clearTimeout(persistTimer);
      persistTimer = null;
    }
    window.localStorage.removeItem(name);
  },
};

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", flushPlayListPersist);
  window.addEventListener("beforeunload", flushPlayListPersist);
  // 退出流程（托盘退出等不触发 beforeunload 的路径）由 legacy-local-storage 触发
  window.addEventListener("biu:flush-persist", flushPlayListPersist);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flushPlayListPersist();
  });
}

export const usePlayList = create<State & Action>()(
  persist(
    immer((set, get) => {
      return {
        isPlaying: false,
        isMuted: false,
        volume: 0.5,
        playMode: PlayMode.Loop,
        rate: 1,
        duration: undefined,
        shouldKeepPagesOrderInRandomPlayMode: true,
        useShuffleBagRandom: false,
        list: [],
        init: async () => {
          if (audio) {
            audio.volume = get().volume;
            audio.muted = get().isMuted;
            audio.playbackRate = get().rate;
            audio.loop = get().playMode === PlayMode.Single;

            // 清理持久化队列里同一首歌的重复条目（收藏夹/合集接口可能返回重复视频）
            const { list } = get();
            if (list.length > 1) {
              const { kept, removedIdToKeptId } = dedupePlayData(list);
              if (kept.length !== list.length) {
                // 恢复持久化队列只做准备，重映射 id 时不要自动播放。
                restoringQueue = true;
                try {
                  set(state => {
                    state.list = kept;
                    if (state.playId && removedIdToKeptId.has(state.playId)) {
                      state.playId = removedIdToKeptId.get(state.playId);
                    }
                    if (state.nextId) {
                      const mappedNextId = removedIdToKeptId.get(state.nextId) ?? state.nextId;
                      state.nextId = mappedNextId === state.playId ? undefined : mappedNextId;
                    }
                  });
                } finally {
                  restoringQueue = false;
                }
              }
            }

            // 恢复持久化队列时把当前歌作为历史起点；init 被重复调用时不要覆盖已有历史
            const { playId, useShuffleBagRandom } = get();
            if (useShuffleBagRandom && playId && !randomHistory.length) {
              randomHistory = [playId];
              randomHistoryIndex = 0;
            }

            audio.ondurationchange = () => {
              const dur = audio.duration;
              if (!Number.isNaN(dur) && dur !== Infinity) {
                set({ duration: Math.round(dur * 100) / 100 });
                updatePositionState();
              }
            };

            // 统一处理播放结束逻辑（onended 和 stall 兜底共用）
            const handleSongEnd = (isStall: boolean) => {
              // stall 兜底进入时先重置检测状态，避免后续定时器跳过
              if (isStall) {
                _stallTriggered = false;
              }

              // 一起听模式：由同步控制器推进房间播放列表
              const syncplayHooks = getSyncplayControlHooks();
              if (syncplayHooks?.onEnded()) {
                return;
              }

              // 单曲循环模式：
              // - onended 不触发（audio.loop=true 由浏览器处理），直接返回
              // - stall 兜底：浏览器原生循环失败，手动重置并续播
              if (get().playMode === PlayMode.Single) {
                if (isStall) {
                  audio.currentTime = 0;
                  // 重置追踪，让续播后 stall 能重新检测
                  touchStallTracking();
                  void startPlayback("resume");
                }
                return;
              }

              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 4);
                endPlayReport();
              }

              const currentIndex = get().list.findIndex(item => item.id === get().playId);
              // 顺序播放模式 + 已到列表最后一首 → 停止播放
              if (get().playMode === PlayMode.Sequence && currentIndex === get().list.length - 1) {
                audio.currentTime = 0;
                usePlayProgress.getState().setCurrentTime(0);
                audio.pause();
                return;
              }

              // 其他情况：自动切下一首
              void get().advanceQueue();
            };

            audio.ontimeupdate = () => {
              const currentTime = Math.round(audio.currentTime * 100) / 100;
              usePlayProgress.getState().setCurrentTime(currentTime);
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, currentTime, audio.duration, 0);
              }

              // 播放进入最后一小段时预取下一首地址；每首歌只触发一次
              if (Number.isFinite(audio.duration) && audio.duration - currentTime <= PREFETCH_REMAINING_SEC) {
                schedulePrefetchNextAudio();
              }

              // timeupdate 触发说明 currentTime 在变化，更新 stall 追踪时间戳
              touchStallTracking();
            };

            // 缓冲等待时重置追踪，避免缓冲期间误判 stall
            audio.onwaiting = () => {
              touchStallTracking();
            };

            // 缓冲结束恢复播放时重置追踪
            audio.onplaying = () => {
              touchStallTracking();
              // 真正出声了，说明这首能播，连续失败计数清零
              consecutivePlayFailures = 0;
            };

            audio.onseeked = () => {
              updatePositionState();
            };

            audio.onratechange = () => {
              updatePositionState();
            };

            audio.onplay = () => {
              set({ isPlaying: true });
              // 恢复播放时重置 stall 追踪，避免长暂停后恢复被误判为 stall
              touchStallTracking();
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 1);
              }
            };

            audio.onpause = () => {
              set({ isPlaying: false });
              updatePlaybackState();
              updatePositionState();
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.currentTime, audio.duration, 2);
              }
            };

            audio.onended = () => {
              // 普通单曲循环依赖 audio.loop=true，不会触发 ended；
              // 一起听房间关闭了原生 loop、曲末交给同步控制器处理，单曲循环也必须放行
              if (get().playMode === PlayMode.Single && !getSyncplayControlHooks()?.onEnded) {
                return;
              }
              handleSongEnd(false);
            };

            // 启动 stall 检测定时器（独立于 timeupdate，3 秒轮询一次）
            // timeupdate 仅在 currentTime 变化时触发，音频卡死后不再发 timeupdate
            // 必须用独立定时器才能检测到真正的卡死
            stopStallDetection();
            resetStallState();
            _stallCheckInterval = setInterval(() => {
              if (audio.paused || starting || _stallTriggered) return;

              const now = Date.now();
              const currentTime = audio.currentTime;
              const dur = audio.duration;

              // currentTime 未变化
              if (Math.abs(currentTime - _stallLastTime) < 0.01) {
                const stuckMs = now - _stallLastChangeTs;
                // 卡住超过 5 秒
                if (stuckMs >= 5000) {
                  // 接近末尾（2 秒内）→ ended 事件丢失，兜底切歌
                  if (!Number.isNaN(dur) && dur > 0 && dur !== Infinity && currentTime >= dur - 2) {
                    _stallTriggered = true;
                    log.warn("Stall 检测：音频卡在末尾，ended 事件未触发，兜底切歌", {
                      currentTime,
                      duration: dur,
                      stuckMs,
                    });
                    handleSongEnd(true);
                    return;
                  }
                  // 中间卡住 → 尝试刷新播放链接恢复
                  if (!Number.isNaN(dur) && dur > 0 && dur !== Infinity && currentTime < dur - 2) {
                    log.warn("Stall 检测：播放中途卡死，尝试刷新链接恢复", {
                      currentTime,
                      duration: dur,
                      stuckMs,
                    });
                    _stallTriggered = true;
                    usePlayProgress.getState().setCurrentTime(currentTime);
                    void startPlayback("recover");
                    return;
                  }
                }
              } else {
                // currentTime 变化了，重置追踪
                _stallLastTime = currentTime;
                _stallLastChangeTs = now;
              }
            }, 3000);

            if ("mediaSession" in navigator) {
              navigator.mediaSession.setActionHandler("play", () => get().togglePlay());
              navigator.mediaSession.setActionHandler("pause", () => get().togglePlay());
              navigator.mediaSession.setActionHandler("previoustrack", () => get().prev());
              navigator.mediaSession.setActionHandler("nexttrack", () => {
                if (get().list.length > 1) {
                  get().next();
                }
              });
              navigator.mediaSession.setActionHandler("seekto", details => {
                if (details.seekTime !== undefined) get().seek(Math.round(details.seekTime * 100) / 100);
                updatePositionState();
              });
              navigator.mediaSession.setActionHandler("seekbackward", details => {
                const offset = details?.seekOffset || 10;
                get().seek(Math.round((audio.currentTime - offset) * 100) / 100);
              });
              navigator.mediaSession.setActionHandler("seekforward", details => {
                const offset = details?.seekOffset || 10;
                get().seek(Math.round((audio.currentTime + offset) * 100) / 100);
              });
            }

            if (get().playId) {
              usePlayProgress.getState().initCurrentTime();
              await startPlayback("prepare");
            }
          }
        },
        toggleMute: () => {
          if (audio) {
            audio.muted = !audio.muted;
          }
          set(s => ({ isMuted: !s.isMuted }));
        },
        setVolume: volume => {
          if (audio) {
            audio.volume = volume;
          }
          set(state => {
            state.volume = volume;
          });
        },
        togglePlayMode: () => {
          if (getSyncplayControlHooks()?.togglePlayMode?.()) return;
          const playModeList = getPlayModeList();
          const currentIndex = playModeList.findIndex(item => item.value === get().playMode);
          const nextIndex = (currentIndex + 1) % playModeList.length;
          const nextPlayMode = playModeList[nextIndex].value;

          resetRandomPlaybackState();

          if (audio) {
            audio.loop = nextPlayMode === PlayMode.Single;
          }
          set(state => {
            state.playMode = nextPlayMode;
          });
        },
        setRate: rate => {
          if (getSyncplayControlHooks()?.setRate?.(rate)) return;
          if (audio) {
            audio.playbackRate = rate;
          }
          set(state => {
            state.rate = rate;
          });
        },
        seek: s => {
          if (getSyncplayControlHooks()?.seek(s)) return;
          usePlayProgress.getState().setCurrentTime(s);
          if (audio) {
            audio.currentTime = s;
          }
        },
        togglePlay: async () => {
          if (getSyncplayControlHooks()?.togglePlay()) return;
          selectionId++;
          if (!get().list?.length) {
            return;
          }

          if (!get().playId) {
            return;
          }

          if (audio.paused) {
            await startPlayback("resume");
          } else {
            playback?.abort();
            starting = false;
            audio.pause();
            set(state => {
              state.isPlaying = false;
            });
          }
        },
        setShouldKeepPagesOrderInRandomPlayMode: shouldKeep => {
          set({ shouldKeepPagesOrderInRandomPlayMode: shouldKeep });
        },
        setUseShuffleBagRandom: enabled => {
          resetRandomPlaybackState();
          set({ useShuffleBagRandom: enabled });
        },
        play: async (item: PlayItem, origin?: "room-sync") => {
          if (getSyncplayControlHooks()?.play(item)) return;
          if (origin !== "room-sync") markQueueEdit();
          const { type, bvid, sid, title, cover, ownerName, ownerMid, id, source, audioUrl, pageIndex, cid, duration } =
            item;
          const selection = ++selectionId;
          const { list, playId, useShuffleBagRandom } = get();
          const currentItem = list?.find(item => item.id === playId);
          const sanitizedTitle = sanitizeTitle(title);
          const candidate = { type, bvid, sid, source, id };
          const matchesPage = (entry?: PlayData) =>
            Boolean(entry) && (pageIndex === undefined || (entry!.pageIndex ?? 1) === pageIndex);

          // 当前正在播放，如果暂停了则播放
          if (isSame(currentItem, candidate) && matchesPage(currentItem)) {
            if (audio.paused) {
              await startPlayback("resume");
            }
            return;
          }

          // 列表已存在
          const existItem = list?.find(item => isSame(item, candidate) && matchesPage(item));
          if (existItem) {
            // 手动选歌不清空本轮已播集合，只把它标记为已播并接到历史上
            if (useShuffleBagRandom) {
              noteManualRandomPlay(playId, existItem.id);
            }
            set(state => {
              state.playId = existItem.id;
              // 手动播放的就是原本排队中的下一首时，nextId 已失去意义
              if (state.nextId === existItem.id) {
                state.nextId = undefined;
              }
            });
            // playId 变更已由订阅处理，避免重复取链接或抢播上一首。
            return;
          }

          const isLocal = source === "local";
          // 新添加项
          let playItem: PlayData[] =
            isLocal && id
              ? [
                  {
                    id,
                    type,
                    source,
                    audioUrl,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    duration,
                  },
                ]
              : [
                  {
                    id: idGenerator(),
                    type,
                    bvid,
                    cid,
                    sid,
                    title: sanitizedTitle,
                    duration,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                  },
                ];
          // 补充缺失信息
          if (
            !isLocal &&
            (!cover || !ownerName || !ownerMid || (type === "mv" && pageIndex !== undefined && pageIndex > 1))
          ) {
            try {
              if (type === "mv" && bvid) playItem = await getMVData(bvid);
              if (type === "audio" && sid) playItem = await getAudioData(sid);
            } catch {
              playItem = [];
            }
            if (selection !== selectionId) return;
          }

          if (type === "mv" && pageIndex !== undefined) {
            const page = playItem.find(entry => (entry.pageIndex ?? 1) === pageIndex);
            if (page) playItem = [page];
          }

          const nextPlayItem = playItem[0];
          if (!nextPlayItem) {
            toastError("播放失败：无法获取播放信息");
            return;
          }

          // 新添加并播放的歌同样标记为已播，不清空本轮已播集合
          if (useShuffleBagRandom) {
            noteManualRandomPlay(playId, nextPlayItem.id);
          }
          set(state => {
            state.list = [...state.list, ...playItem];
            state.playId = nextPlayItem.id;
          });
        },
        playListItem: async (id: string, origin?: "room-sync") => {
          if (getSyncplayControlHooks()?.playItemById(id)) return;
          if (origin !== "room-sync") markQueueEdit();
          selectionId++;
          const { playId, useShuffleBagRandom } = get();
          if (playId === id) {
            if (audio.paused && !starting) await startPlayback("resume");
            return;
          }

          // 手动点歌不清空本轮已播集合，只把它标记为已播并接到历史上
          if (useShuffleBagRandom) {
            noteManualRandomPlay(playId, id);
          }
          set(state => {
            state.playId = id;
            if (state.nextId === id) {
              state.nextId = undefined;
            }
          });
        },
        switchToExistingTrack: (id: string) => {
          const { playId, list, useShuffleBagRandom } = get();
          if (playId === id || !list.some(entry => entry.id === id)) return;
          // 房间同步切歌也记录随机已听集合与历史，避免随机模式丢失播放记录
          if (useShuffleBagRandom) {
            noteManualRandomPlay(playId, id);
          }
          set(state => {
            state.playId = id;
            if (state.nextId === id) {
              state.nextId = undefined;
            }
          });
        },
        playList: async items => {
          if (getSyncplayControlHooks()?.playList(items)) return;
          if (!items.length) {
            return;
          }
          markQueueEdit();

          const mappedList = items.map(item => ({
            ...item,
            title: sanitizeTitle(item.title),
            id: item.source === "local" && item.id ? item.id : idGenerator(),
          }));
          // 收藏夹/合集接口可能返回重复视频，同一首歌同一分集只保留一条
          const newList = dedupePlayData(mappedList).kept;
          const { playMode, useShuffleBagRandom, shouldKeepPagesOrderInRandomPlayMode } = get();

          resetRandomPlaybackState();
          resetPlaybackFailureState();

          // 随机模式下从随机一首开始，避免每次「播放全部」都从同一首开始
          const startId =
            playMode === PlayMode.Random
              ? pickPlayListStartId(newList, shouldKeepPagesOrderInRandomPlayMode)
              : newList[0].id;
          if (useShuffleBagRandom && startId) {
            randomPlayedIds.add(startId);
            randomHistory = [startId];
            randomHistoryIndex = 0;
          }

          // 本地文件的 id 会复用。筛选后首曲未变时，订阅器不会触发播放。
          const resumeCurrent = get().playId === startId && audio.paused;
          set(state => {
            state.list = newList;
            state.playId = startId;
            // 旧列表遗留的 nextId 在新列表里不存在，必须清掉，否则下一次切歌会跳到空 id
            state.nextId = undefined;
          });
          if (resumeCurrent) await startPlayback("resume");
        },
        next: async () => {
          if (getSyncplayControlHooks()?.next()) return;
          markQueueEdit();
          return get().advanceQueue();
        },
        advanceQueue: async () => {
          const { playMode, list, playId, nextId, shouldKeepPagesOrderInRandomPlayMode, useShuffleBagRandom } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          if (nextId) {
            // nextId 可能来自被替换掉的旧列表，只接受当前列表里存在的 id
            if (list.some(item => item.id === nextId)) {
              // nextId 指向当前歌时没有意义：清掉后继续按正常逻辑切下一首，而不是什么都不做
              if (nextId === playId) {
                set(state => {
                  state.nextId = undefined;
                });
              } else {
                if (useShuffleBagRandom) {
                  // 手动“下一首播放”：标记为已播，并把历史接到这首歌上
                  noteManualRandomPlay(playId, nextId);
                }
                set(state => {
                  state.playId = nextId;
                  state.nextId = undefined;
                });
                return;
              }
            } else {
              set(state => {
                state.nextId = undefined;
              });
            }
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          if (currentIndex === -1) {
            // playId 不在列表中（例如持久化的队列被外部改过），回到第一首而不是抛错
            set(state => {
              state.playId = list[0].id;
              state.nextId = undefined;
            });
            return;
          }

          const nextIndex = (currentIndex + 1) % list.length;
          switch (playMode) {
            case PlayMode.Sequence:
            case PlayMode.Single:
            case PlayMode.Loop: {
              if (list.length === 1) {
                audio.currentTime = 0;
                usePlayProgress.getState().setCurrentTime(0);
                await startPlayback("resume");
                break;
              }

              set(state => {
                state.playId = list[nextIndex].id;
              });
              break;
            }
            case PlayMode.Random: {
              const currentPlayItem = list[currentIndex];

              if (list.length === 1) {
                audio.currentTime = 0;
                usePlayProgress.getState().setCurrentTime(0);
                await startPlayback("resume");
                break;
              }

              if (useShuffleBagRandom) {
                // 保持分集顺序：下一集直接播，并标记为已播
                if (
                  shouldKeepPagesOrderInRandomPlayMode &&
                  currentPlayItem.pageIndex &&
                  currentPlayItem.pageIndex !== currentPlayItem.totalPage
                ) {
                  const nextPage = list.find(
                    item => item.bvid === currentPlayItem.bvid && item.pageIndex === currentPlayItem.pageIndex! + 1,
                  );
                  if (nextPage && nextPage.id !== playId) {
                    noteManualRandomPlay(playId, nextPage.id);
                    set({ playId: nextPage.id });
                    break;
                  }
                }

                const nextRandomId = pickNextRandomId(list, playId);
                if (nextRandomId) {
                  set({ playId: nextRandomId });
                  break;
                }
              }

              const shuffledList = shuffle(list?.map(item => item.id));
              const currentIndexInShuffled = shuffledList.findIndex(shuffled => shuffled === playId);
              const nextShuffledIndex = (currentIndexInShuffled + 1) % shuffledList.length;
              set(state => {
                state.playId = shuffledList[nextShuffledIndex];
              });
              break;
            }
          }
        },
        prev: async () => {
          if (getSyncplayControlHooks()?.prev()) return;
          markQueueEdit();
          const { playId, list, playMode, useShuffleBagRandom } = get();

          if (!list?.length) {
            return;
          }

          if (!playId) {
            return;
          }

          const currentIndex = list.findIndex(item => item.id === playId);
          if (currentIndex === -1) return;

          if (playMode === PlayMode.Random && useShuffleBagRandom) {
            // 沿实际播放历史回退；退到开头后继续随机向前
            const prevHistoryId = stepRandomHistoryBackward(list, playId);
            if (prevHistoryId) {
              set({ playId: prevHistoryId });
            }
            return;
          }

          const prevIndex = (currentIndex - 1 + list.length) % list.length;

          set(state => {
            state.playId = list[prevIndex].id;
          });
        },
        addToNext: async item => {
          if (getSyncplayControlHooks()?.addToNext(item)) return;
          markQueueEdit();
          const { type, title, bvid, sid, cover, ownerName, ownerMid, id, source, audioUrl, pageIndex, cid, duration } =
            item;
          const { playId, nextId: currentNextId, list } = get();
          const currentItem = list.find(item => item.id === playId);
          const sanitizedTitle = sanitizeTitle(title);
          const candidate = { type, bvid, sid, source, id };
          // 如果当前正在播放，则不添加
          if (isSame(candidate, currentItem)) {
            return;
          }

          // 如果下一首就是要添加的，则不添加
          if (currentNextId) {
            const currentNextItem = list.find(item => item.id === currentNextId);
            if (isSame(candidate, currentNextItem)) {
              return;
            }
          }

          // 列表已存在
          const existItemIndex = list?.findIndex(item => isSame(item, candidate)) ?? -1;
          if (existItemIndex !== -1) {
            set(state => {
              state.nextId = list[existItemIndex].id;
              // 将已存在项移动到下一首
              if (playId && list[existItemIndex - 1]?.id !== playId) {
                const [queued] = state.list.splice(existItemIndex, 1);
                // 移除候选项后再定位当前曲目，兼容从前面和后面插队。
                const currentIndex = state.list.findIndex(entry => entry.id === playId);
                state.list.splice(currentIndex + 1, 0, queued);
              }
            });
            return;
          }

          let nextPlayItem: PlayData[] =
            source === "local" && id
              ? [
                  {
                    id,
                    type,
                    bvid,
                    sid,
                    source,
                    audioUrl,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                  },
                ]
              : [
                  {
                    id: idGenerator(),
                    type,
                    bvid,
                    cid,
                    sid,
                    title: sanitizedTitle,
                    pageIndex,
                    duration,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                  },
                ];
          if (source !== "local" && (!cover || !ownerName || !ownerMid)) {
            if (type === "mv" && bvid) {
              nextPlayItem = await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              nextPlayItem = await getAudioData(sid);
            }
          }

          if (!nextPlayItem || nextPlayItem.length === 0) {
            toastError("添加失败：无法获取播放信息");
            return;
          }

          const nextId = nextPlayItem[0].id;
          // 空列表，直接播放
          if (list.length === 0) {
            set({
              playId: nextId,
              list: nextPlayItem,
            });
            return;
          }

          // 当前播放的是音频，则直接插入到其后面
          if (currentItem?.type === "audio") {
            set(state => {
              state.nextId = nextId;
              const currentItemIndex = list.findIndex(item => item.id === state.playId);
              state.list.splice(currentItemIndex + 1, 0, ...nextPlayItem);
            });
          }

          // 当前播放的是视频，找到最后一个分集的索引，插入到其后面
          if (currentItem?.type === "mv") {
            const currentMVLastPageIndex = list.findLastIndex(item =>
              isSame(item, { type: "mv", bvid: currentItem.bvid }),
            );
            set(state => {
              state.nextId = nextId;
              state.list.splice(currentMVLastPageIndex + 1, 0, ...nextPlayItem);
            });
          }
        },
        addList: async items => {
          if (getSyncplayControlHooks()?.addList(items)) return;
          markQueueEdit();
          const { list, playId } = get();
          if (list.length === 0) {
            get().playList(items);
            return;
          }

          const currentItem = list.find(item => item.id === playId);

          const paddingItems = items
            .filter(item => {
              if (currentItem && isSame(item, currentItem)) {
                return false;
              }
              return !list.some(existing => isSame(existing, item));
            })
            .map(item => ({
              ...item,
              title: sanitizeTitle(item.title),
              id: item.source === "local" && item.id ? item.id : idGenerator(),
            }));

          if (paddingItems.length === 0) {
            return;
          }

          // 追加新歌不清空本轮已播集合；新歌会作为未播材料参与随机
          set({
            list: [...list, ...paddingItems],
          });
        },
        delPage: async id => {
          if (getSyncplayControlHooks()?.delPage?.(id)) return;
          markQueueEdit();
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          // 删除分集不重置本轮已播集合；如果删的是当前歌，next 会从剩余未播歌里抽
          if (id === get().playId) {
            try {
              await get().next();
            } catch (error) {
              handlePlayError(error);
            }
          }

          set(state => {
            const removeIndex = state.list.findIndex(item => item.id === id);
            if (removeIndex !== -1) {
              state.list.splice(removeIndex, 1);
            }
          });
        },
        del: async id => {
          const removedTarget = get().list.find(item => item.id === id);
          if (removedTarget && getSyncplayControlHooks()?.remove(removedTarget)) return;
          markQueueEdit();
          if (get().list.length === 1) {
            get().clear();
            return;
          }

          // 删除歌曲不重置本轮已播集合；如果删的是当前歌，next 会从剩余未播歌里抽
          const { playId, list, useShuffleBagRandom } = get();
          const playItem = list.find(item => item.id === playId);
          const removedItem = list.find(item => item.id === id);

          if (isSame(playItem, removedItem)) {
            if (removedItem?.type === "audio") {
              try {
                await get().next();
              } catch (error) {
                handlePlayError(error);
              }
            } else {
              if (list.some(item => !isSame(item, removedItem))) {
                const lastIndex = list.findLastIndex(item => isSame(item, removedItem));
                if (lastIndex !== -1) {
                  const nextPlayIndex = (lastIndex + 1) % list.length;
                  if (useShuffleBagRandom) {
                    noteManualRandomPlay(playId, list[nextPlayIndex].id);
                  }
                  set(state => {
                    state.playId = state.list[nextPlayIndex].id;
                  });
                }
              } else {
                get().clear();
                return;
              }
            }
          }

          set(state => {
            remove(state.list, item => isSame(item, removedItem));
          });
        },
        clear: () => {
          if (getSyncplayControlHooks()?.clear()) return;
          markQueueEdit();
          selectionId++;
          resetRandomPlaybackState();
          resetPlaybackFailureState();
          const currentPlayItem = get().getPlayItem?.();
          if (shouldReportPlayRecord(currentPlayItem)) {
            endPlayReport();
          }
          if (audio) {
            audio.src = "";
            if (!audio.paused) {
              audio.pause();
            }
          }
          set(state => {
            state.isPlaying = false;
            state.duration = undefined;
            state.list = [];
            state.playId = undefined;
            state.nextId = undefined;
          });
          usePlayProgress.getState().setCurrentTime(0);
        },
        getPlayItem: () => {
          const { playId, list } = get();
          const playItem = list.find(item => item.id === playId);
          return playItem;
        },
        getAudio: () => audio,
      };
    }),
    {
      name: "play-list-store",
      storage: playListStorage,
      partialize: state => ({
        isMuted: state.isMuted,
        volume: state.volume,
        playMode: state.playMode,
        rate: state.rate,
        duration: state.duration,
        list: state.list,
        playId: state.playId,
        nextId: state.nextId,
        shouldKeepPagesOrderInRandomPlayMode: state.shouldKeepPagesOrderInRandomPlayMode,
        useShuffleBagRandom: state.useShuffleBagRandom,
      }),
    },
  ),
);

type PlaybackMode = "switch" | "resume" | "recover" | "prepare" | "restore";

/** 展开分集时保留第一项的 id，避免再次触发订阅，也保留随机播放历史。 */
async function expandPages(item: PlayData, signal: AbortSignal): Promise<PlayData | undefined> {
  const { bvid } = item;
  if (item.type !== "mv" || !bvid || item.cid) return item;

  const pages = await fetchWithRetry(
    () => getMVData(bvid),
    result => Boolean(result?.[0]?.cid),
    signal,
  );
  if (signal.aborted || !pages?.length) return;
  const [first, ...others] = pages;
  const current = { ...first, id: item.id };
  usePlayList.setState(state => {
    const index = state.list.findIndex(entry => entry.id === item.id);
    if (index !== -1) state.list.splice(index, 1, current, ...others);
  });
  return current;
}

function cacheSource(item: PlayData, source: AudioSource, videoUrl?: string) {
  usePlayList.setState(state => {
    const entry = state.list.find(candidate => candidate.id === item.id);
    if (!entry) return;
    entry.audioUrl = source.audioUrl;
    entry.isLossless = source.isLossless;
    entry.isDolby = source.isDolby;
    if (item.type === "mv") entry.videoUrl = videoUrl;
  });
}

/** 自动连播预取：播放进入最后一小段时提前取下一首的音频地址写回队列，切歌只剩建流。 */
const PREFETCH_REMAINING_SEC = 12;
let prefetchRunId = 0;
let prefetchScheduledForId = "";

function schedulePrefetchNextAudio() {
  const item = usePlayList.getState().getPlayItem?.();
  // 每首歌只预取一次；预取失败也不重试，真正切歌时走完整链路
  if (!item || item.id === prefetchScheduledForId) return;
  prefetchScheduledForId = item.id;
  const runId = ++prefetchRunId;
  void prefetchNextAudio(runId);
}

/** 只覆盖确定性候选（显式 nextId 与顺序/循环模式）；随机模式下一首要到推进时才确定，不预取。 */
async function prefetchNextAudio(runId: number) {
  const { playMode, list, playId, nextId, useShuffleBagRandom } = usePlayList.getState();
  if (!list?.length || !playId || useShuffleBagRandom) return;
  if (isSyncplayActive()) return;

  let candidate: PlayData | undefined;
  if (nextId && nextId !== playId && list.some(item => item.id === nextId)) {
    candidate = list.find(item => item.id === nextId);
  } else if (playMode === PlayMode.Sequence || playMode === PlayMode.Loop) {
    const index = list.findIndex(item => item.id === playId);
    if (index !== -1) candidate = list[(index + 1) % list.length];
  } else {
    return;
  }
  if (!candidate || candidate.source === "local" || isUrlValid(candidate.audioUrl)) return;

  const quality = useSettings.getState().audioQuality;
  const premium = quality === "auto" || quality === "lossless";
  if (!premium && (candidate.isLossless || candidate.isDolby)) return;
  const { bvid, cid, sid, type } = candidate;
  const fetchSource =
    type === "mv" && bvid && cid
      ? () => getDashUrl(bvid, cid, quality)
      : type === "audio" && sid
        ? () => getAudioUrl(sid)
        : undefined;
  if (!fetchSource) return;

  try {
    const data = await fetchSource();
    if (runId !== prefetchRunId) return;
    if (!data?.audioUrl || !isUrlValid(data.audioUrl) || !isAudioSourceSupported(candidate)) return;
    // 预取期间已切到该曲的话，正常链路会自己处理
    if (usePlayList.getState().playId === candidate.id) return;
    cacheSource(candidate, { ...data, audioUrl: data.audioUrl }, data.videoUrl);
  } catch {
    // 预取失败静默忽略，真正切歌时走完整链路并重试
  }
}

/** 每首歌先试有效缓存，再取新地址。备用签名链接只在当前尝试期间保存在内存中。 */
async function loadAndPlay(item: PlayData, mode: PlaybackMode, signal: AbortSignal) {
  const local = item.source === "local";
  // 一起听房间驱动切歌时，位置以房间时间线为准；房间暂停则只加载不自动播放
  const syncTarget = mode === "switch" ? getSyncplayHooks()?.getTarget() : undefined;
  const roomResumeTarget = mode === "resume" ? getSyncplayHooks()?.getTarget() : undefined;
  const offset = syncTarget
    ? syncTarget.position
    : mode === "switch"
      ? 0
      : roomResumeTarget
        ? roomResumeTarget.position
        : usePlayProgress.getState().currentTime;
  const quality = useSettings.getState().audioQuality;
  const premium = quality === "auto" || quality === "lossless";
  const cached = item.audioUrl;
  const canReuse =
    local ||
    (mode !== "recover" &&
      isUrlValid(cached) &&
      isAudioSourceSupported(item) &&
      (premium || (!item.isLossless && !item.isDolby)));

  const start = async (url: string) => {
    let playableUrl: string;
    try {
      playableUrl = await resolvePlayableAudioUrl(url);
    } catch (cause) {
      if (signal.aborted) return "cancelled";
      log.warn("[play] 音频代理失败", { url: url.slice(0, 80), error: String(cause).slice(0, 120) });
      return "failed";
    }
    // 流式地址或 Blob 可能晚于切歌、清空，甚至 A → B → A 后才返回。
    if (signal.aborted) return "cancelled";
    const liveTarget = syncTarget ? (getSyncplayHooks()?.getTarget() ?? syncTarget) : undefined;
    if (mode !== "resume" || audio.src !== playableUrl || audio.error) {
      audio.src = playableUrl;
      audio.load();
      // load() 会把播放速率重置为默认值，重新应用当前设置（包括房间变速）。
      audio.playbackRate = usePlayList.getState().rate;
      audio.currentTime = Math.max(0, liveTarget ? liveTarget.position : offset);
    }
    if (mode === "prepare") return "prepared";
    if (liveTarget?.paused) return "prepared";
    return tryStart(signal);
  };

  if (cached && canReuse) {
    const result = await start(cached);
    if (result !== "failed" || signal.aborted) return result;
  }
  if (local) return "failed";

  const current = await expandPages(item, signal);
  if (signal.aborted) return "cancelled";
  if (!current) {
    log.error("无法获取音频播放链接", { bvid: item.bvid, reason: "分集信息为空" });
    return "failed";
  }

  const { bvid, cid, sid, type } = current;
  const fetchSource =
    type === "mv" && bvid && cid
      ? () => getDashUrl(bvid, cid, quality)
      : type === "audio" && sid
        ? () => getAudioUrl(sid)
        : undefined;
  if (!fetchSource) return "failed";

  let data = await fetchWithRetry(fetchSource, result => Boolean(result?.audioUrl), signal);
  if (signal.aborted) return "cancelled";
  if (!data?.audioUrl) {
    log.error("无法获取音频播放链接", { type, bvid, cid, sid });
    return "failed";
  }

  // 没有备用地址的单源允许重新取一次链接；已有失败缓存时这次请求本身就是刷新。
  for (let round = 0; round < 2 && data?.audioUrl; round++) {
    const sources: AudioSource[] = [{ ...data, audioUrl: data.audioUrl }, ...(data.fallbackSources ?? [])];
    for (const source of sources) {
      if (signal.aborted) return "cancelled";
      if (canReuse && source.audioUrl === cached && sources.length > 1) continue;
      const result = await start(source.audioUrl);
      if (signal.aborted || result === "cancelled") return "cancelled";
      if (result === "failed") continue;
      cacheSource(current, source, data.videoUrl);
      return result;
    }
    if (canReuse || round > 0 || sources.length > 1) break;
    data = await fetchSource();
  }
  return "failed";
}

async function startPlayback(mode: PlaybackMode, cancelRestore?: AbortSignal) {
  const item = usePlayList.getState().getPlayItem();
  if (!item || cancelRestore?.aborted) return;
  playback?.abort();
  const request = new AbortController();
  playback = request;
  const { signal } = request;
  // 还原时的取流可能无法中途取消。再次进房或手动切歌要立即结束本次等待，
  // 同时保证迟到的取消操作不会中断下一首。
  const abortRestore = () => request.abort();
  const cancelled = cancelRestore && Promise.withResolvers<"cancelled">();
  const release = () => cancelled?.resolve("cancelled");
  if (cancelRestore) {
    cancelRestore.addEventListener("abort", abortRestore, { once: true });
    signal.addEventListener("abort", release, { once: true });
  }
  resetStallState();
  starting = true;
  try {
    const loading = loadAndPlay(item, mode, signal);
    const result = await (cancelled ? Promise.race([loading, cancelled.promise]) : loading);
    if (signal.aborted || result === "cancelled") return;
    if (result !== "failed") {
      const current = usePlayList.getState().getPlayItem();
      if (current) {
        updateMediaSession({
          title: current.pageTitle || current.title,
          artist: current.ownerName,
          cover: current.pageCover,
        });
        // 本地歌曲无内嵌/同目录封面时，联网搜专辑封面补上（异步，不阻塞起播）
        void ensureLocalCover(current, (id, cover) => {
          usePlayList.setState(state => {
            const entry = state.list.find(candidate => candidate.id === id);
            if (!entry || entry.cover) return;
            entry.cover = cover;
          });
        });
      }
      return;
    }
  } catch {
    if (signal.aborted) return;
    log.error("起播失败", { bvid: item.bvid, sid: item.sid });
  } finally {
    if (cancelRestore) {
      cancelRestore.removeEventListener("abort", abortRestore);
      signal.removeEventListener("abort", release);
    }
    if (playback === request) starting = false;
  }

  if (signal.aborted) return;
  audio.pause();
  if (mode === "switch" || mode === "recover") skipUnplayable(item, signal);
  else if (mode === "resume" || mode === "restore") toastError("无法播放当前歌曲");
}

/** 恢复入房前的本地会话，避免普通切歌订阅把位置归零并强制播放。 */
export async function restorePlaybackSession(
  snapshot: {
    list: PlayData[];
    playId?: string;
    nextId?: string;
    currentTime: number;
    paused: boolean;
  },
  signal?: AbortSignal,
) {
  if (signal?.aborted) return;
  markQueueEdit();
  selectionId++;
  resetPlaybackFailureState();
  starting = false;
  if (!audio.paused) audio.pause();
  const { list, currentTime, paused } = snapshot;
  const item = list.find(entry => entry.id === snapshot.playId);
  const nextId = list.find(entry => entry.id === snapshot.nextId && entry.id !== item?.id)?.id;
  restoringQueue = true;
  try {
    usePlayList.setState({ list, playId: item?.id, nextId, duration: item?.duration, isPlaying: false });
  } finally {
    restoringQueue = false;
  }
  const position = item && Number.isFinite(currentTime) ? Math.max(0, currentTime) : 0;
  usePlayProgress.getState().setCurrentTime(position);
  usePlayProgress.getState().saveCurrentTime(true);
  if (!item) {
    audio.src = "";
    return;
  }
  if (!paused && shouldReportPlayRecord(item)) void beginPlayReport(item);
  await startPlayback(paused ? "prepare" : "restore", signal);
}

// 只有 playId 的变化触发切歌，暂停、重试和快速切歌均使上次请求失效。
usePlayList.subscribe((state, prevState) => {
  if (state.playId === prevState.playId || restoringQueue) return;
  selectionId++;
  playback?.abort();
  starting = false;
  if (!state.playId) {
    const prevPlayItem = prevState.list.find(item => item.id === prevState.playId);
    if (shouldReportPlayRecord(prevPlayItem)) endPlayReport();
  }
  if (!audio.paused) audio.pause();
  usePlayProgress.getState().setCurrentTime(0);

  const item = state.list.find(entry => entry.id === state.playId);
  if (!item) return;
  if (shouldReportPlayRecord(item)) void beginPlayReport(item);
  // 一起听：本地切歌（如在列表里点歌、切到本地队列曲目）时告知房间当前曲目
  getSyncplayHooks()?.onLocalTrackChanged?.(item);
  void startPlayback("switch");
});
