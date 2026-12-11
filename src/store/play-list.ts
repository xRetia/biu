import { addToast } from "@heroui/react";
import log from "electron-log/renderer";
import { shuffle } from "es-toolkit/array";
import { remove } from "es-toolkit/array";
import { uniqueId } from "es-toolkit/compat";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { immer } from "zustand/middleware/immer";

import { getPlayModeList, PlayMode } from "@/common/constants/audio";
import { getAudioUrl, getDashUrl, isUrlValid } from "@/common/utils/audio";
import { beginPlayReport, endPlayReport, reportHeartbeat } from "@/common/utils/play-report";
import { stripHtml } from "@/common/utils/str";
import { formatUrlProtocol } from "@/common/utils/url";
import { getAudioSongInfo } from "@/service/audio-song-info";
import { getWebInterfaceView } from "@/service/web-interface-view";

import { usePlayProgress } from "./play-progress";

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
  /** 随机模式是否使用新版随机（路径式无放回：沿 10 首路径前后走，走到头才从未播歌曲补一首） */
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
  play: (params: PlayItem) => Promise<void>;
  playListItem: (id: string) => Promise<void>;
  playList: (items: PlayItem[]) => Promise<void>;
  addToNext: (item: PlayItem) => void;
  addList: (items: PlayItem[]) => void;
  delPage: (id: string) => void;
  del: (id: string) => void;
  clear: () => void;
  next: () => Promise<void>;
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
/** 已经安排了自动跳过的歌曲 id：同一首可能从多条失败路径进来，只算一次 */
let pendingSkipId: string | undefined;

const resetPlaybackFailureState = () => {
  consecutivePlayFailures = 0;
  pendingSkipId = undefined;
};

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * 取播放数据：结果不可用（为空或抛错）时隔 1 秒再试一次，两次都不行返回 undefined。
 * 等待期间用户已经切歌（isCancelled 返回 true）就不再发第二次请求
 */
async function fetchWithRetry<T>(
  task: () => Promise<T>,
  isUsable: (result: T) => boolean,
  isCancelled: () => boolean = () => false,
) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const result = await task();
      if (isUsable(result)) return result;
    } catch (error) {
      log.warn(`[play] 获取播放数据失败（第 ${attempt} 次）`, error);
    }
    if (attempt === 1) {
      await wait(PLAY_DATA_RETRY_DELAY_MS);
      if (isCancelled()) return undefined;
    }
  }

  return undefined;
}

/**
 * 当前歌曲拿不到可播放的音频：提示后自动跳到下一首，而不是停在原地。
 * - 切歌期间用户已经换了歌：什么都不做
 * - 列表只有一首、顺序播放已到最后一首、或连续失败达到上限：只提示，停下
 */
const skipUnplayable = (playItem: PlayData | undefined) => {
  const { playId, list, playMode, next } = usePlayList.getState();
  if (!playItem || playId !== playItem.id) return;
  // 这首已经安排过跳过（另一条失败路径先到了），不重复计数和提示
  if (pendingSkipId === playItem.id) return;

  const title = playItem.pageTitle || playItem.title || "当前歌曲";
  consecutivePlayFailures += 1;

  const isLastInSequence =
    playMode === PlayMode.Sequence && list.findIndex(item => item.id === playItem.id) === list.length - 1;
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
  pendingSkipId = playItem.id;
  setTimeout(() => {
    if (pendingSkipId === playItem.id) pendingSkipId = undefined;
    // 等待期间用户可能已经手动切歌
    if (usePlayList.getState().playId === playItem.id) {
      void next();
    }
  }, SKIP_UNPLAYABLE_DELAY_MS);
};

