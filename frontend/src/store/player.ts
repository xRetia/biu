import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

import { getVideoView } from "@app/api/bilibili";
import { normalizeImageUrl, stripHtml } from "@app/lib/utils";
import { toast } from "@app/store/toast";

export type PlayMode = "sequence" | "loop" | "random" | "single";

export interface Track {
  id: string;
  bvid: string;
  cid: number;
  aid?: number;
  title: string;
  cover?: string;
  owner?: string;
  ownerMid?: number;
  pageTitle?: string;
  duration?: number;
}

export interface TrackSeed {
  bvid: string;
  title: string;
  cover?: string;
  owner?: string;
  ownerMid?: number;
  duration?: number;
}

interface PlayerStatus {
  position: number;
  duration: number;
  is_playing: boolean;
  is_finished: boolean;
  error: string | null;
}

interface PlayerState {
  queue: Track[];
  currentId?: string;
  isPlaying: boolean;
  isLoading: boolean;
  progress: number;
  duration: number;
  volume: number;
  muted: boolean;
  mode: PlayMode;
  rate: number;
  error?: string;
  queueOpen: boolean;

  playVideo: (seed: TrackSeed) => Promise<void>;
  toggle: () => Promise<void>;
  next: () => void;
  prev: () => void;
  playAt: (trackId: string) => Promise<void>;
  remove: (trackId: string) => void;
  clearQueue: () => void;
  seek: (seconds: number) => void;
  setVolume: (volume: number) => void;
  toggleMute: () => void;
  cycleMode: () => void;
  setRate: (rate: number) => void;
  setQueueOpen: (open: boolean) => void;
  retry: () => Promise<void>;
}

const MODE_ORDER: PlayMode[] = ["sequence", "loop", "random", "single"];
const STORAGE_KEY = "biu:frontend:player:v1";

interface PersistedPlayer {
  queue: Track[];
  currentId?: string;
  volume: number;
  muted: boolean;
  mode: PlayMode;
  rate: number;
}

function isTrack(value: unknown): value is Track {
  if (!value || typeof value !== "object") return false;
  const track = value as Record<string, unknown>;

  return (
    typeof track.id === "string" &&
    typeof track.bvid === "string" &&
    typeof track.cid === "number" &&
    typeof track.title === "string"
  );
}

function readPersisted(): Partial<PersistedPlayer> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};

    const parsed = JSON.parse(raw) as Partial<PersistedPlayer>;
    const queue = Array.isArray(parsed.queue) ? parsed.queue.filter(isTrack) : [];
    const volume = typeof parsed.volume === "number" ? Math.min(1, Math.max(0, parsed.volume)) : 0.8;

    return {
      queue,
      currentId: queue.some(track => track.id === parsed.currentId) ? parsed.currentId : undefined,
      volume,
      muted: Boolean(parsed.muted),
      mode: MODE_ORDER.includes(parsed.mode as PlayMode) ? (parsed.mode as PlayMode) : "sequence",
      rate: typeof parsed.rate === "number" ? Math.min(2, Math.max(0.5, parsed.rate)) : 1,
    };
  } catch {
    return {};
  }
}

const persisted = readPersisted();

let loadToken = 0;
let viewToken = 0;
let loadedId: string | undefined;

function errorMessage(cause: unknown, fallback: string): string {
  if (typeof cause === "string" && cause.length > 0) return cause;
  if (cause instanceof Error && cause.message) return cause.message;
  return fallback;
}

function syncMediaSession(track?: Track) {
  if (typeof navigator === "undefined" || !("mediaSession" in navigator)) return;

  if (!track) {
    navigator.mediaSession.metadata = null;
    return;
  }

  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: track.pageTitle ? `${track.title} - ${track.pageTitle}` : track.title,
      artist: track.owner ?? "",
      album: "Biu",
      artwork: track.cover ? [{ src: track.cover }] : [],
    });
  } catch {
    // 忽略媒体会话设置失败
  }
}

