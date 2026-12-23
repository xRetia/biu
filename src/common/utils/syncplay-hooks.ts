import type { PlayData, PlayItem } from "@/store/play-list";

/**
 * 一起听（Syncplay）房间激活时，播放器对外提供的钩子。
 * play-list 在这些入口把本地操作转交给同步控制器，由服务端广播后再驱动播放。
 * 单独放在这里避免 play-list 与 syncplay-controller 互相导入。
 */
export interface SyncplayHooks {
  togglePlay: () => boolean;
  seek: (seconds: number) => boolean;
  next: () => boolean;
  prev: () => boolean;
  togglePlayMode?: () => boolean;
  setRate?: (rate: number) => boolean;
  playItemById: (id: string) => boolean;
  play: (item: PlayItem) => boolean;
  playList: (items: PlayItem[]) => boolean;
  addList: (items: PlayItem[]) => boolean;
  addToNext: (item: PlayItem) => boolean;
  remove: (item: PlayData) => boolean;
  delPage?: (id: string) => boolean;
  clear: () => boolean;
  /** 曲目自然播完（或 stall 兜底判定末尾） */
  onEnded: () => boolean;
  /** 远程切歌后，loadAndPlay 加载音频时要对齐到的房间位置与暂停状态 */
  getTarget: () => { position: number; paused: boolean } | undefined;
  /** 本地播放项发生变化（playId 变更）时通知房间 */
  onLocalTrackChanged?: (item: PlayData) => void;
}

let activeHooks: SyncplayHooks | undefined;
let bypassDepth = 0;

export function setSyncplayHooks(hooks?: SyncplayHooks) {
  activeHooks = hooks;
}

/** 房间钩子（含 getTarget）；同步控制器内部驱动播放器时仍然需要读房间目标 */
export function getSyncplayHooks(): SyncplayHooks | undefined {
  return activeHooks;
}

/** 控制类钩子：同步控制器内部驱动播放器时绕过，避免本地操作再次上报服务端 */
export function getSyncplayControlHooks(): SyncplayHooks | undefined {
  return bypassDepth > 0 ? undefined : activeHooks;
}

export function withSyncplayBypass<T>(task: () => T): T {
  bypassDepth += 1;
  try {
    return task();
  } finally {
    bypassDepth -= 1;
  }
}

/** 是否处于一起听房间中（播放器据此跳过本地进度持久化与历史上报） */
export function isSyncplayActive(): boolean {
  return Boolean(activeHooks);
}
