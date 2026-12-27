import { create } from "zustand";

import { isSyncplayActive } from "@/common/utils/syncplay-hooks";

/** 播放进度写入 localStorage 的最小间隔：保证跨版本同步足够新，又避免频繁写盘。 */
const PROGRESS_SAVE_INTERVAL_MS = 5000;

let lastSavedAt = 0;

interface ProgressState {
  currentTime: number;
  setCurrentTime: (time: number) => void;
  initCurrentTime: () => number;
  saveCurrentTime: (force?: boolean) => void;
}

export const usePlayProgress = create<ProgressState>((set, get) => ({
  currentTime: 0,
  initCurrentTime: () => {
    const saved = Number(localStorage.getItem("play-current-time"));
    const time = Number.isFinite(saved) && saved > 0 ? saved : 0;
    set({ currentTime: time });
    return time;
  },
  saveCurrentTime: (force = false) => {
    if (isSyncplayActive()) return;
    const time = get().currentTime;
    if (!Number.isFinite(time) || time < 0) return;
    // 零秒也是有效进度。切歌和回到开头时立即写入，旧版同步也需要收到明确的 0。
    if (time === 0) {
      lastSavedAt = 0;
      if (localStorage.getItem("play-current-time") !== "0") localStorage.setItem("play-current-time", "0");
      return;
    }
    const now = Date.now();
    if (!force && now - lastSavedAt < PROGRESS_SAVE_INTERVAL_MS) return;
    lastSavedAt = now;
    localStorage.setItem("play-current-time", time.toString());
  },
  setCurrentTime: (time: number) => {
    set({ currentTime: time });
    get().saveCurrentTime();
  },
}));