export const usePlayer = create<PlayerState>()((set, get) => {
  async function startTrack(track: Track, autoplay = true) {
    const token = ++loadToken;

    loadedId = undefined;
    set({
      currentId: track.id,
      isLoading: true,
      isPlaying: false,
      progress: 0,
      duration: track.duration ?? 0,
      error: undefined,
    });
    syncMediaSession(track);

    try {
      await invoke("player_load", {
        bvid: track.bvid,
        cid: track.cid,
        volume: get().volume,
        muted: get().muted,
        token,
      });

      if (token !== loadToken) return;

      if (!autoplay) {
        await invoke("player_pause");
        if (token !== loadToken) return;
      }

      loadedId = track.id;
      set({ isLoading: false, isPlaying: autoplay, error: undefined });
    } catch (cause) {
      if (token !== loadToken) return;

      const message = errorMessage(cause, "播放失败");
      set({ isLoading: false, isPlaying: false, error: message });
      toast.error(message);
    }
  }

  return {
    queue: persisted.queue ?? [],
    currentId: persisted.currentId,
    isPlaying: false,
    isLoading: false,
    progress: 0,
    duration: 0,
    volume: persisted.volume ?? 0.8,
    muted: persisted.muted ?? false,
    mode: persisted.mode ?? "sequence",
    rate: persisted.rate ?? 1,
    error: undefined,
    queueOpen: false,

    playVideo: async seed => {
      const token = ++viewToken;

      set({ isLoading: true, error: undefined });

      try {
        const response = await getVideoView(seed.bvid);

        if (token !== viewToken) return;
        if (response.code !== 0) {
          throw new Error(response.message || "获取视频信息失败");
        }

        const data = response.data;
        const pages = data.pages?.length
          ? data.pages
          : [{ cid: data.cid, page: 1, part: data.title, duration: data.duration }];

        const tracks: Track[] = pages.map(page => ({
          id: `${seed.bvid}:${page.cid}`,
          bvid: seed.bvid,
          cid: page.cid,
          aid: data.aid,
          title: stripHtml(seed.title || data.title),
          pageTitle: pages.length > 1 ? stripHtml(page.part) : undefined,
          cover: seed.cover ?? normalizeImageUrl(data.pic),
          owner: seed.owner ?? data.owner?.name,
          ownerMid: seed.ownerMid ?? data.owner?.mid,
          duration: page.duration,
        }));

        set({ queue: tracks });
        await startTrack(tracks[0]);
      } catch (cause) {
        if (token !== viewToken) return;
        const message = errorMessage(cause, "获取视频信息失败");
        set({ isLoading: false, isPlaying: false, error: message });
        toast.error(message);
      }
    },

    toggle: async () => {
      const state = get();

      if (state.isLoading) return;

      if (!loadedId || !state.currentId) {
        const track = state.queue.find(item => item.id === state.currentId) ?? state.queue[0];

        if (track) {
          await startTrack(track);
        }

        return;
      }

      if (state.isPlaying) {
        await invoke("player_pause");
        set({ isPlaying: false });
        return;
      }

      try {
        const status = await invoke<PlayerStatus>("player_status");

        if (status.is_finished) {
          const track = state.queue.find(item => item.id === state.currentId) ?? state.queue[0];
          if (track) await startTrack(track);
        } else {
          await invoke("player_resume");
          set({ isPlaying: true, error: undefined });
        }
      } catch (cause) {
        toast.error(errorMessage(cause, "播放失败"));
      }
    },

    next: () => {
      const { queue, currentId, mode } = get();
      if (queue.length === 0) return;

      const index = queue.findIndex(track => track.id === currentId);

      if (mode === "sequence") {
        if (index + 1 >= queue.length) {
          loadToken += 1;
          loadedId = undefined;
          void invoke("player_stop");
          set({ isPlaying: false, progress: 0 });
          return;
        }

        void startTrack(queue[index + 1]);
        return;
      }

      if (mode === "random") {
        let nextIndex = index;

        if (queue.length > 1) {
          do {
            nextIndex = Math.floor(Math.random() * queue.length);
          } while (nextIndex === index);
        } else {
          nextIndex = 0;
        }

        void startTrack(queue[nextIndex]);
        return;
      }

      void startTrack(queue[(index + 1) % queue.length]);
    },

    prev: () => {
      const { queue, currentId, mode } = get();
      if (queue.length === 0) return;

      if (loadedId && get().progress > 3) {
        void invoke("player_seek", { seconds: 0 });
        set({ progress: 0 });
        return;
      }

      const index = queue.findIndex(track => track.id === currentId);

      if (mode === "random" && queue.length > 1) {
        let prevIndex = index;

        do {
          prevIndex = Math.floor(Math.random() * queue.length);
        } while (prevIndex === index);

        void startTrack(queue[prevIndex]);
        return;
      }

      void startTrack(queue[(index - 1 + queue.length) % queue.length]);
    },

    playAt: async trackId => {
      const state = get();
      const track = state.queue.find(item => item.id === trackId);
      if (!track) return;

      if (track.id === state.currentId && loadedId === trackId) {
        if (state.isPlaying) {
          await invoke("player_pause");
          set({ isPlaying: false });
        } else {
          await invoke("player_resume");
          set({ isPlaying: true });
        }
        return;
      }

      await startTrack(track);
    },

    remove: trackId => {
      const { queue, currentId, isPlaying } = get();
      const index = queue.findIndex(track => track.id === trackId);
      if (index < 0) return;

      const nextQueue = queue.filter(track => track.id !== trackId);

      if (trackId !== currentId) {
        set({ queue: nextQueue });
        return;
      }

      loadToken += 1;
      loadedId = undefined;
      void invoke("player_stop");
      syncMediaSession();

      if (nextQueue.length === 0) {
        set({ queue: [], currentId: undefined, isPlaying: false, progress: 0, duration: 0, error: undefined });
        return;
      }

      const nextTrack = nextQueue[Math.min(index, nextQueue.length - 1)];

      set({
        queue: nextQueue,
        currentId: nextTrack.id,
        isPlaying: false,
        progress: 0,
        duration: nextTrack.duration ?? 0,
        error: undefined,
      });

      if (isPlaying) {
        void startTrack(nextTrack);
      }
    },

    clearQueue: () => {
      loadToken += 1;
      loadedId = undefined;
      void invoke("player_stop");
      syncMediaSession();
      set({ queue: [], currentId: undefined, isPlaying: false, progress: 0, duration: 0, error: undefined });
    },

    seek: seconds => {
      if (!loadedId) return;
      const duration = get().duration;
      const target = Math.min(Math.max(seconds, 0), duration || 0);
      void invoke("player_seek", { seconds: target });
      set({ progress: target });
    },

    setVolume: volume => {
      const next = Math.min(1, Math.max(0, volume));
      const muted = next === 0 ? get().muted : false;
      void invoke("player_set_volume", { volume: muted ? 0 : next });
      set({ volume: next, muted });
    },

    toggleMute: () => {
      const muted = !get().muted;
      void invoke("player_set_volume", { volume: muted ? 0 : get().volume });
      set({ muted });
    },

    cycleMode: () => {
      const index = MODE_ORDER.indexOf(get().mode);
      const mode = MODE_ORDER[(index + 1) % MODE_ORDER.length];
      set({ mode });
    },

    setRate: rate => {
      const next = Math.min(2, Math.max(0.5, rate));
      set({ rate: next });
    },

    setQueueOpen: open => set({ queueOpen: open }),

    retry: async () => {
      const state = get();
      const track = state.queue.find(item => item.id === state.currentId) ?? state.queue[0];
      if (track) {
        await startTrack(track);
      }
    },
  };
});

