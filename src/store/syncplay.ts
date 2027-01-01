import { create } from "zustand";

import type { SyncplayFileInfo } from "@/common/utils/syncplay-protocol";

export type SyncplayStatus = "disconnected" | "connecting" | "connected" | "reconnecting";

export interface SyncplayMember {
  name: string;
  room?: string;
  file?: SyncplayFileInfo;
  isReady?: boolean | null;
  controller?: boolean;
  isSelf?: boolean;
}

export interface SyncplayChatMessage {
  username: string;
  message: string;
  at: number;
  system?: boolean;
}

export type SongRequestPolicy = "host" | "admin" | "all";

interface SyncplayState {
  status: SyncplayStatus;
  serverHost: string;
  serverPort: number;
  username: string;
  room: string;
  password: string;
  error?: string;
  motd?: string;
  serverVersion?: string;
  members: SyncplayMember[];
  playlist: string[];
  playlistIndex: number | null;
  playlistOwner?: string | null;
  isReady: boolean;
  roomPaused: boolean;
  chat: SyncplayChatMessage[];
  /** 房主用户名 */
  hostName?: string;
  serverEnforced: boolean;
  setServerEnforced: (enforced: boolean) => void;
  roomHasPassword: boolean;
  setRoomHasPassword: (hasPassword: boolean) => void;
  roomBans: string[];
  setRoomBans: (bans: string[]) => void;
  /** 管理员用户名列表 */
  admins: string[];
  /** 允许点歌的角色：房主 / 管理员 / 所有人 */
  songRequestPolicy: SongRequestPolicy;
  /** 成员头像地址（按用户名） */
  avatars: Record<string, string>;
  /** 服务端生成的网页分享链接 */
  roomShareLink?: string;
  /** 服务端生成的客户端房间深链 */
  roomShareDeepLink?: string;
  /** 房间同步的播放模式（PlayMode 枚举值） */
  roomPlayMode?: number;
  /** 房间同步的播放倍速 */
  roomRate?: number;
  setStatus: (status: SyncplayStatus) => void;
  setConnectionParams: (
    params: Partial<Pick<SyncplayState, "serverHost" | "serverPort" | "username" | "room" | "password">>,
  ) => void;
  setError: (error?: string) => void;
  setMotd: (motd?: string) => void;
  setServerVersion: (version?: string) => void;
  setMembers: (members: SyncplayMember[]) => void;
  setPlaylist: (playlist: string[], owner?: string | null) => void;
  setPlaylistIndex: (index: number | null) => void;
  setReady: (ready: boolean) => void;
  setRoomPaused: (paused: boolean) => void;
  setHostName: (name?: string) => void;
  setAdmins: (admins: string[]) => void;
  setSongRequestPolicy: (policy: SongRequestPolicy) => void;
  setRoomPlaySettings: (settings: { playMode?: number; rate?: number }) => void;
  setAvatar: (name: string, face?: string) => void;
  setRoomShareLink: (shareLink?: string) => void;
  setRoomShareDeepLink: (shareDeepLink?: string) => void;
  pushChat: (message: SyncplayChatMessage) => void;
  resetRoom: () => void;
}

const CONNECTION_STORAGE_KEY = "syncplay-connection";
const MAX_CHAT_MESSAGES = 100;

const DEFAULT_SYNCPLAY_HOST = "wss://biumusic.xyz";
const DEFAULT_SYNCPLAY_PORT = 443;
const LEGACY_SERVER_HOSTS = new Set(["frp-art.com"]);

interface StoredConnection {
  serverHost?: string;
  serverPort?: number;
  username?: string;
  room?: string;
}