const updateMediaSession = ({ title, artist, cover }: { title: string; artist?: string; cover?: string }) => {
  if ("mediaSession" in navigator) {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      artwork: cover ? [{ src: cover }] : [],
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
 * 新版随机（无放回随机）：
 * - 下一首只从「本轮还没播过」的歌里抽，保证一轮内每首最多播一次
 * - 上一首沿最近 10 首的播放历史后退；上一首是显式操作，允许回到已经播过的歌
 * - 一轮全部播完后开启新一轮，已播集合清空，但历史保留
 * - 历史只存在内存里，歌单显示顺序不变
 */
const RANDOM_PATH_LIMIT = 10;

let randomPlayedIds = new Set<string>();
/** 播放历史：按实际播放顺序排列，最多 10 首，用于上一首 */
let randomPath: string[] = [];

const resetRandomPlaybackState = () => {
  randomPlayedIds = new Set();
  randomPath = [];
};

const startNewRandomRound = () => {
  randomPlayedIds = new Set();
};

/**
 * 历史超过 10 首时裁剪，keepIds 里的歌一定保留。
 * from 指定从哪一端丢弃：向前播放丢最旧的（前端），向后播放丢最远的（后端）。
 */
const trimRandomPath = (keepIds: string[] = [], from: "front" | "back" = "front") => {
  const excess = randomPath.length - RANDOM_PATH_LIMIT;
  if (excess <= 0) return;

  const removable = randomPath.filter(id => !keepIds.includes(id));
  const ordered = from === "front" ? removable : [...removable].reverse();
  const toRemove = new Set(ordered.slice(0, excess));

  randomPath = randomPath.filter(id => !toRemove.has(id));
};

/** MV 补全分集后条目 id 会变，把本轮已播/历史缓存迁移到新 id，避免同一首被当成未播 */
const replaceRandomPlayedId = (oldId: string, newId: string) => {
  if (randomPlayedIds.delete(oldId)) {
    randomPlayedIds.add(newId);
  }
  randomPath = randomPath.map(id => (id === oldId ? newId : id));
};

/**
 * 从本轮还没播过的歌里随机抽一首。
 * excludeIds 用于“上一首”补历史时避开已经在历史里的歌。
 * 返回 undefined 表示没有可抽的歌（本轮已播完且排除后也没有剩余）。
 */
const pickUnplayedId = (list: PlayData[], excludeIds: Set<string> = new Set()) => {
  const listIdSet = new Set(list.map(item => item.id));
  randomPlayedIds = new Set([...randomPlayedIds].filter(id => listIdSet.has(id)));

  const candidates = list
    .filter(item => !randomPlayedIds.has(item.id) && !excludeIds.has(item.id))
    .map(item => item.id);
  const nextId = shuffle(candidates)[0];
  if (nextId) {
    randomPlayedIds.add(nextId);
  }
  return nextId;
};

/**
 * 把新歌接到当前歌后面；当前歌之后的历史先裁掉，保证历史是一条线。
 */
const appendToRandomPath = (currentId: string, nextId: string) => {
  const currentIndexInPath = randomPath.indexOf(currentId);
  randomPath = currentIndexInPath === -1 ? [currentId] : randomPath.slice(0, currentIndexInPath + 1);
  randomPath = randomPath.filter(id => id !== nextId);
  randomPath.push(nextId);
  trimRandomPath([currentId, nextId], "front");
};

/**
 * 手动选歌/手动下一首：标记为已播，并把历史接到这首歌上。
 * 已经播过的歌仍然保留在已播集合里，下一首随机不会再抽到它。
 */
const noteManualRandomPlay = (currentId: string | undefined, nextId: string) => {
  if (currentId) {
    randomPlayedIds.add(currentId);
  }
  randomPlayedIds.add(nextId);

  const nextIndexInPath = randomPath.indexOf(nextId);
  if (nextIndexInPath !== -1) {
    randomPath = randomPath.slice(0, nextIndexInPath + 1);
  } else {
    const currentIndexInPath = currentId ? randomPath.indexOf(currentId) : -1;
    randomPath = currentIndexInPath === -1 ? [] : randomPath.slice(0, currentIndexInPath + 1);
    randomPath.push(nextId);
  }
  trimRandomPath([nextId], "front");
};

/**
 * 下一首：
 * 1. 历史里当前歌后面还有记录（用户按过上一首后退）→ 沿历史前进，不重新抽
 * 2. 走到历史末尾 → 只从本轮没播过的歌里抽；一轮播完开新一轮
 * 返回 undefined 表示无歌可播。
 */
const pickNextRandomId = (list: PlayData[], currentId: string) => {
  const listIdSet = new Set(list.map(item => item.id));
  randomPath = randomPath.filter(id => listIdSet.has(id));

  const currentIndexInPath = randomPath.indexOf(currentId);
  randomPlayedIds.add(currentId);

  // 后退过再前进：历史里已经记着下一站，直接走回去，不能重新随机
  if (currentIndexInPath !== -1 && currentIndexInPath + 1 < randomPath.length) {
    const nextId = randomPath[currentIndexInPath + 1];
    randomPlayedIds.add(nextId);
    return nextId;
  }

  let nextId = pickUnplayedId(list);
  if (!nextId) {
    // 本轮已播完：清空已播集合，再开一轮；当前歌仍然不能重复
    startNewRandomRound();
    randomPlayedIds.add(currentId);
    nextId = pickUnplayedId(list);
  }

  if (nextId) {
    appendToRandomPath(currentId, nextId);
  }
  return nextId;
};

/**
 * 上一首：只在已记录的播放历史里后退，历史到头就停住。
 *
 * 这里**不抽新歌**：历史只记录真正播过的歌，往回走不能凭空造出一首
 * “更早的歌”插进历史，否则连按上一首会把听过的歌重新排一遍。
 * 上一首是用户显式操作，允许回到已经播过的歌。
 */
const stepRandomPathBackward = (list: PlayData[], currentId: string) => {
  const listIdSet = new Set(list.map(item => item.id));
  randomPath = randomPath.filter(id => listIdSet.has(id));

  const currentIndexInPath = randomPath.indexOf(currentId);
  if (currentIndexInPath === -1) {
    // 当前歌不在历史里（手动选歌/列表变化）：以它为起点重新记录，没有更早的歌可退
    randomPath = [currentId];
    return undefined;
  }

  const targetIndex = currentIndexInPath - 1;
  if (targetIndex < 0) {
    // 历史到头：保持当前歌，不重新随机
    return undefined;
  }

  return randomPath[targetIndex];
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

/**
 * 播放当前音频。加载失败（NotSupportedError）时先刷新链接重试。
 * skipOnFailure 只在切歌后自动播放时为 true：刷新也失败就跳到下一首；
 * 用户手动点播放、stall 恢复等场景保持原样，不自动换歌
 */
const playAudioSafely = async ({ skipOnFailure = false }: { skipOnFailure?: boolean } = {}) => {
  // 先记下是哪一首：刷新链接是异步的，期间用户可能切歌，失败时不能把别的歌跳过
  const playItem = usePlayList.getState().getPlayItem?.();
  const onUnplayable = () => {
    if (skipOnFailure) skipUnplayable(playItem);
  };
  try {
    await audio.play();
  } catch (error) {
    if ((error as DOMException)?.name === "NotSupportedError") {
      const refreshed = await refreshCurrentAudioSource();
      if (refreshed) {
        try {
          await audio.play();
          return;
        } catch (retryError) {
          if ((retryError as DOMException)?.name === "NotSupportedError") {
            onUnplayable();
            return;
          }
          handlePlayError(retryError);
          return;
        }
      }
      // 音频加载失败且刷新链接也拿不到：自动切歌时跳到下一首，不能静默停在这里
      onUnplayable();
      return;
    }
    handlePlayError(error);
  }
};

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
  item?.type === "mv" && item?.source !== "local";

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

export const usePlayList = create<State & Action>()(
  persist(
    immer((set, get) => {
      const ensureAudioSrcValid = async () => {
        const { playId, list } = get();
        const currentPlayItem = list.find(item => item.id === playId);
        if (currentPlayItem?.source === "local" && currentPlayItem?.audioUrl) {
          if (audio.src !== currentPlayItem.audioUrl) {
            audio.src = currentPlayItem.audioUrl;
          }
          const currentTime = usePlayProgress.getState().currentTime;
          if (typeof currentTime === "number" && currentTime > 0) {
            audio.currentTime = currentTime;
          }
          return;
        }
        if (isUrlValid(currentPlayItem?.audioUrl)) {
          if (audio.src !== currentPlayItem.audioUrl) {
            audio.src = currentPlayItem.audioUrl;
          }
          const currentTime = usePlayProgress.getState().currentTime;
          if (typeof currentTime === "number" && currentTime > 0) {
            audio.currentTime = currentTime;
          }
          return;
        }

        if (currentPlayItem?.type === "mv" && currentPlayItem?.bvid && currentPlayItem?.cid) {
          const mvPlayData = await getDashUrl(currentPlayItem.bvid, currentPlayItem.cid);
          if (get().playId !== currentPlayItem.id) return;
          if (mvPlayData?.audioUrl) {
            if (audio.src !== mvPlayData.audioUrl) {
              audio.src = mvPlayData.audioUrl;
              const currentTime = usePlayProgress.getState().currentTime;
              if (typeof currentTime === "number") {
                audio.currentTime = currentTime;
              }
            }
            set(state => {
              const listItem = state.list.find(item => item.id === currentPlayItem.id);
              if (listItem) {
                listItem.audioUrl = mvPlayData.audioUrl;
                listItem.videoUrl = mvPlayData.videoUrl;
                listItem.isLossless = mvPlayData.isLossless;
                listItem.isDolby = mvPlayData.isDolby;
              }
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "mv",
              bvid: currentPlayItem.bvid,
              cid: currentPlayItem.cid,
              title: currentPlayItem.title,
              mvPlayData,
            });
            toastError("无法获取音频播放链接");
          }
        }

        if (currentPlayItem?.type === "audio" && currentPlayItem?.sid) {
          const musicPlayData = await getAudioUrl(currentPlayItem.sid);
          if (get().playId !== currentPlayItem.id) return;
          if (musicPlayData?.audioUrl) {
            if (audio.src !== musicPlayData.audioUrl) {
              audio.src = musicPlayData.audioUrl;
              const currentTime = usePlayProgress.getState().currentTime;
              if (typeof currentTime === "number") {
                audio.currentTime = currentTime;
              }
            }
            set(state => {
              const listItem = state.list.find(item => item.id === currentPlayItem.id);
              if (listItem) {
                listItem.audioUrl = musicPlayData.audioUrl;
                listItem.isLossless = musicPlayData.isLossless;
              }
            });
          } else {
            log.error("无法获取音频播放链接", {
              type: "audio",
              sid: currentPlayItem.sid,
              title: currentPlayItem.title,
              musicPlayData,
            });
            toastError("无法获取音频播放链接");
          }
        }
      };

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
              }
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

              // 单曲循环模式：
              // - onended 不触发（audio.loop=true 由浏览器处理），直接返回
              // - stall 兜底：浏览器原生循环失败，手动重置并续播
              if (get().playMode === PlayMode.Single) {
                if (isStall) {
                  audio.currentTime = 0;
                  // 重置追踪，让续播后 stall 能重新检测
                  touchStallTracking();
                  void playAudioSafely();
                }
                return;
              }

              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, audio.duration, audio.duration, 4);
                endPlayReport();
              }

              const currentIndex = get().list.findIndex(item => item.id === get().playId);
              // 顺序播放模式 + 已到列表最后一首 → 停止播放
              if (get().playMode === PlayMode.Sequence && currentIndex === get().list.length - 1) {
                audio.currentTime = 0;
                audio.pause();
                return;
              }

              // 其他情况：自动切下一首
              get().next();
            };

            audio.ontimeupdate = () => {
              const currentTime = Math.round(audio.currentTime * 100) / 100;
              usePlayProgress.getState().setCurrentTime(currentTime);
              const playItem = get().getPlayItem?.();
              if (shouldReportPlayRecord(playItem)) {
                void reportHeartbeat(playItem, currentTime, audio.duration, 0);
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
              // 单曲播放模式：依赖 audio.loop=true，不会触发 ended
              if (get().playMode === PlayMode.Single) {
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
              if (audio.paused || _stallTriggered) return;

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
                    void refreshCurrentAudioSource().then(refreshed => {
                      if (refreshed) {
                        // 换了新 src 后需等 metadata 加载才能 seek
                        const seekAndPlay = () => {
                          try {
                            audio.currentTime = currentTime;
                          } catch {
                            // metadata 尚未就绪，忽略
                          }
                          void playAudioSafely();
                          touchStallTracking();
                        };
                        if (audio.readyState >= 1) {
                          seekAndPlay();
                        } else {
                          audio.addEventListener("loadedmetadata", seekAndPlay, { once: true });
                        }
                      } else {
                        // 刷新链接失败 → 跳到下一首，避免永久卡死
                        log.error("Stall 检测：刷新链接失败，跳到下一首", { currentTime });
                        _stallTriggered = false;
                        handleSongEnd(true);
                      }
                    });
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
                if (details.seekTime) get().seek(Math.round(details.seekTime * 100) / 100);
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
              const playItem = get().list.find(item => item.id === get().playId);
              if (playItem) {
                await ensureAudioSrcValid();

                const localCurrentTime = usePlayProgress.getState().initCurrentTime();
                if (localCurrentTime) {
                  audio.currentTime = localCurrentTime;
                }

                updateMediaSession({
                  title: playItem.title,
                  artist: playItem.ownerName,
                  cover: playItem.pageCover,
                });
              }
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
          if (audio) {
            audio.playbackRate = rate;
          }
          set(state => {
            state.rate = rate;
          });
        },
        seek: s => {
          usePlayProgress.getState().setCurrentTime(s);
          if (audio) {
            audio.currentTime = s;
          }
        },
        togglePlay: async () => {
          if (!get().list?.length) {
            return;
          }

          if (!get().playId) {
            return;
          }

          if (audio.paused) {
            set(state => {
              state.isPlaying = true;
            });
            await ensureAudioSrcValid();
            await playAudioSafely();
          } else {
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
        play: async ({ type, bvid, sid, title, cover, ownerName, ownerMid, id, source, audioUrl }: PlayItem) => {
          const { list, playId, useShuffleBagRandom } = get();
          const currentItem = list?.find(item => item.id === playId);
          const sanitizedTitle = sanitizeTitle(title);
          const candidate = { type, bvid, sid, source, id };

          // 当前正在播放，如果暂停了则播放
          if (isSame(currentItem, candidate)) {
            if (audio.paused) {
              await ensureAudioSrcValid();
              await playAudioSafely();
            }
            return;
          }

          // 列表已存在
          const existItem = list?.find(item => isSame(item, candidate));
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
            try {
              await ensureAudioSrcValid();
              await playAudioSafely();
            } catch (error) {
              handlePlayError(error);
            }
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
                  },
                ]
              : [
                  {
                    id: idGenerator(),
                    type,
                    bvid,
                    sid,
                    title: sanitizedTitle,
                    cover: cover ? formatUrlProtocol(cover) : undefined,
                    ownerName,
                    ownerMid,
                  },
                ];
          // 补充缺失信息
          if (!isLocal && (!cover || !ownerName || !ownerMid)) {
            if (type === "mv" && bvid) {
              playItem = await getMVData(bvid);
            }

            if (type === "audio" && sid) {
              playItem = await getAudioData(sid);
            }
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
        playListItem: async (id: string) => {
          const { playId, useShuffleBagRandom } = get();
          if (playId === id) {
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
        playList: async items => {
          if (!items.length) {
            return;
          }

          const mappedList = items.map(item => ({
            ...item,
            title: sanitizeTitle(item.title),
            id: item.source === "local" && item.id ? item.id : idGenerator(),
          }));
          // 收藏夹/合集接口可能返回重复视频，同一首歌同一分集只保留一条
          const newList = dedupePlayData(mappedList).kept;

          resetRandomPlaybackState();
          resetPlaybackFailureState();
          set(state => {
            state.list = newList;
            state.playId = newList[0].id;
            // 旧列表遗留的 nextId 在新列表里不存在，必须清掉，否则下一次切歌会跳到空 id
            state.nextId = undefined;
          });
        },
        next: async () => {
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
                await playAudioSafely();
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
                await playAudioSafely();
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
            // 沿播放历史后退：历史上有上一站就直接走，没有才从本轮未播的歌里补
            const prevRandomId = stepRandomPathBackward(list, playId);
            if (prevRandomId) {
              set({ playId: prevRandomId });
            }
            return;
          }

          const prevIndex = (currentIndex - 1 + list.length) % list.length;

          set(state => {
            state.playId = list[prevIndex].id;
          });
        },
        addToNext: async ({ type, title, bvid, sid, cover, ownerName, ownerMid, id, source, audioUrl }) => {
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
              const currentItemIndex = list.findIndex(item => item.id === playId);
              if (currentItemIndex !== existItemIndex - 1) {
                state.list.splice(existItemIndex, 1);
                state.list.splice(currentItemIndex, 0, list[existItemIndex]);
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
                    sid,
                    title: sanitizedTitle,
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

async function refreshCurrentAudioSource(): Promise<boolean> {
  const { getPlayItem } = usePlayList.getState?.() ?? {};
  const playItem = getPlayItem?.();

  if (!playItem) {
    return false;
  }

  try {
    if (playItem.type === "mv" && playItem.bvid && playItem.cid) {
      const mvPlayData = await getDashUrl(playItem.bvid, playItem.cid);
      if (usePlayList.getState().playId !== playItem.id) return false;
      if (mvPlayData?.audioUrl) {
        audio.src = mvPlayData.audioUrl;
        usePlayList.setState(state => {
          const listItem = state.list.find(item => item.id === playItem.id);
          if (listItem) {
            listItem.audioUrl = mvPlayData.audioUrl;
            listItem.videoUrl = mvPlayData.videoUrl;
            listItem.isLossless = mvPlayData.isLossless;
            listItem.isDolby = mvPlayData.isDolby;
          }
        });
        return true;
      }
    }

    if (playItem.type === "audio" && playItem.sid) {
      const musicPlayData = await getAudioUrl(playItem.sid);
      if (usePlayList.getState().playId !== playItem.id) return false;
      if (musicPlayData?.audioUrl) {
        audio.src = musicPlayData.audioUrl;
        usePlayList.setState(state => {
          const listItem = state.list.find(item => item.id === playItem.id);
          if (listItem) {
            listItem.audioUrl = musicPlayData.audioUrl;
            listItem.isLossless = musicPlayData.isLossless;
          }
        });
        return true;
      }
    }
  } catch (refreshError) {
    log.error("刷新播放链接失败", {
      playItem,
      refreshError,
    });
    handlePlayError(refreshError);
  }

  return false;
}

/** 切歌后加载新链接并播放；这里的播放失败会自动跳到下一首 */
function resetAudioAndPlay(url: string) {
  audio.src = url;
  audio.currentTime = 0;
  audio.load();
  void playAudioSafely({ skipOnFailure: true });
}

// 切换歌曲时，更新当前播放的歌曲信息
usePlayList.subscribe(async (state, prevState) => {
  if (state.playId !== prevState.playId) {
    // 切歌时重置 stall 检测状态
    resetStallState();
    if (!state.playId) {
      const prevPlayItem = prevState.list.find(item => item.id === prevState.playId);
      if (shouldReportPlayRecord(prevPlayItem)) {
        endPlayReport();
      }
    }

    if (audio && !audio.paused) {
      audio.pause();
      audio.currentTime = 0;
    }
    // 切换歌曲
    if (state.playId) {
      const playItem = state.list.find(item => item.id === state.playId);
      if (playItem) {
        if (shouldReportPlayRecord(playItem)) {
          void beginPlayReport(playItem);
        }
      }
      if (playItem?.source === "local" && playItem?.audioUrl && audio.paused) {
        resetAudioAndPlay(playItem.audioUrl);
        return;
      }
      if (isUrlValid(playItem?.audioUrl) && audio.paused) {
        resetAudioAndPlay(playItem.audioUrl);
        return;
      }

      try {
        await loadAndPlay(playItem);
      } catch (error) {
        // 请求抛错（网络中断、接口风控等）也要跳过，不能静默停住
        log.error("切歌时加载播放数据出错", {
          bvid: playItem?.bvid,
          sid: playItem?.sid,
          title: playItem?.title,
          error,
        });
        skipUnplayable(playItem);
      }
    }
  }
});

/**
 * 为新切到的歌曲取播放链接并开始播放。
 * 取链接失败会隔 1 秒重试一次；仍然拿不到就自动跳到下一首，不能停在原地。
 * 每次 await 之后都要确认用户没有切歌，旧请求不能再抢回播放/写错列表项。
 */
async function loadAndPlay(playItem: PlayData | undefined) {
  const isStale = () => usePlayList.getState().playId !== playItem?.id;

  if (playItem?.type === "mv" && playItem.bvid && playItem.cid) {
    const { bvid, cid } = playItem;
    const mvPlayData = await fetchWithRetry(
      () => getDashUrl(bvid, cid),
      data => Boolean(data?.audioUrl),
      isStale,
    );
    if (isStale()) return;
    if (!mvPlayData?.audioUrl) {
      log.error("无法获取音频播放链接", { type: "mv", bvid, cid, title: playItem.title });
      skipUnplayable(playItem);
      return;
    }

    resetAudioAndPlay(mvPlayData.audioUrl);
    updateMediaSession({
      title: playItem.pageTitle || playItem.title,
      artist: playItem.ownerName,
      cover: playItem.pageCover,
    });
    usePlayList.setState(state => {
      const listItem = state.list.find(item => item.id === playItem.id);
      if (listItem) {
        listItem.audioUrl = mvPlayData.audioUrl;
        listItem.videoUrl = mvPlayData.videoUrl;
        listItem.isLossless = mvPlayData.isLossless;
        listItem.isDolby = mvPlayData.isDolby;
      }
    });
    return;
  }

  if (playItem?.type === "mv" && playItem.bvid) {
    const { bvid } = playItem;
    // 收藏夹等列表里的条目可能只有 bvid，先取分集信息拿到 cid
    const mvData = await fetchWithRetry(
      () => getMVData(bvid),
      data => Boolean(data?.[0]?.cid),
      isStale,
    );
    if (isStale()) return;
    const [firstMV, ...restMV] = mvData ?? [];
    if (!firstMV?.cid) {
      log.error("无法获取音频播放链接", { type: "mv", bvid, title: playItem.title, reason: "分集信息为空" });
      skipUnplayable(playItem);
      return;
    }

    const firstCid = firstMV.cid;
    const mvPlayData = await fetchWithRetry(
      () => getDashUrl(bvid, firstCid),
      data => Boolean(data?.audioUrl),
      isStale,
    );
    if (isStale()) return;
    if (!mvPlayData?.audioUrl) {
      log.error("无法获取音频播放链接", { type: "mv", bvid, cid: firstCid, title: firstMV.title });
      skipUnplayable(playItem);
      return;
    }

    resetAudioAndPlay(mvPlayData.audioUrl);
    updateMediaSession({
      title: firstMV.pageTitle || firstMV.title,
      artist: firstMV.ownerName,
      cover: firstMV.pageCover,
    });
    usePlayList.setState(state => {
      const listItemIndex = state.list.findIndex(item => item.id === playItem.id);
      if (listItemIndex === -1) return;
      state.list.splice(
        listItemIndex,
        1,
        {
          ...firstMV,
          audioUrl: mvPlayData.audioUrl,
          videoUrl: mvPlayData.videoUrl,
          isLossless: mvPlayData.isLossless,
          isDolby: mvPlayData.isDolby,
        },
        ...restMV,
      );
      state.playId = firstMV.id;
    });
    replaceRandomPlayedId(playItem.id, firstMV.id);
    return;
  }

  if (playItem?.type === "audio" && playItem.sid) {
    const { sid } = playItem;
    const musicPlayData = await fetchWithRetry(
      () => getAudioUrl(sid),
      data => Boolean(data?.audioUrl),
      isStale,
    );
    if (isStale()) return;
    if (!musicPlayData?.audioUrl) {
      log.error("无法获取音频播放链接", { type: "audio", sid, title: playItem.title });
      skipUnplayable(playItem);
      return;
    }

    resetAudioAndPlay(musicPlayData.audioUrl);
    updateMediaSession({
      title: playItem.title,
      artist: playItem.ownerName,
      cover: playItem.pageCover,
    });
    usePlayList.setState(state => {
      const listItem = state.list.find(item => item.id === playItem.id);
      if (listItem) {
        listItem.audioUrl = musicPlayData.audioUrl;
      }
    });
    return;
  }

  // 条目缺少能取链接的信息（没有 bvid/sid、本地文件丢失等）：同样跳过
  if (playItem) {
    log.error("无法获取音频播放链接", { type: playItem.type, title: playItem.title, reason: "缺少播放信息" });
    skipUnplayable(playItem);
  }
}