let statusInFlight = false;

if (typeof window !== "undefined") {
  window.setInterval(() => {
    if (statusInFlight) return;

    const state = usePlayer.getState();
    if (!state.currentId || !loadedId || state.isLoading) return;

    const expectedId = state.currentId;
    statusInFlight = true;

    void invoke<PlayerStatus>("player_status")
      .then(status => {
        statusInFlight = false;
        const current = usePlayer.getState();
        if (!loadedId || current.currentId !== expectedId) return;

        if (status.is_finished && current.isPlaying) {
          usePlayer.setState({ isPlaying: false });

          if (current.mode === "single") {
            void current.retry();
          } else {
            current.next();
          }
          return;
        }

        if (!status.is_finished && status.is_playing !== current.isPlaying) {
          usePlayer.setState({ isPlaying: status.is_playing });
        }

        if (Math.abs(status.position - current.progress) >= 0.1) {
          usePlayer.setState({ progress: status.position });
        }
      })
      .catch(() => {
        statusInFlight = false;
      });
  }, 250);
}

usePlayer.subscribe((state, prev) => {
  if (
    state.queue === prev.queue &&
    state.currentId === prev.currentId &&
    state.volume === prev.volume &&
    state.muted === prev.muted &&
    state.mode === prev.mode &&
    state.rate === prev.rate
  ) {
    return;
  }

  const persistedState: PersistedPlayer = {
    queue: state.queue,
    currentId: state.currentId,
    volume: state.volume,
    muted: state.muted,
    mode: state.mode,
    rate: state.rate,
  };

  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(persistedState));
  } catch {
    // 存储不可用或已满，忽略持久化失败
  }
});