function readStoredConnection(): StoredConnection {
  try {
    const raw = localStorage.getItem(CONNECTION_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredConnection;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function persistSyncplayConnection(params: {
  serverHost: string;
  serverPort: number;
  username: string;
  room: string;
}) {
  try {
    localStorage.setItem(CONNECTION_STORAGE_KEY, JSON.stringify(params));
  } catch {
    // 存储不可用时忽略
  }
}

const stored = typeof localStorage !== "undefined" ? readStoredConnection() : {};
const storedHostIsLegacy = Boolean(stored.serverHost && LEGACY_SERVER_HOSTS.has(stored.serverHost));
const initialServerHost = stored.serverHost && !storedHostIsLegacy ? stored.serverHost : DEFAULT_SYNCPLAY_HOST;
const initialServerPort =
  stored.serverHost && !storedHostIsLegacy ? stored.serverPort || DEFAULT_SYNCPLAY_PORT : DEFAULT_SYNCPLAY_PORT;

export const useSyncplayStore = create<SyncplayState>(set => ({
  status: "disconnected",
  serverHost: initialServerHost,
  serverPort: initialServerPort,
  username: stored.username || "",
  room: stored.room || "",
  password: "",
  error: undefined,
  motd: undefined,
  serverVersion: undefined,
  members: [],
  playlist: [],
  playlistIndex: null,
  playlistOwner: null,
  isReady: false,
  roomPaused: true,
  chat: [],
  hostName: undefined,
  serverEnforced: false,
  setServerEnforced: serverEnforced => set({ serverEnforced }),
  roomHasPassword: false,
  setRoomHasPassword: roomHasPassword => set({ roomHasPassword }),
  roomBans: [],
  setRoomBans: roomBans => set({ roomBans: [...new Set(roomBans)].filter(Boolean) }),
  admins: [],
  songRequestPolicy: "all",
  avatars: {},
  roomShareLink: undefined,
  roomShareDeepLink: undefined,
  roomPlayMode: undefined,
  roomRate: undefined,
  setStatus: status => set({ status }),
  setConnectionParams: params => set(state => ({ ...state, ...params })),
  setError: error => set({ error }),
  setMotd: motd => set({ motd }),
  setServerVersion: serverVersion => set({ serverVersion }),
  setMembers: members => set({ members }),
  setPlaylist: (playlist, owner) => set({ playlist, playlistOwner: owner ?? null }),
  setPlaylistIndex: playlistIndex => set({ playlistIndex }),
  setReady: isReady => set({ isReady }),
  setRoomPaused: roomPaused => set({ roomPaused }),
  setHostName: hostName => set({ hostName }),
  setAdmins: admins => set({ admins: [...new Set(admins)].filter(Boolean) }),
  setSongRequestPolicy: songRequestPolicy => set({ songRequestPolicy }),
  setRoomPlaySettings: settings =>
    set(state => ({
      roomPlayMode: settings.playMode ?? state.roomPlayMode,
      roomRate: settings.rate ?? state.roomRate,
    })),
  setAvatar: (name, face) =>
    set(state => {
      if (!name || !face) {
        if (!name || !(name in state.avatars)) return state;
        const next = { ...state.avatars };
        delete next[name];
        return { avatars: next };
      }
      if (state.avatars[name] === face) return state;
      return { avatars: { ...state.avatars, [name]: face } };
    }),
  setRoomShareLink: roomShareLink => set({ roomShareLink: roomShareLink || undefined }),
  setRoomShareDeepLink: roomShareDeepLink => set({ roomShareDeepLink: roomShareDeepLink || undefined }),
  pushChat: message =>
    set(state => {
      // 本地乐观消息与服务端回显去重：同一个人 5 秒内发送相同内容只保留一条
      const last = state.chat.at(-1);
      if (
        last &&
        last.username === message.username &&
        last.message === message.message &&
        message.at - last.at < 5000
      ) {
        return state;
      }
      return { chat: [...state.chat, message].slice(-MAX_CHAT_MESSAGES) };
    }),
  resetRoom: () =>
    set({
      error: undefined,
      motd: undefined,
      serverVersion: undefined,
      members: [],
      playlist: [],
      playlistIndex: null,
      playlistOwner: null,
      isReady: false,
      roomPaused: true,
      chat: [],
      hostName: undefined,
      serverEnforced: false,
      roomHasPassword: false,
      roomBans: [],
      admins: [],
      songRequestPolicy: "all",
      avatars: {},
      roomShareLink: undefined,
      roomShareDeepLink: undefined,
      roomPlayMode: undefined,
      roomRate: undefined,
    }),
}));
