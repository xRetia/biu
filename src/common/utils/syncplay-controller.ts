import { addToast } from "@heroui/react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { SyncplayRoomInvite } from "@/common/utils/syncplay-invite";

import { PlayMode } from "@/common/constants/audio";
import log from "@/common/utils/log";
import {
  decodeSyncplayFile,
  encodeSyncplayFile,
  isSameSyncplayName,
  syncplayFileForTrack,
  trackFromPlayData,
  type SyncplayFilePayload,
  type SyncplayTrack,
} from "@/common/utils/syncplay-file";
import { setSyncplayHooks, withSyncplayBypass, type SyncplayHooks } from "@/common/utils/syncplay-hooks";
import {
  SyncplayProtocolClient,
  type SyncplayBiuRoomState,
  type SyncplayIncoming,
  type SyncplayOutgoing,
  type SyncplayServerHello,
  type SyncplaySetUserInfo,
  type SyncplayUser,
} from "@/common/utils/syncplay-protocol";
import {
  canControlPlayback,
  canHostControl,
  canRequestSongs,
  decodeRoomControl,
  decodeRoomProfile,
  encodeRoomControl,
  encodeRoomProfile,
  isRoomControlEntry,
  isRoomAdmin,
  isRoomHost,
  preferHostClaim,
  type RoomControlMessage,
  type RoomControlState,
  type SongRequestPolicy,
} from "@/common/utils/syncplay-room-control";
import { deriveSyncplayRoomKey, hashSyncplayRoomPassword } from "@/common/utils/syncplay-room-key";
import { formatUrlProtocol } from "@/common/utils/url";
import { getAudioSongInfo } from "@/service/audio-song-info";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { useBBPTokenStore } from "@/store/bbp-token";
import {
  audio,
  isSame,
  markQueueEdit,
  restorePlaybackSession,
  usePlayList,
  type PlayData,
  type PlayItem,
} from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";
import { persistSyncplayConnection, useSyncplayStore } from "@/store/syncplay";
import { useUser } from "@/store/user";

/**
 * 一起听同步控制器。
 *
 * 数据面：每个客户端自己向 B 站取流并本地播放；控制面走 Syncplay 服务器。
 * 队列存在 Syncplay 的共享播放列表里（字符串数组，每条是 encodeSyncplayFile 的结果），
 * 播放进度/暂停由服务端每秒广播的 State 对齐。
 */

const SEEK_THRESHOLD = 1;
const PREPARE_POLL_INTERVAL = 120;
const PREPARE_POLL_LIMIT = 80;
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000, 12000];
const RECONNECT_ALIGN_WINDOW = 2500;

let protocol: SyncplayProtocolClient | undefined;
let unlistenMessage: (() => void) | undefined;
let unlistenClosed: (() => void) | undefined;
/** WebSocket 传输（ws:// / wss:// 地址）：前端直接建连，不经过 Rust TCP 传输 */
let wsSocket: WebSocket | undefined;
let cancelSocketOpen: (() => void) | undefined;
let joinRequest = 0;
let transportMode: "tcp" | "ws" = "tcp";
let fallbackRoomSwitching = false;

function isWebSocketHost(host: string) {
  return /^(wss?|https?):\/\//i.test(host.trim());
}

function isOfficialServerHost(host: string) {
  const hostname = host
    .trim()
    .replace(/^(wss?|https?):\/\//i, "")
    .split(/[/:]/)[0]
    .toLowerCase();
  return hostname === "syncplay.pl" || hostname.endsWith(".syncplay.pl");
}

function resolveWebSocketUrl(host: string, port?: number) {
  let trimmed = host.trim();
  if (/^https:\/\//i.test(trimmed)) trimmed = `wss://${trimmed.slice("https://".length)}`;
  else if (/^http:\/\//i.test(trimmed)) trimmed = `ws://${trimmed.slice("http://".length)}`;
  if (!/^wss?:\/\//i.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    if (!url.port && port) url.port = String(port);
    return url.toString().replace(/\/$/, "");
  } catch {
    return trimmed;
  }
}
let reconcileTimer: ReturnType<typeof setInterval> | undefined;
let reconnectAttempts = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let activeConnection: ConnectionParams | undefined;

interface JoinWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}
/** 邀请弹窗等待首次加入结果时的挂起点：收到 Hello 成功、收到 Error 或超时后释放 */
let joinWaiter: JoinWaiter | null = null;

function settleJoinWaiter(ok: boolean, error?: string): boolean {
  const waiter = joinWaiter;
  if (!waiter) return false;
  joinWaiter = null;
  if (ok) waiter.resolve();
  else waiter.reject(new Error(error || "加入房间失败"));
  return true;
}
let switching = false;
let switchingTo: string | undefined;
let switchSeq = 0;
let lastSwitchFailedAt = 0;
let lastControlRebroadcastAt = 0;
let hostElectionTimer: ReturnType<typeof setTimeout> | undefined;
let roomPublishTimer: ReturnType<typeof setTimeout> | undefined;
let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
let suppressClosedUntil = 0;
let connectionSeq = 0;
let reconnectAlignUntil = 0;
/** 最近一次发布房间队列的签名，避免各端收到房主状态后重复广播同一份队列形成风暴 */
let lastPublishedRoomSignature = "";
/** 最近一次响应成员 query 广播房主状态的时间（节流） */
let lastHostBroadcastAt = 0;
let republishTimer: ReturnType<typeof setTimeout> | undefined;
/** 是否已收到服务端 List 成员列表（未收到时成员顺序不可靠，不能据此选举房主） */
let listSynced = false;
/** 当前房主声明的毫秒时间戳：并发自封时先声明者优先，房主不再被后来者抢走 */
let hostClaimAt = 0;
/** 服务端 List 请求重试定时器 */
let listRetryTimers: ReturnType<typeof setTimeout>[] = [];
/** 本次连接收到 Hello 的时间，用于成员列表缺失时的房主选举兜底 */
let helloAt = 0;
let awaitingRoomSync = false;
/** 最近一次本地切歌/重置时间线的时间，用于切歌加载期间暂停上报本地进度 */
let trackChangeAt = 0;
/** 切歌瞬间 audio 还停留的旧曲 src，用于判断新曲是否已真正加载 */
let trackChangeSrc = "";
/** 最近一次按房间状态尝试恢复本地播放的时间（避免每次对齐都重启加载） */
let lastResumeAttemptAt = 0;
interface PendingLocalControl {
  position: number;
  paused: boolean;
  at: number;
  attempts: number;
}
let pendingLocalControl: PendingLocalControl | undefined;
let selfElectedUnsynced = false;
interface SavedLocalPlaylist {
  list: PlayData[];
  playId?: string;
  nextId?: string;
  playMode: PlayMode;
  rate: number;
  currentTime: number;
  paused: boolean;
}

function restoreSavedPlaybackSettings(snapshot?: SavedLocalPlaylist) {
  const current = usePlayList.getState();
  const playMode = snapshot?.playMode ?? current.playMode;
  const rate = snapshot?.rate ?? current.rate;
  withSyncplayBypass(() => {
    usePlayList.setState({ playMode, rate });
    audio.playbackRate = rate;
  });
  audio.loop = playMode === PlayMode.Single;
}
let savedLocalPlaylist: SavedLocalPlaylist | undefined;
let pendingRestore: { snapshot: SavedLocalPlaylist; controller: AbortController; ready: Promise<void> } | undefined;

/** 首次握手成功后才接管播放器。重连沿用原快照，不把掉线时的房间队列存成本地队列。 */
function takeOverPlayback() {
  if (!savedLocalPlaylist) {
    const local = usePlayList.getState();
    const pending = pendingRestore;
    // 上次退房的取流仍未完成时，audio 里还是旧房间的曲目，沿用原始进度而非旧房间的读数。
    const interrupted = pending && pending.snapshot.playId === local.playId ? pending.snapshot : undefined;
    pending?.controller.abort();
    // 队列已恢复但源可能还是旧房间的歌。避免新房间恰好点到本地当前曲目时沿用旧源。
    if (interrupted) audio.src = "";
    savedLocalPlaylist = {
      list: structuredClone(local.list),
      playId: local.playId,
      nextId: local.nextId,
      playMode: local.playMode,
      rate: local.rate,
      currentTime:
        interrupted?.currentTime ??
        (Number.isFinite(audio.currentTime) ? audio.currentTime : usePlayProgress.getState().currentTime),
      paused: interrupted?.paused ?? audio.paused,
    };
    installHooks();
  }
  protocol?.setPlaybackRate(useSyncplayStore.getState().roomRate ?? usePlayList.getState().rate);
}

/** 断线/失败时恢复进房前的播放设置与列表；房主保留房间里的当前播放设置 */
function restoreLocalSessionAfterDisconnect(wasHost: boolean) {
  const snapshot = savedLocalPlaylist;
  savedLocalPlaylist = undefined;
  if (!snapshot) return;
  restoreSavedPlaybackSettings(wasHost ? undefined : snapshot);
  if (wasHost) return;
  const controller = new AbortController();
  // 正常退房继续取流。再次加入最多等 2 秒，只有新房间真正接管时才中止未完成的恢复。
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>(resolve => {
    timer = setTimeout(resolve, 2000);
  });
  const restored = withSyncplayBypass(() => restorePlaybackSession(snapshot, controller.signal))
    .catch(error => log.warn("[syncplay] failed to restore local playback", String(error)))
    .finally(() => {
      clearTimeout(timer);
      if (pendingRestore?.controller === controller) pendingRestore = undefined;
    });
  const ready = Promise.race([restored, timeout]);
  pendingRestore = { snapshot, controller, ready };
  return ready;
}

/** 清掉一次房间会话的临时状态，避免断线/失败后残留切换中的异步任务 */
function resetSessionFlags() {
  switchSeq++;
  switching = false;
  switchingTo = undefined;
  pendingLocalPlay = false;
  listSynced = false;
  awaitingRoomSync = false;
  initialRoomSync = false;
  hostClaimAt = 0;
  helloAt = 0;
  pendingHostRecovery = false;
  pendingLocalControl = undefined;
  pendingRoomTrackMetaHydration = undefined;
  selfElectedUnsynced = false;
  fallbackRoomSwitching = false;
}

let initialRoomSync = false;
let pendingHostRecovery = false;
let activeSeq = 0;

interface ConnectionParams {
  host: string;
  port: number;
  username: string;
  room: string;
  password?: string;
  baseRoom?: string;
  roomPasswordHash?: string;
  /** 加入方式：true 允许房间不存在时创建；false 要求房间存在 */
  createRoom: boolean;
  /** 服务端生成的邀请凭证 */
  inviteToken?: string;
}

interface CurrentRoomFile {
  file: string;
  payload: SyncplayFilePayload;
  index: number;
}

function getCurrentRoomFile(): CurrentRoomFile | undefined {
  const { playlist, playlistIndex } = useSyncplayStore.getState();
  if (playlistIndex === null || playlistIndex < 0 || playlistIndex >= playlist.length) return undefined;
  const file = playlist[playlistIndex];
  const payload = decodeSyncplayFile(file);
  if (!payload) return undefined;
  return { file, payload, index: playlistIndex };
}

function playDataMatchesTrack(item: PlayData | undefined, track: SyncplayTrack): boolean {
  if (!item) return false;
  if (!isSame(item, { type: track.type, bvid: track.bvid, sid: track.sid })) return false;
  return track.pageIndex === undefined || (item.pageIndex ?? 1) === track.pageIndex;
}

function findPlayDataByTrack(track: SyncplayTrack): PlayData | undefined {
  const { list } = usePlayList.getState();
  return list.find(item => playDataMatchesTrack(item, track));
}

interface RoomTrackMeta {
  cover?: string;
  ownerName?: string;
  ownerMid?: number;
  duration?: number;
}

/** 一起听队列只带曲目 ID，封面/作者信息按 ID 惰性补全并缓存，避免每次队列变化都重复请求 */
const trackMetaCache = new Map<string, RoomTrackMeta>();
const trackMetaPending = new Set<string>();
const trackMetaFailedAt = new Map<string, number>();
const trackMetaQueue: Array<{ key: string; track: SyncplayTrack }> = [];
const TRACK_META_CONCURRENCY = 2;
const TRACK_META_RETRY_MS = 30000;
const TRACK_META_CACHE_LIMIT = 600;
let trackMetaRunning = 0;

function trackMetaKey(track: SyncplayTrack) {
  return track.type === "mv" ? `mv:${track.bvid}:${track.pageIndex ?? 1}` : `audio:${track.sid}`;
}

async function fetchTrackMeta(track: SyncplayTrack): Promise<RoomTrackMeta | undefined> {
  if (track.type === "mv" && track.bvid) {
    const res = await getWebInterfaceView({ bvid: track.bvid });
    const data = res?.data;
    if (!data) return undefined;
    const page = data.pages?.find(entry => entry.page === (track.pageIndex ?? 1));
    const cover = formatUrlProtocol(data.pic || page?.first_frame || "");
    return {
      cover: cover || undefined,
      ownerName: data.owner?.name,
      ownerMid: data.owner?.mid,
      duration: page?.duration ?? data.duration,
    };
  }
  if (track.type === "audio" && track.sid) {
    const res = await getAudioSongInfo({ sid: track.sid });
    const data = res?.data;
    if (!data) return undefined;
    const cover = formatUrlProtocol(data.cover || "");
    return {
      cover: cover || undefined,
      ownerName: data.author || data.uname,
      ownerMid: data.uid,
      duration: data.duration,
    };
  }
  return undefined;
}

function applyTrackMeta(track: SyncplayTrack, meta: RoomTrackMeta) {
  withSyncplayBypass(() => {
    usePlayList.setState(state => {
      for (const item of state.list) {
        if (!playDataMatchesTrack(item, track)) continue;
        if ((!item.cover || item.cover.includes("/bfs/storyff/")) && meta.cover) item.cover = meta.cover;
        if ((!item.pageCover || item.pageCover.includes("/bfs/storyff/")) && meta.cover && item.type === "mv") {
          item.pageCover = meta.cover;
        }
        if (!item.ownerName && meta.ownerName) item.ownerName = meta.ownerName;
        if (!item.ownerMid && meta.ownerMid) item.ownerMid = meta.ownerMid;
        if (!item.duration && meta.duration) item.duration = meta.duration;
      }
    });
  });
}

function pumpTrackMetaQueue() {
  while (trackMetaRunning < TRACK_META_CONCURRENCY && trackMetaQueue.length) {
    const job = trackMetaQueue.shift()!;
    trackMetaRunning += 1;
    void fetchTrackMeta(job.track)
      .then(meta => {
        if (!meta) {
          trackMetaFailedAt.set(job.key, Date.now());
          return;
        }
        trackMetaCache.set(job.key, meta);
        if (trackMetaCache.size > TRACK_META_CACHE_LIMIT) {
          const oldest = trackMetaCache.keys().next().value;
          if (oldest !== undefined) trackMetaCache.delete(oldest);
        }
        applyTrackMeta(job.track, meta);
      })
      .catch(() => {
        trackMetaFailedAt.set(job.key, Date.now());
      })
      .finally(() => {
        trackMetaRunning -= 1;
        trackMetaPending.delete(job.key);
        setTimeout(pumpTrackMetaQueue, 120);
      });
  }
}

/** 为缺失封面/作者的房间曲目排队补全元数据（只在本地列表里存在该曲目时更新） */
function ensureTrackMeta(track: SyncplayTrack) {
  if (track.type === "mv" && !track.bvid) return;
  if (track.type === "audio" && !track.sid) return;
  const key = trackMetaKey(track);
  const cached = trackMetaCache.get(key);
  if (cached) {
    applyTrackMeta(track, cached);
    return;
  }
  if (trackMetaPending.has(key)) return;
  const failedAt = trackMetaFailedAt.get(key);
  if (failedAt && Date.now() - failedAt < TRACK_META_RETRY_MS) return;
  trackMetaPending.add(key);
  trackMetaQueue.push({ key, track });
  pumpTrackMetaQueue();
}

/** 把房间队列里所有缺失封面的曲目排进补全队列 */
function hydrateRoomTrackMeta(tracks: string[]) {
  const list = usePlayList.getState().list;
  for (const file of tracks) {
    const payload = decodeSyncplayFile(file);
    if (!payload) continue;
    const target = list.find(item => playDataMatchesTrack(item, payload));
    if (target && target.cover && !target.cover.includes("/bfs/storyff/") && target.ownerName) continue;
    ensureTrackMeta(payload);
  }
}

let pendingRoomTrackMetaHydration: string[] | undefined;

/** 进房后先等房主身份确定，只有确认是房客才补全房间曲目信息；房主以本地队列为准 */
function scheduleRoomTrackMetaHydration(tracks: string[]) {
  pendingRoomTrackMetaHydration = tracks;
  flushRoomTrackMetaHydration();
}

function flushRoomTrackMetaHydration() {
  if (!pendingRoomTrackMetaHydration) return;
  const store = useSyncplayStore.getState();
  if (!store.hostName) return;
  if (store.hostName === store.username) return;
  const tracks = pendingRoomTrackMetaHydration;
  pendingRoomTrackMetaHydration = undefined;
  hydrateRoomTrackMeta(tracks);
}

function toPlayItem(track: SyncplayTrack): PlayItem {
  const meta = trackMetaCache.get(trackMetaKey(track));
  return {
    type: track.type,
    bvid: track.bvid,
    sid: track.sid,
    title: track.title,
    pageIndex: track.pageIndex,
    cid: track.cid,
    duration: track.duration || meta?.duration,
    cover: track.cover ?? meta?.cover,
    ownerName: track.ownerName ?? meta?.ownerName,
    ownerMid: meta?.ownerMid,
  };
}

function roomControlState(): RoomControlState {
  const store = useSyncplayStore.getState();
  const playList = usePlayList.getState();
  return {
    host: store.hostName,
    admins: store.admins,
    policy: store.songRequestPolicy,
    playMode: store.roomPlayMode ?? playList.playMode,
    rate: store.roomRate ?? playList.rate,
    claimAt: hostClaimAt || undefined,
  };
}

function selfName() {
  return useSyncplayStore.getState().username;
}

function canControl() {
  if (useSyncplayStore.getState().serverEnforced) return isRoomHost(roomControlState(), selfName());
  return canControlPlayback(roomControlState(), selfName());
}

function canHostControlAction() {
  return canHostControl(roomControlState(), selfName());
}

function canRequest() {
  return canRequestSongs(roomControlState(), selfName());
}

function requestTracksToRoomList(candidates: PlayItem[]): void {
  const currentList = usePlayList.getState().list;
  const toAdd = candidates.filter(
    candidate =>
      !currentList.some(
        existing =>
          isSame(existing, { type: candidate.type, bvid: candidate.bvid, sid: candidate.sid }) &&
          (candidate.pageIndex === undefined || (existing.pageIndex ?? 1) === candidate.pageIndex),
      ),
  );
  if (!toAdd.length) {
    addToast({ title: "该歌曲已在房间列表中，切歌需由房主操作", color: "default" });
    return;
  }
  void (async () => {
    await withSyncplayBypass(() => usePlayList.getState().addList(toAdd));
    syncRoomFromLocal();
  })();
  addToast({ title: `已点歌加入房间列表（${toAdd.length} 首）`, color: "success" });
}

function isAdminDeletingCurrentTrack(nextLocalItems: PlayData[]): boolean {
  const store = useSyncplayStore.getState();
  if (!store.serverEnforced || store.hostName === store.username) return false;
  const currentRoomFile = store.playlistIndex !== null ? store.playlist[store.playlistIndex] : undefined;
  if (!currentRoomFile) return false;
  const nextFiles = nextLocalItems
    .map(item => encodeSyncplayFile(trackFromPlayData(item)))
    .filter((f): f is string => Boolean(f));
  return !nextFiles.some(file => isSameSyncplayName(file, currentRoomFile));
}

/** Syncplay 服务器 playlistIsValid 上限：总字符 10000、条目 250，这里留出余量 */
const SERVER_PLAYLIST_MAX_CHARS = 9960;
const SERVER_PLAYLIST_MAX_ITEMS = 240;
let playlistOverflowNoticeAt = 0;

function notifyPlaylistOverflow(kept: number) {
  log.warn("[syncplay] playlist overflow, truncated", { kept });
  if (Date.now() - playlistOverflowNoticeAt < 10000) return;
  playlistOverflowNoticeAt = Date.now();
  addToast({ title: `房间队列超过服务器上限，仅同步前 ${kept} 首`, color: "warning" });
}

/** 把曲目列表与控制条目（成员资料、房主/权限状态）拼成完整的共享播放列表；控制条目始终排在末尾 */
function composeRoomPlaylist(tracks: string[], stateOverride?: RoomControlState) {
  const store = useSyncplayStore.getState();
  const state: RoomControlState = stateOverride ?? roomControlState();
  const entries: string[] = [];
  if (!store.serverEnforced) {
    const memberNames = new Set(store.members.map(member => member.name));
    memberNames.add(store.username);
    for (const [name, face] of Object.entries(store.avatars)) {
      if (face && memberNames.has(name)) entries.push(encodeRoomProfile({ name, face }));
    }
    if (state.host) {
      entries.push(
        encodeRoomControl({
          type: "state",
          host: state.host,
          admins: state.admins,
          policy: state.policy,
          playMode: state.playMode,
          rate: state.rate,
          claimAt: state.claimAt,
        }),
      );
    }
  }
  // 服务器会拒绝超限的整份播放列表，这里按顺序装入能放下的曲目（控制条目优先保留）
  let budget = SERVER_PLAYLIST_MAX_CHARS - entries.reduce((sum, entry) => sum + entry.length, 0);
  const maxItems = SERVER_PLAYLIST_MAX_ITEMS - entries.length;
  const kept: string[] = [];
  for (const track of tracks) {
    if (kept.length >= maxItems || track.length > budget) break;
    budget -= track.length;
    kept.push(track);
  }
  if (kept.length < tracks.length) notifyPlaylistOverflow(kept.length);
  const result = [...kept, ...entries];
  log.info("[syncplay] compose playlist", {
    tracks: tracks.length,
    kept: kept.length,
    entries: entries.length,
    chars: result.reduce((sum, entry) => sum + entry.length, 0),
    host: state.host,
    policy: state.policy,
  });
  return result;
}

function roomPublishSignature(tracks: string[], state: RoomControlState) {
  const store = useSyncplayStore.getState();
  const ownFace = store.avatars[store.username] ?? "";
  return [
    state.host ?? "",
    state.admins.join(","),
    state.policy,
    state.playMode ?? "",
    state.rate ?? "",
    ownFace,
    tracks.length,
    ...tracks,
  ].join("\u0001");
}

function sendRoomTracks(tracks: string[], stateOverride?: RoomControlState, force = false) {
  if (!protocol?.isLogged) return;
  const state = stateOverride ?? roomControlState();
  const signature = roomPublishSignature(tracks, state);
  if (!force && signature === lastPublishedRoomSignature) return;
  lastPublishedRoomSignature = signature;
  protocol.sendPlaylist(composeRoomPlaylist(tracks, stateOverride));
}

function broadcastRoomStateChat(state: RoomControlState = roomControlState()) {
  if (useSyncplayStore.getState().serverEnforced) return;
  if (!protocol?.isLogged || !state.host) return;
  const text = encodeRoomControl({
    type: "state",
    host: state.host,
    admins: state.admins,
    policy: state.policy,
    playMode: state.playMode,
    rate: state.rate,
    claimAt: state.claimAt,
  });
  if (text.length <= 150) protocol.sendChat(text);
}

function registerOwnProfile() {
  const user = useUser.getState().user;
  const bbp = useBBPTokenStore.getState().account;
  const rawFace = user?.isLogin ? user.face : bbp?.face || undefined;
  const face = rawFace ? rawFace.replace(/^http:\/\//, "https://") : undefined;
  if (face) {
    useSyncplayStore.getState().setAvatar(selfName(), face);
    if (useSyncplayStore.getState().serverEnforced) {
      protocol?.sendRoomCommand({ action: "profile", face });
    }
  }
}

function publishRoomControl() {
  if (useSyncplayStore.getState().serverEnforced) return;
  if (!protocol?.isLogged) return;
  const store = useSyncplayStore.getState();
  // 没有房主状态或还没拿到房间队列时先不发：避免用空的本地队列覆盖服务器上已有的房间队列
  if (!store.hostName || !store.playlist.length) return;
  sendRoomTracks(store.playlist);
}

function sendRoomControl(message: RoomControlMessage) {
  if (!protocol?.isLogged) return;
  protocol.sendChat(encodeRoomControl(message));
}

/** 当前房主广播完整房间权限状态 */
function broadcastHostState(force = false) {
  const store = useSyncplayStore.getState();
  if (store.serverEnforced) return;
  if (!store.hostName || store.hostName !== store.username) return;
  lastHostBroadcastAt = Date.now();
  log.info("[syncplay] broadcastHostState", { host: store.hostName, tracks: store.playlist.length, force });
  sendRoomTracks(store.playlist, undefined, force);
  broadcastRoomStateChat();
  // 公共服务器偶发丢消息，稍后再补发一次轻量 Chat 状态
  setTimeout(() => {
    if (protocol?.isLogged && selfIsHostAuthority()) broadcastRoomStateChat();
  }, 900);
}

function sameTrackKeys(list: PlayData[], tracks: string[]) {
  if (list.length !== tracks.length) return false;
  return list.every((item, index) => {
    const file = encodeSyncplayFile(trackFromPlayData(item));
    return Boolean(file) && isSameSyncplayName(file, tracks[index]);
  });
}

function publishSavedLocalList(snapshot: SavedLocalPlaylist | undefined): boolean {
  if (!protocol?.isLogged || !snapshot || !snapshot.list.length) return false;
  const files = snapshot.list
    .map(item => encodeSyncplayFile(trackFromPlayData(item)))
    .filter((file): file is string => Boolean(file));
  if (!files.length) return false;
  const playId =
    snapshot.playId && snapshot.list.some(item => item.id === snapshot.playId) ? snapshot.playId : undefined;
  const nextId =
    snapshot.nextId && snapshot.list.some(item => item.id === snapshot.nextId) ? snapshot.nextId : undefined;
  withSyncplayBypass(() => {
    usePlayList.setState(state => {
      state.list = structuredClone(snapshot.list);
      state.playId = playId;
      state.nextId = nextId;
    });
  });
  const store = useSyncplayStore.getState();
  store.setPlaylist(files, store.username);
  log.info("[syncplay] publishSavedLocalList", {
    files: files.length,
    playId: Boolean(playId),
    audio: Boolean(audio.src),
    paused: audio.paused,
  });
  sendRoomTracks(files);
  mirrorRoomPlaylist(files);
  const playing = usePlayList.getState().getPlayItem();
  const currentFile = playing ? encodeSyncplayFile(trackFromPlayData(playing)) : undefined;
  const index = currentFile
    ? Math.max(
        0,
        files.findIndex(entry => isSameSyncplayName(entry, currentFile)),
      )
    : 0;
  protocol.sendPlaylistIndex(index);
  store.setPlaylistIndex(index);
  // 把房主本地当前播放位置作为房间时间线，避免被旧位置/0 秒拉回
  const hasAudio = Boolean(audio.src) && Number.isFinite(audio.currentTime);
  const position = hasAudio ? audio.currentTime : 0;
  const paused = hasAudio ? audio.paused : true;
  protocol.setLocalTimeline(position, paused, true);
  pendingLocalControl = { position, paused, at: Date.now(), attempts: 0 };
  protocol.reportLocalState({ position, paused, doSeek: true, stateChange: true });
  return true;
}

function clearListRetryTimers() {
  for (const timer of listRetryTimers) clearTimeout(timer);
  listRetryTimers = [];
}

function scheduleListRequests() {
  clearListRetryTimers();
  for (const delay of [0, 200, 600, 1200, 2400]) {
    listRetryTimers.push(
      setTimeout(() => {
        if (!protocol?.isLogged || listSynced) return;
        protocol.requestList();
      }, delay),
    );
  }
}

/** 房主是否仍在当前房间（成员列表未同步时不做否定判断，避免误清房主） */
function hostIsKnown(name: string) {
  const store = useSyncplayStore.getState();
  if (!name) return false;
  if (name === store.username) return true;
  if (!listSynced || store.members.length === 0) return true;
  return store.members.some(member => member.name === name);
}

function selfIsHostAuthority() {
  const store = useSyncplayStore.getState();
  return Boolean(store.hostName) && store.hostName === store.username;
}

function shouldAdoptHostClaim(claimedHost: string, claimedAt: number, existingHost: string, sender: string) {
  const store = useSyncplayStore.getState();
  const self = store.username;
  const members = store.members.map(member => member.name);
  // 房间队列里残留的旧房主（没有声明时间且成员列表未同步）遇到在场客户端自报房主时让位
  if (
    !listSynced &&
    hostClaimAt === 0 &&
    existingHost !== self &&
    sender === claimedHost &&
    claimedHost !== existingHost
  ) {
    return true;
  }
  const existingKnown = hostIsKnown(existingHost);
  if (!existingKnown) return true;
  const claimedAcceptable =
    claimedHost === self || !listSynced || members.length === 0 || members.includes(claimedHost);
  if (!claimedAcceptable) return false;
  if (listSynced && members.includes(existingHost) && members.includes(claimedHost)) {
    return preferHostClaim(claimedHost, existingHost, members, true);
  }
  if (claimedAt > 0 && hostClaimAt > 0 && claimedAt !== hostClaimAt) {
    return claimedAt < hostClaimAt;
  }
  return preferHostClaim(claimedHost, existingHost, members, listSynced);
}

function electSelfAsHost(reason: string) {
  const store = useSyncplayStore.getState();
  selfElectedUnsynced = !listSynced;
  hostClaimAt = Date.now();
  store.setHostName(store.username);
  log.info("[syncplay] elected host", { reason, host: store.username, members: store.members.map(m => m.name) });
  const restore = pendingHostRecovery;
  pendingHostRecovery = false;
  if (restore && publishSavedLocalList(savedLocalPlaylist)) return;
  if (!useSyncplayStore.getState().playlist.length && publishSavedLocalList(savedLocalPlaylist)) return;
  broadcastHostState();
}

function evaluateHostElection() {
  if (!protocol?.isLogged) return;
  const store = useSyncplayStore.getState();
  if (store.hostName) {
    if (hostIsKnown(store.hostName)) return;
    log.info("[syncplay] host invalid, re-electing", {
      host: store.hostName,
      members: store.members.map(m => m.name),
      listSynced,
    });
    store.setHostName(undefined);
    hostClaimAt = 0;
    pendingHostRecovery = true;
  }
  if (listSynced && store.members.length > 0) {
    // List 的成员顺序来自服务端 watcher 插入顺序，取第一个作为“最早进入者”
    const candidate = store.members[0]?.name || store.username;
    if (candidate === store.username) {
      electSelfAsHost("earliest member");
    } else {
      selfElectedUnsynced = false;
      hostClaimAt = 0;
      useSyncplayStore.getState().setHostName(candidate);
      if (!useSyncplayStore.getState().playlist.length) mirrorRoomPlaylist([]);
      log.info("[syncplay] host decided by member order", {
        host: candidate,
        members: store.members.map(m => m.name),
      });
    }
    return;
  }
  // 成员列表还没同步：等 List 重试；超时仍无结果再回退为自选房主，多端同时自选时按昵称字典序收敛
  if (Date.now() - helloAt >= LIST_FALLBACK_DELAY) {
    electSelfAsHost("membership unknown fallback");
    return;
  }
  scheduleHostElection(150);
}

function scheduleHostElection(delay = 150) {
  if (hostElectionTimer) return;
  hostElectionTimer = setTimeout(() => {
    hostElectionTimer = undefined;
    evaluateHostElection();
    flushRoomTrackMetaHydration();
  }, delay);
}

function ensureHostElection() {
  if (useSyncplayStore.getState().serverEnforced) return;
  scheduleHostElection();
}

function applyRoomRate(rate: number) {
  protocol?.setPlaybackRate(rate);
  useSyncplayStore.getState().setRoomPlaySettings({ rate });
  if (usePlayList.getState().rate !== rate || audio.playbackRate !== rate) {
    withSyncplayBypass(() => usePlayList.getState().setRate(rate));
  }
}

function applyServerRoomState(data: SyncplayBiuRoomState) {
  const store = useSyncplayStore.getState();
  if (!store.serverEnforced) store.setServerEnforced(true);
  if (typeof data.hasPassword === "boolean") store.setRoomHasPassword(data.hasPassword);
  if (Array.isArray(data.bans)) store.setRoomBans(data.bans);
  store.setHostName(data.host || undefined);
  store.setAdmins(Array.isArray(data.admins) ? data.admins : []);
  store.setSongRequestPolicy(
    data.policy === "all" || data.policy === "host" || data.policy === "admin" ? data.policy : "admin",
  );

  const playMode = data.playMode;
  if (playMode === 1 || playMode === 2 || playMode === 3 || playMode === 4) {
    store.setRoomPlaySettings({ playMode });
    if (usePlayList.getState().playMode !== playMode) {
      withSyncplayBypass(() => {
        usePlayList.setState({ playMode: playMode as PlayMode });
      });
    }
    audio.loop = false;
  }
  const rate = data.rate;
  if (typeof rate === "number" && rate >= 0.5 && rate <= 2) {
    applyRoomRate(rate);
  } else if (rate === null && data.host === store.username && protocol?.isLogged) {
    // 新房间还没有倍速，使用房主进房时的设置建立共同时间线。
    const initialRate = usePlayList.getState().rate;
    applyRoomRate(initialRate);
    protocol.sendRoomCommand({ action: "settings", rate: initialRate });
  }
  if (data.avatars) {
    for (const [name, face] of Object.entries(data.avatars)) {
      if (face) store.setAvatar(name, face);
    }
  }
  store.setRoomShareLink(typeof data.shareLink === "string" && data.shareLink ? data.shareLink : undefined);
  store.setRoomShareDeepLink(
    typeof data.shareDeepLink === "string" && data.shareDeepLink ? data.shareDeepLink : undefined,
  );
}

function handleRoomControl(sender: string, message: RoomControlMessage) {
  if (useSyncplayStore.getState().serverEnforced) return;
  const store = useSyncplayStore.getState();
  switch (message.type) {
    case "state": {
      const existingHost = store.hostName;
      const claimedHost = message.host;
      if (!claimedHost) return;
      const self = store.username;
      const claimedAt = message.claimAt ?? 0;

      const applyPlaySettings = () => {
        const playMode = message.playMode;
        const rate = message.rate;
        if (playMode) {
          store.setRoomPlaySettings({ playMode });
          if (usePlayList.getState().playMode !== playMode) {
            withSyncplayBypass(() => {
              usePlayList.setState({ playMode: playMode as PlayMode });
            });
          }
          // 房间内统一由时间线驱动循环，不开原生 loop（避免房主原生循环而成员无 loop 的时间线拉扯）
          audio.loop = false;
        }
        if (rate) applyRoomRate(rate);
      };

      // 已有房主时只接受房主本人的状态；成员/管理员回传的队列条目不能改房主与权限设置
      if (existingHost && sender !== existingHost) {
        if (claimedHost === existingHost) {
          // 管理员调整播放模式/倍速会随队列条目同步：只接受这两项，不覆盖房主/管理员/点歌策略
          const adminUpdate = isRoomAdmin(
            { host: existingHost, admins: store.admins, policy: store.songRequestPolicy },
            sender,
          );
          if (!adminUpdate) {
            log.info("[syncplay] ignore member control state", { sender, host: claimedHost, existingHost });
            return;
          }
          applyPlaySettings();
          return;
        }
        // 有人主张不同的房主：按成员顺序/声明时间确定性收敛，房主不会无谓让位
        if (!shouldAdoptHostClaim(claimedHost, claimedAt, existingHost, sender)) {
          log.info("[syncplay] ignore control state from non-host", {
            sender,
            host: claimedHost,
            existingHost,
            claimedAt,
            hostClaimAt,
          });
          return;
        }
      }

      log.info("[syncplay] control state", {
        sender,
        host: message.host,
        admins: message.admins,
        policy: message.policy,
        playMode: message.playMode,
        rate: message.rate,
        claimAt: message.claimAt,
      });
      const hostPresent =
        claimedHost === self ||
        sender === claimedHost ||
        !listSynced ||
        store.members.length === 0 ||
        store.members.some(member => member.name === claimedHost);
      if (hostPresent) {
        if (claimedHost !== existingHost) {
          hostClaimAt = claimedAt;
        } else if (claimedAt && hostClaimAt === 0) {
          hostClaimAt = claimedAt;
        }
        if (claimedHost !== store.username && existingHost === store.username) selfElectedUnsynced = false;
        store.setHostName(claimedHost);
        pendingHostRecovery = false;
        // 刚得知房主时补发一次本端资料（头像/昵称）到房间队列保留条目
        if (claimedHost !== existingHost && claimedHost !== store.username) publishRoomControl();
        // 成员点歌会在队列里捎带房主状态副本参与时间收敛：房主身份/claimAt 照常收敛，
        // 但权限与播放设置只采纳房主本人的消息（新房主本人 sender===claimedHost，或移交时的现房主本人 sender===existingHost），
        // 避免滞后的队列副本覆盖房主刚改的管理员/点歌策略
        if (sender === claimedHost || sender === existingHost) {
          store.setAdmins(message.admins);
          store.setSongRequestPolicy(message.policy);
          applyPlaySettings();
        }
      } else {
        // 状态里的房主已经不在房间（旧房间残留）：不采用旧房主与其权限，交给重新选举
        pendingHostRecovery = true;
        store.setHostName(undefined);
        hostClaimAt = 0;
        ensureHostElection();
      }
      return;
    }
    case "query":
      // 新成员进房后查询房间状态：本端是房主时立即广播完整队列与权限状态（节流防风暴）
      if (isRoomHost(roomControlState(), selfName()) && Date.now() - lastHostBroadcastAt > 1200) {
        broadcastHostState(true);
      }
      return;
    case "transfer":
      if (sender !== store.hostName || !message.target) return;
      hostClaimAt = Date.now();
      store.setHostName(message.target);
      store.setAdmins(store.admins.filter(admin => admin !== message.target));
      if (message.target === store.username) broadcastHostState();
      return;
    case "grant":
      if (sender !== store.hostName || !message.target) return;
      store.setAdmins([...store.admins, message.target]);
      return;
    case "revoke":
      if (sender !== store.hostName || !message.target) return;
      store.setAdmins(store.admins.filter(admin => admin !== message.target));
      return;
    case "policy":
      if (sender !== store.hostName) return;
      store.setSongRequestPolicy(message.policy);
      return;
  }
}

/** 房主端解析分 P 时可能把 [A, B] 补成 [A1, A2, B]。原条目仍须按原顺序全部保留。 */
function onlyExpandedParts(before: PlayData[], after: PlayData[]) {
  if (after.length <= before.length) return false;
  let cursor = 0;
  for (const [index, track] of after.entries()) {
    if (before[cursor]?.id === track.id) {
      cursor++;
      continue;
    }
    const previous = after[index - 1];
    if (!previous?.bvid || previous.bvid !== track.bvid || track.pageIndex !== (previous.pageIndex ?? 1) + 1) {
      return false;
    }
  }
  return cursor === before.length;
}

function mirrorRoomPlaylist(tracks: string[]) {
  const current = usePlayList.getState().list;
  const next: PlayData[] = [];
  const used = new Set<string>();
  for (const file of tracks) {
    const payload = decodeSyncplayFile(file);
    if (!payload) continue;
    const existing = current.find(item => !used.has(item.id) && playDataMatchesTrack(item, payload));
    if (existing) {
      used.add(existing.id);
      next.push(existing);
      continue;
    }
    next.push({
      id: `sp${Date.now()}${Math.random().toString(36).slice(2, 8)}`,
      type: payload.type,
      bvid: payload.bvid,
      sid: payload.sid,
      title: payload.title,
      pageIndex: payload.pageIndex,
      cid: payload.cid,
      duration: payload.duration,
      cover: payload.cover,
      ownerName: payload.ownerName,
    });
  }
  const same = current.length === next.length && current.every((item, index) => item.id === next[index].id);
  if (same) {
    scheduleRoomTrackMetaHydration(tracks);
    return false;
  }
  withSyncplayBypass(() => {
    usePlayList.setState(state => {
      state.list = next;
      if (state.playId && !next.some(item => item.id === state.playId)) state.playId = undefined;
      if (state.nextId && !next.some(item => item.id === state.nextId)) state.nextId = undefined;
    });
  });
  scheduleRoomTrackMetaHydration(tracks);
  return !onlyExpandedParts(current, next);
}

function playLocalRoomFile(index: number) {
  const file = useSyncplayStore.getState().playlist[index];
  const payload = decodeSyncplayFile(file);
  if (!payload) return;
  withSyncplayBypass(() => {
    void usePlayList.getState().play(toPlayItem(payload));
  });
}

function encodeLocalListToRoomFiles(): string[] {
  return usePlayList
    .getState()
    .list.map(item => encodeSyncplayFile(trackFromPlayData(item)))
    .filter((file): file is string => Boolean(file));
}

/** 房主/管理员在软件里完成操作后，把本地列表与当前曲目同步到房间 */
function syncRoomFromLocal(ensurePlaying = false) {
  if (!protocol?.isLogged) return;
  const wasPendingLocalPlay = pendingLocalPlay;
  pendingLocalPlay = false;
  const store = useSyncplayStore.getState();
  const prevPlaylist = store.playlist;
  const prevIndex = store.playlistIndex;
  const prevCurrent = prevIndex !== null ? prevPlaylist[prevIndex] : undefined;
  const files = encodeLocalListToRoomFiles();
  if (!files.length) {
    log.info("[syncplay] syncRoomFromLocal (empty queue)");
    sendRoomTracks([]);
    store.setPlaylist([], store.username);
    mirrorRoomPlaylist([]);
    protocol.sendPlaylistIndex(0);
    store.setPlaylistIndex(null);
    return;
  }
  const playing = usePlayList.getState().getPlayItem();
  const currentFile = playing ? encodeSyncplayFile(trackFromPlayData(playing)) : undefined;
  if (!currentFile) {
    // 当前播放项不可共享（本地音乐等）：只同步列表，不改房间当前曲目，避免误切到第一首
    log.info("[syncplay] syncRoomFromLocal (list only, unshareable current)", {
      files: files.length,
      playing: playing?.title,
    });
    sendRoomTracks(files);
    store.setPlaylist(files, store.username);
    mirrorRoomPlaylist(files);
    return;
  }
  const index = Math.max(
    0,
    files.findIndex(entry => isSameSyncplayName(entry, currentFile)),
  );
  const trackChanged = !prevCurrent || !isSameSyncplayName(prevCurrent, currentFile);
  log.info("[syncplay] syncRoomFromLocal", {
    files: files.length,
    index,
    prevIndex,
    trackChanged,
    playing: playing?.title,
  });
  sendRoomTracks(files);
  store.setPlaylist(files, store.username);
  mirrorRoomPlaylist(files);
  if (trackChanged) {
    protocol.sendPlaylistIndex(index);
    useSyncplayStore.getState().setPlaylistIndex(index);
    resetRoomTimelineForNewTrack();
  } else if (prevIndex !== index) {
    protocol.sendPlaylistIndex(index);
    useSyncplayStore.getState().setPlaylistIndex(index);
  }
  // 本地正在播放，或控制者主动点播/切歌（音频可能还在异步加载）而房间仍停在暂停时，把播放状态同步给房间；
  // 切歌分支已经 resetRoomTimelineForNewTrack 上报过，这里只处理同一首恢复/点播的情况。
  // 保留切歌后 3 秒的旧进度保护；只有 prepareLocalTimelineForPlayback 明确标记的同曲恢复才放行。
  const trackChangeJustHappened = Date.now() - trackChangeAt < 3000;
  const explicitSameTrackResume = wasPendingLocalPlay;
  const roomWasPaused = wasPendingLocalPlay || protocol.getRoomPaused();
  if (
    !trackChanged &&
    (!trackChangeJustHappened || explicitSameTrackResume) &&
    (ensurePlaying || !audio.paused) &&
    roomWasPaused
  ) {
    log.info("[syncplay] syncRoomFromLocal: ensure playing state", {
      position: audio.currentTime,
      paused: audio.paused,
      ensurePlaying,
      wasPendingLocalPlay,
    });
    reportLocalControl(audio.currentTime, false);
  }
}

function reportLocalControl(position?: number, paused?: boolean) {
  if (!protocol?.isLogged) return;
  const item = usePlayList.getState().getPlayItem();
  if (!item) return;
  const actualPosition = position ?? audio.currentTime;
  const reportPosition = Number.isFinite(actualPosition) ? Math.max(0, actualPosition) : 0;
  const reportPaused = paused ?? audio.paused;
  log.info("[syncplay] report local control", { position: reportPosition, paused: reportPaused, title: item.title });
  // 先乐观更新本地房间时间线，避免回声到达前被对齐定时器按旧状态暂停/拉回
  protocol.setLocalTimeline(reportPosition, reportPaused, true);
  pendingLocalControl = { position: reportPosition, paused: reportPaused, at: Date.now(), attempts: 0 };
  protocol.reportLocalState({
    position: reportPosition,
    paused: reportPaused,
    doSeek: true,
    stateChange: true,
  });
}

function confirmPendingLocalControl(room: { position: number; paused: boolean; receivedAt: number }) {
  if (!pendingLocalControl) return;
  if (room.paused !== pendingLocalControl.paused) return;
  const roomPosition = protocol?.getRoomPosition() ?? room.position;
  if (Math.abs(roomPosition - pendingLocalControl.position) > 3) return;
  log.info("[syncplay] local control confirmed", {
    position: pendingLocalControl.position,
    paused: pendingLocalControl.paused,
  });
  pendingLocalControl = undefined;
}

function retryPendingLocalControl() {
  if (!pendingLocalControl || !protocol?.isLogged) return;
  if (Date.now() - pendingLocalControl.at < 700) return;
  if (pendingLocalControl.attempts >= 2) {
    pendingLocalControl = undefined;
    return;
  }
  pendingLocalControl.attempts += 1;
  pendingLocalControl.at = Date.now();
  log.warn("[syncplay] retry local control", {
    position: pendingLocalControl.position,
    paused: pendingLocalControl.paused,
    attempt: pendingLocalControl.attempts,
  });
  protocol.setLocalTimeline(pendingLocalControl.position, pendingLocalControl.paused, true);
  protocol.reportLocalState({
    position: pendingLocalControl.position,
    paused: pendingLocalControl.paused,
    doSeek: true,
    stateChange: true,
  });
}

/** 切到新曲目时把房间时间线重置到 0 并开始播放 */
function resetRoomTimelineForNewTrack() {
  if (!protocol?.isLogged) return;
  trackChangeAt = Date.now();
  trackChangeSrc = audio.src;
  // 新曲时间线已在这里上报，后续 syncRoomFromLocal 不应再拿旧音频位置补报
  pendingLocalPlay = false;
  log.info("[syncplay] reset room timeline → 0 playing");
  protocol.setLocalTimeline(0, false, true);
  pendingLocalControl = { position: 0, paused: false, at: Date.now(), attempts: 0 };
  protocol.reportLocalState({ position: 0, paused: false, doSeek: true, stateChange: true });
}

/** 房主/管理员主动点播/切歌前，若房间还停在暂停，先把本端时间线预置为播放，
 *  避免 loadAndPlay 读到房间暂停而停在 prepared 不播放（第一首/同曲恢复点播场景） */
function prepareLocalTimelineForPlayback(position: number) {
  if (!protocol?.isLogged || !protocol.room || !canControl()) return;
  if (!protocol.getRoomPaused()) return;
  const safePosition = Math.max(0, Number.isFinite(position) ? position : 0);
  protocol.setLocalTimeline(safePosition, false);
  pendingLocalPlay = true;
  log.info("[syncplay] preset local timeline playing before action", { position: safePosition });
}

function resetPlaybackRate() {
  const rate = usePlayList.getState().rate || 1;
  if (audio.playbackRate !== rate) audio.playbackRate = rate;
}

let lastAbnormalLogAt = 0;
let lastStateLogAt = 0;
let lastStateLogPaused: boolean | undefined;
let lastReportLogAt = 0;
let pendingLocalPlay = false;
const LIST_FALLBACK_DELAY = 1200;

function applyRoomState(options?: { allowHost?: boolean }) {
  if (!protocol?.isLogged) return;
  // 还没收到服务端 State 时不做对齐（getRoomPaused 默认 true 会误暂停并把进度归零）
  if (!protocol.room) return;
  // 房主本地播放为准，不跟随服务端/房客上报的进度校准；仅显式控制（如管理员暂停/seek）可让房主跟随
  if (!options?.allowHost && selfIsHostAuthority()) return;
  // 远程切歌加载中由 waitForPrepared 负责对齐，避免用旧音频干扰新曲加载；
  // 本地切歌后音频加载完成前也先不对齐，避免把旧音频位置套到新曲上
  if (switching || Date.now() - trackChangeAt < 400) return;
  if (!options?.allowHost && Date.now() < reconnectAlignUntil) return;
  const current = getCurrentRoomFile();
  if (!current) return;

  const targetKey = `${current.file}`;
  const playing = usePlayList.getState().getPlayItem();
  // 曲目匹配但音频还没加载（刚进房/同曲恢复等）时也走切换加载流程，确保第一首能起播
  if (!playDataMatchesTrack(playing, current.payload) || !audio.src) {
    if (switching && switchingTo === targetKey) return;
    log.info("[syncplay] applyRoomState → switchToRemoteTrack", {
      index: current.index,
      title: current.payload.title,
      reason: !audio.src ? "audio-not-loaded" : "track-mismatch",
      playing: playing?.title,
    });
    void switchToRemoteTrack(current.payload, targetKey);
    return;
  }

  const roomPosition = protocol.getRoomPosition();
  const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
  // 房间位置超出当前曲目时长（旧曲位置残留等异常状态）时忽略，避免把本地拉到结尾停住
  if (duration > 0 && roomPosition > duration + 1) {
    if (Date.now() - lastAbnormalLogAt > 5000) {
      lastAbnormalLogAt = Date.now();
      log.warn("[syncplay] ignore abnormal room state", { roomPosition, duration, title: current.payload.title });
    }
    return;
  }
  const seekTarget =
    duration > 0 ? Math.min(Math.max(0, roomPosition), Math.max(0, duration - 0.25)) : Math.max(0, roomPosition);
  const roomPaused = protocol.getRoomPaused();
  const drift = audio.currentTime - roomPosition;

  if (roomPaused) {
    if (!audio.paused) {
      log.info("[syncplay] room paused → pause local", { position: audio.currentTime });
      audio.pause();
      usePlayList.setState({ isPlaying: false });
    }
    if (Math.abs(drift) > 0.25) audio.currentTime = seekTarget;
    resetPlaybackRate();
    return;
  }

  audio.loop = false;
  if (audio.paused) {
    if (audio.ended) {
      // 本地已播完：房间还没到曲末（提前结束）就回到房间位置续播；否则等房主切歌广播
      if (duration > 0 && roomPosition < duration - 5) {
        log.warn("[syncplay] local ended early, resume from room position", { roomPosition, duration });
        audio.currentTime = seekTarget;
        void audio.play().catch(() => {});
      }
      return;
    }
    if (Math.abs(drift) > SEEK_THRESHOLD) {
      log.info("[syncplay] resume local at room position", { from: audio.currentTime, to: seekTarget, drift });
      audio.currentTime = seekTarget;
    }
    // 走原生恢复播放流程：缓存链接失效时会自动重新取流/重试，比裸 audio.play() 可靠
    if (Date.now() - lastResumeAttemptAt > 2500) {
      lastResumeAttemptAt = Date.now();
      void withSyncplayBypass(() => usePlayList.getState().togglePlay());
    }
  } else {
    // 不做变速追赶，偏差超过阈值时直接跳齐，保证几个人同一时间听同一首歌
    if (Math.abs(drift) > SEEK_THRESHOLD) {
      log.info("[syncplay] seek align", { from: audio.currentTime, to: seekTarget, drift });
      audio.currentTime = seekTarget;
    }
    resetPlaybackRate();
  }
}

async function switchToRemoteTrack(track: SyncplayTrack, targetKey: string) {
  if (Date.now() - lastSwitchFailedAt < 3000) return;
  const seq = ++switchSeq;
  switching = true;
  switchingTo = targetKey;
  trackChangeAt = Date.now();
  log.info("[syncplay] switchToRemoteTrack", {
    title: track.title,
    bvid: track.bvid,
    sid: track.sid,
    page: track.pageIndex,
  });
  try {
    const existing = findPlayDataByTrack(track);
    if (existing) {
      // playListItem 在曲目已存在时会设置 playId 并记录随机历史；同一首但音频未加载/暂停时会 resume 起播
      await withSyncplayBypass(() => usePlayList.getState().playListItem(existing.id, "room-sync"));
    } else {
      await withSyncplayBypass(async () => {
        await usePlayList.getState().play(toPlayItem(track), "room-sync");
      });
    }
    if (seq === switchSeq) await waitForPrepared(track, seq);
  } catch (error) {
    lastSwitchFailedAt = Date.now();
    log.warn("[syncplay] switch track failed", String(error));
  } finally {
    if (seq === switchSeq) {
      switching = false;
      switchingTo = undefined;
    }
  }
}

async function waitForPrepared(track: SyncplayTrack, seq: number) {
  for (let i = 0; i < PREPARE_POLL_LIMIT; i++) {
    if (seq !== switchSeq || !protocol?.isLogged) return;
    const current = usePlayList.getState().getPlayItem();
    const ready =
      playDataMatchesTrack(current, track) && audio.src && !Number.isNaN(audio.duration) && audio.duration > 0;
    if (ready) {
      const roomPosition = protocol.getRoomPosition();
      const maxSafe = Math.max(0, audio.duration - 0.25);
      // 切歌瞬间可能还拿着旧曲目的位置，超出时长时从头开始，避免直接跳到结尾
      const safePosition = roomPosition > audio.duration ? 0 : Math.min(roomPosition, maxSafe);
      if (Math.abs(audio.currentTime - safePosition) > 0.25) audio.currentTime = safePosition;
      const shouldPlay = !protocol.getRoomPaused() && audio.paused;
      if (shouldPlay) {
        await audio.play().catch(() => {});
      }
      log.info("[syncplay] waitForPrepared ready", {
        title: track.title,
        position: Number(audio.currentTime.toFixed(2)),
        paused: audio.paused,
        duration: audio.duration,
        roomPosition: Number(roomPosition.toFixed(2)),
      });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, PREPARE_POLL_INTERVAL));
  }
  log.warn("[syncplay] waitForPrepared timeout", {
    title: track.title,
    src: Boolean(audio.src),
    duration: audio.duration,
  });
}

function announceLocalFile() {
  const item = usePlayList.getState().getPlayItem();
  if (!item) return;
  const file = syncplayFileForTrack(trackFromPlayData(item));
  if (file) protocol?.sendFile(file);
}

function handleMessage(message: SyncplayIncoming) {
  const store = useSyncplayStore.getState();
  if (message.Hello) {
    const hello = message.Hello as SyncplayServerHello;
    listSynced = false;
    helloAt = Date.now();
    clearListRetryTimers();
    const serverAuth = Boolean(hello.features?.biuRoomAuth);
    if (
      !serverAuth &&
      activeConnection &&
      activeConnection.baseRoom &&
      activeConnection.room === activeConnection.baseRoom &&
      activeConnection.roomPasswordHash
    ) {
      const password = store.password || "";
      if (password && !fallbackRoomSwitching) {
        fallbackRoomSwitching = true;
        activeConnection.room = deriveSyncplayRoomKey(activeConnection.baseRoom, password);
        log.info("[syncplay] server has no room auth, fallback to derived room key");
        void connectTransport(activeConnection).catch(() => {});
        return;
      }
    }
    fallbackRoomSwitching = false;
    takeOverPlayback();
    store.setServerEnforced(serverAuth);
    store.setMotd(hello.motd || undefined);
    store.setServerVersion(hello.realversion || hello.version);
    if (hello.room?.name && hello.room.name !== store.room) {
      store.setConnectionParams({ room: hello.room.name });
    }
    const previousName = store.username;
    if (hello.username) store.setConnectionParams({ username: hello.username });
    if (hello.username && hello.username !== previousName) {
      const current = useSyncplayStore.getState();
      // 只有自己原本是房主/管理员时才需要把名字改成服务端分配的新名字，别把别人的房主状态清掉
      if (current.hostName === previousName) current.setHostName(hello.username);
      if (current.admins.includes(previousName)) {
        current.setAdmins(current.admins.map(admin => (admin === previousName ? hello.username! : admin)));
      }
    }
    store.setStatus("connected");
    store.setError(undefined);
    settleJoinWaiter(true);
    log.info("[syncplay] hello", {
      username: hello.username,
      room: hello.room?.name,
      server: hello.realversion || hello.version,
      reconnect: reconnectAttempts > 0,
    });
    const wasReconnect = reconnectAttempts > 0;
    reconnectAttempts = 0;
    scheduleListRequests();
    protocol?.sendSetReady(true);
    if (serverAuth) {
      protocol?.sendRoomCommand({ action: "query" });
    } else {
      sendRoomControl({ type: "query" });
    }
    registerOwnProfile();
    announceLocalFile();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    // 心跳降到 3 秒：和官方客户端接近，减少公共服务器压力与限流概率
    heartbeatTimer = setInterval(() => protocol?.heartbeat(), 3000);
    ensureHostElection();
    if (wasReconnect) {
      // 重连后先等房主/管理员把本地真实播放位置同步回房间，期间不做强制对齐
      reconnectAlignUntil = Date.now() + RECONNECT_ALIGN_WINDOW;
      setTimeout(() => {
        if (!protocol?.isLogged || !canControl()) return;
        const currentTrack = getCurrentRoomFile();
        const playing = usePlayList.getState().getPlayItem();
        if (!currentTrack || !playDataMatchesTrack(playing, currentTrack.payload) || !audio.src) return;
        reportLocalControl(audio.currentTime, audio.paused);
      }, 1200);
    }
    publishRoomControl();
    // 进入空房间且本地有队列：稍等列表同步完成后确认房间确实为空，再把本地队列发布为房间队列，
    // 避免进入已有房间时用本地镜像列表覆盖房主的房间列表
    if (roomPublishTimer) clearTimeout(roomPublishTimer);
    roomPublishTimer = setTimeout(() => {
      roomPublishTimer = undefined;
      initialRoomSync = false;
      awaitingRoomSync = false;
      if (!protocol?.isLogged) return;
      const current = useSyncplayStore.getState();
      if (current.playlist.length) return;
      const selfIsHost = Boolean(current.hostName) && current.hostName === current.username;
      const otherHost = Boolean(current.hostName) && current.hostName !== current.username;
      if (otherHost) {
        // 房主是别人且队列为空：跟随房主的空队列
        mirrorRoomPlaylist([]);
        return;
      }
      if (!selfIsHost) return;
      // 重连后服务器丢了房间队列：用本地当前队列恢复，不能用进房前的 savedLocalPlaylist 覆盖
      if (wasReconnect) {
        republishRoomAfterReconnect();
        return;
      }
      // 自己是房主：发布进房前/当前的本地列表作为房间队列
      if (publishSavedLocalList(savedLocalPlaylist)) return;
      broadcastHostState(true);
    }, 600);
    return;
  }
  if (message.Error) {
    const text = message.Error.message || "Syncplay 服务器返回错误";
    log.warn("[syncplay] server error", text);
    if (!settleJoinWaiter(false, text)) addToast({ title: text, color: "danger" });
    // Syncplay 服务端发送 Error 后必然主动断开（如密码错误、被房主移出），一律停止自动重连并恢复本地状态
    const wasHost = selfIsHostAuthority();
    activeConnection = undefined;
    reconnectAttempts = 0;
    clearTimers();
    setSyncplayHooks(undefined);
    void restoreLocalSessionAfterDisconnect(wasHost);
    resetSessionFlags();
    protocol?.reset();
    const latest = useSyncplayStore.getState();
    latest.resetRoom();
    latest.setStatus("disconnected");
    latest.setError(text);
    void disposeTransport();
    return;
  }
  if (message.Chat) {
    const { message: chatText, username } = message.Chat;
    if (typeof chatText !== "string" || typeof username !== "string") return;
    const control = decodeRoomControl(chatText);
    if (control) {
      handleRoomControl(username, control);
      return;
    }
    // 控制消息即使被服务端截断也不进入聊天
    if (chatText.startsWith("[[BIU]]")) return;
    store.pushChat({ username, message: chatText, at: Date.now() });
    return;
  }
  if (message.List) {
    const members: {
      name: string;
      room?: string;
      file?: SyncplayUser["file"];
      isReady?: boolean | null;
      controller?: boolean;
    }[] = [];
    const selfRoom = store.room;
    // 服务端 List 包含全服务器各房间的用户（按房间名分组），只取本房间，避免外房间成员混入选举与人数
    for (const [room, roomUsers] of Object.entries(message.List)) {
      if (room !== selfRoom && room.toLowerCase() !== selfRoom.toLowerCase()) continue;
      for (const [name, info] of Object.entries(roomUsers)) {
        members.push({ name, room, file: info.file, isReady: info.isReady, controller: info.controller });
      }
    }
    const selfName = store.username;
    if (selfName && !members.some(member => member.name === selfName)) {
      members.push({ name: selfName, room: useSyncplayStore.getState().room });
    }
    listSynced = true;
    clearListRetryTimers();
    store.setMembers(members);
    if (selfElectedUnsynced) {
      const earliest = members[0]?.name;
      if (earliest && earliest !== selfName) {
        // 之前是成员列表缺失时兜底自选的房主，拿到完整成员列表后让给最早进入者
        useSyncplayStore.getState().setHostName(undefined);
        hostClaimAt = 0;
      }
      selfElectedUnsynced = false;
    }
    log.info("[syncplay] members", {
      self: selfName,
      members: members.map(member => member.name),
      host: store.hostName,
    });
    ensureHostElection();
    return;
  }
  if (!message.Set) return;
  const set = message.Set;
  if (set.biuRoom) {
    applyServerRoomState(set.biuRoom);
    return;
  }
  if (set.playlistChange) {
    const rawFiles = Array.isArray(set.playlistChange.files) ? set.playlistChange.files : [];
    const user = set.playlistChange.user ?? null;
    const tracks: string[] = [];
    const hostStateHosts: string[] = [];
    for (const file of rawFiles) {
      if (typeof file !== "string") continue;
      if (!isRoomControlEntry(file)) {
        tracks.push(file);
        continue;
      }
      const profile = decodeRoomProfile(file);
      if (profile) {
        useSyncplayStore.getState().setAvatar(profile.name, profile.face);
        continue;
      }
      const control = decodeRoomControl(file);
      if (control) {
        if (control.type === "state") hostStateHosts.push(control.host);
        handleRoomControl(user ?? "", control);
      }
    }
    const previous = useSyncplayStore.getState().playlist;
    const same = previous.length === tracks.length && previous.every((file, index) => file === tracks[index]);
    log.info("[syncplay] playlistChange", {
      user,
      tracks: tracks.length,
      raw: rawFiles.length,
      chars: rawFiles.reduce((sum, file) => sum + (typeof file === "string" ? file.length : 0), 0),
      hostStates: hostStateHosts,
      same,
    });
    const liveStore = useSyncplayStore.getState();
    const selfIsHostNow = Boolean(liveStore.hostName) && liveStore.hostName === liveStore.username;
    // 自己是房主时收到的空队列（自封回声/重连后服务端丢状态）不清空本地列表；
    // 非自己发出的空队列由房主尽快重新发布当前队列
    if (tracks.length === 0 && selfIsHostNow && usePlayList.getState().list.length > 0) {
      if (user !== liveStore.username) scheduleHostRepublish(200);
      return;
    }
    if (initialRoomSync) {
      initialRoomSync = false;
      const current = useSyncplayStore.getState();
      const selfIsHost = Boolean(current.hostName) && current.hostName === current.username;
      if (
        selfIsHost &&
        tracks.length > 0 &&
        savedLocalPlaylist &&
        savedLocalPlaylist.list.length > 0 &&
        !sameTrackKeys(savedLocalPlaylist.list, tracks)
      ) {
        // 房主首次进入残留旧队列的房间（同名房间/旧昵称残留）：以房主进房前的列表为准
        if (publishSavedLocalList(savedLocalPlaylist)) return;
      }
    }
    store.setPlaylist(tracks, user);
    if (tracks.length > 0) awaitingRoomSync = false;
    // 刚进房间/重连时服务器会先推一份空列表 / 房主自己发出的空队列回声：保留本地列表
    if (!(tracks.length === 0 && (roomPublishTimer || awaitingRoomSync || selfIsHostNow))) {
      const edited = mirrorRoomPlaylist(tracks);
      if (edited && user && user !== store.username && !same) {
        markQueueEdit();
        addToast({ title: `${user} 更新了播放列表`, color: "default" });
      }
    }
    if (!same) applyRoomState();
    // 房主状态条目被其他客户端（旧版/未同步状态的成员）的队列更新覆盖时，房主自动补发
    const current = useSyncplayStore.getState();
    const selfIsHost = Boolean(current.hostName) && current.hostName === current.username;
    const hostStateValid = hostStateHosts.length > 0 && hostStateHosts.every(host => host === current.username);
    if (
      !current.serverEnforced &&
      selfIsHost &&
      !hostStateValid &&
      user !== current.username &&
      Date.now() - lastControlRebroadcastAt > 1500
    ) {
      lastControlRebroadcastAt = Date.now();
      broadcastHostState();
    }
    return;
  }
  if (set.playlistIndex) {
    const index = typeof set.playlistIndex.index === "number" ? set.playlistIndex.index : null;
    const previousIndex = store.playlistIndex;
    store.setPlaylistIndex(index);
    const user = set.playlistIndex.user ?? null;
    const title = index !== null ? decodeSyncplayFile(useSyncplayStore.getState().playlist[index])?.title : undefined;
    log.info("[syncplay] playlistIndex", { user, index, previousIndex, title });
    if (user && user !== store.username && index !== null) {
      const payload = decodeSyncplayFile(useSyncplayStore.getState().playlist[index]);
      if (payload?.title) addToast({ title: `${user} 切到了《${payload.title}》`, color: "default" });
    }
    if (index !== previousIndex) applyRoomState();
    return;
  }
  if (set.ready) {
    const ready = Boolean(set.ready.isReady);
    if (!set.ready.username || set.ready.username === store.username) store.setReady(ready);
    return;
  }
  if (set.user) {
    handleUserUpdate(set.user);
    return;
  }
  if (set.room?.name) {
    store.setConnectionParams({ room: set.room.name });
  }
}

function handleUserUpdate(users: Record<string, SyncplaySetUserInfo>) {
  const store = useSyncplayStore.getState();
  const selfRoom = store.room;
  const isOtherRoom = (room?: string) =>
    Boolean(room && selfRoom && room !== selfRoom && room.toLowerCase() !== selfRoom.toLowerCase());
  const current = new Map(store.members.map(member => [member.name, member]));
  for (const [name, member] of current) {
    if (isOtherRoom(member.room)) current.delete(name);
  }
  const leftNames: string[] = [];
  const joinedNames: string[] = [];
  for (const [name, info] of Object.entries(users)) {
    const roomName = info.room?.name;
    const existing = current.get(name);
    if (info.event?.left) {
      if (isOtherRoom(roomName)) continue;
      if (existing) leftNames.push(name);
      current.delete(name);
      continue;
    }
    if (isOtherRoom(roomName)) {
      // 原本在本房间的成员搬去了其他房间，对本房间而言属于离开
      if (existing) {
        leftNames.push(name);
        current.delete(name);
      }
      continue;
    }
    if (info.event?.joined) joinedNames.push(name);
    current.set(name, {
      name,
      room: roomName ?? existing?.room ?? selfRoom,
      file: info.file ?? existing?.file,
      isReady: existing?.isReady ?? null,
      controller: existing?.controller,
    });
  }
  if (store.username && !current.has(store.username)) {
    current.set(store.username, { name: store.username, room: store.room });
  }
  store.setMembers([...current.values()]);
  if (joinedNames.length || leftNames.length) {
    log.info("[syncplay] userUpdate", { joined: joinedNames, left: leftNames, host: store.hostName });
  }

  if (!store.serverEnforced) {
    // 房主离开：优先移交给管理员，否则按成员顺序选最早进入者，所有端结果一致
    if (store.hostName && leftNames.includes(store.hostName)) {
      const remaining = [...current.values()].map(member => member.name);
      const nextHost = store.admins.find(admin => remaining.includes(admin)) || remaining[0];
      if (nextHost) {
        hostClaimAt = nextHost === store.username ? Date.now() : 0;
        store.setHostName(nextHost);
        pendingHostRecovery = false;
        if (nextHost === store.username) broadcastHostState();
      }
    }
    // 房主不在剩余成员里（加入前就已离开/旧状态残留）：清掉后重新选举
    const latest = useSyncplayStore.getState();
    if (
      latest.hostName &&
      latest.hostName !== latest.username &&
      listSynced &&
      current.size > 0 &&
      !current.has(latest.hostName)
    ) {
      hostClaimAt = 0;
      latest.setHostName(undefined);
    }
    // 新房主/管理员广播当前房间状态，新成员才能知道权限
    if (isRoomHost(roomControlState(), store.username) && (joinedNames.length || leftNames.length)) {
      broadcastHostState();
    }
  }
  ensureHostElection();
}

function installHooks() {
  audio.loop = false;
  const hooks: SyncplayHooks = {
    togglePlay: () => {
      if (!protocol?.isLogged) return false;
      if (!canControl()) {
        addToast({
          title: useSyncplayStore.getState().serverEnforced ? "只有房主可以控制播放" : "只有房主或管理员可以控制播放",
          color: "warning",
        });
        return true;
      }
      if (!usePlayList.getState().getPlayItem()) {
        if (!canHostControlAction()) {
          addToast({
            title: useSyncplayStore.getState().serverEnforced
              ? "只有房主可以切歌/选歌"
              : "只有房主可以切歌/选歌，可先把歌曲添加到播放列表",
            color: "warning",
          });
          return true;
        }
        // 房间已有队列但本地还没有当前播放项：直接起播房间当前（或第一首）曲目
        const { playlist, playlistIndex } = useSyncplayStore.getState();
        if (!playlist.length) return false;
        const index =
          playlistIndex !== null && playlistIndex >= 0 && playlistIndex < playlist.length ? playlistIndex : 0;
        protocol.sendPlaylistIndex(index);
        useSyncplayStore.getState().setPlaylistIndex(index);
        resetRoomTimelineForNewTrack();
        playLocalRoomFile(index);
        return true;
      }
      // 放行软件本身的完整播放逻辑，再把结果同步给房间
      const wasPaused = audio.paused;
      const targetPaused = !wasPaused;
      const position = audio.currentTime;
      // 先乐观更新本地时间线，loadAndPlay 与对齐定时器都看到目标状态，避免被旧状态按回暂停
      protocol.setLocalTimeline(position, targetPaused, true);
      withSyncplayBypass(() => usePlayList.getState().togglePlay());
      reportLocalControl(position, targetPaused);
      return true;
    },
    seek: seconds => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        addToast({
          title: useSyncplayStore.getState().serverEnforced ? "只有房主可以拖动播放进度" : "只有房主可以拖动播放进度",
          color: "warning",
        });
        return true;
      }
      const paused = protocol.getRoomPaused();
      withSyncplayBypass(() => usePlayList.getState().seek(seconds));
      reportLocalControl(seconds, paused);
      return true;
    },
    next: () => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        addToast({
          title: "只有房主可以切歌",
          color: "warning",
        });
        return true;
      }
      prepareLocalTimelineForPlayback(0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().next());
        syncRoomFromLocal(true);
      })();
      return true;
    },
    prev: () => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        addToast({
          title: "只有房主可以切歌",
          color: "warning",
        });
        return true;
      }
      prepareLocalTimelineForPlayback(0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().prev());
        syncRoomFromLocal(true);
      })();
      return true;
    },
    togglePlayMode: () => {
      if (!protocol?.isLogged) return false;
      if (!canControl()) {
        addToast({
          title: useSyncplayStore.getState().serverEnforced
            ? "只有房主可以调整播放模式"
            : "只有房主或管理员可以调整播放模式",
          color: "warning",
        });
        return true;
      }
      withSyncplayBypass(() => usePlayList.getState().togglePlayMode());
      useSyncplayStore.getState().setRoomPlaySettings({ playMode: usePlayList.getState().playMode });
      if (useSyncplayStore.getState().serverEnforced) {
        protocol.sendRoomCommand({
          action: "settings",
          playMode: usePlayList.getState().playMode,
          rate: usePlayList.getState().rate,
        });
      } else {
        sendRoomTracks(useSyncplayStore.getState().playlist);
      }
      return true;
    },
    setRate: rate => {
      if (!protocol?.isLogged) return false;
      if (!canControl()) {
        addToast({
          title: useSyncplayStore.getState().serverEnforced
            ? "只有房主可以调整播放速度"
            : "只有房主或管理员可以调整播放速度",
          color: "warning",
        });
        return true;
      }
      applyRoomRate(rate);
      if (useSyncplayStore.getState().serverEnforced) {
        protocol.sendRoomCommand({
          action: "settings",
          playMode: usePlayList.getState().playMode,
          rate: usePlayList.getState().rate,
        });
      } else {
        sendRoomTracks(useSyncplayStore.getState().playlist);
      }
      return true;
    },
    playItemById: id => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        addToast({
          title: useSyncplayStore.getState().serverEnforced
            ? "只有房主可以切歌/选歌"
            : "只有房主可以切歌/选歌，可先把歌曲添加到播放列表",
          color: "warning",
        });
        return true;
      }
      const sameTrack = usePlayList.getState().playId === id;
      prepareLocalTimelineForPlayback(sameTrack ? audio.currentTime : 0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().playListItem(id));
        syncRoomFromLocal(true);
      })();
      return true;
    },
    play: item => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        if (useSyncplayStore.getState().serverEnforced && canRequest()) {
          requestTracksToRoomList([item]);
        } else {
          addToast({
            title: useSyncplayStore.getState().serverEnforced
              ? "只有房主可以切歌/选歌"
              : "只有房主可以切歌/选歌，可先把歌曲添加到播放列表",
            color: "warning",
          });
        }
        return true;
      }
      const currentItem = usePlayList.getState().getPlayItem();
      const sameTrack = Boolean(
        currentItem &&
        isSame(currentItem, { type: item.type, bvid: item.bvid, sid: item.sid }) &&
        (item.pageIndex === undefined || (currentItem.pageIndex ?? 1) === item.pageIndex),
      );
      prepareLocalTimelineForPlayback(sameTrack ? audio.currentTime : 0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().play(item));
        syncRoomFromLocal(true);
      })();
      return true;
    },
    playList: items => {
      if (!protocol?.isLogged) return false;
      if (!canHostControlAction()) {
        if (useSyncplayStore.getState().serverEnforced && canRequest()) {
          requestTracksToRoomList(items);
        } else {
          addToast({
            title: useSyncplayStore.getState().serverEnforced
              ? "只有房主可以切歌/选歌"
              : "只有房主可以切歌/选歌，可先把歌曲添加到播放列表",
            color: "warning",
          });
        }
        return true;
      }
      prepareLocalTimelineForPlayback(0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().playList(items));
        syncRoomFromLocal(true);
      })();
      return true;
    },
    addList: items => {
      if (!protocol?.isLogged) return false;
      if (!canRequest()) {
        addToast({ title: "没有点歌权限，请向房主或管理员申请", color: "warning" });
        return true;
      }
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().addList(items));
        syncRoomFromLocal();
      })();
      return true;
    },
    addToNext: item => {
      if (!protocol?.isLogged) return false;
      if (!canRequest()) {
        addToast({ title: "没有点歌权限，请向房主或管理员申请", color: "warning" });
        return true;
      }
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().addToNext(item));
        syncRoomFromLocal();
      })();
      return true;
    },
    remove: item => {
      if (!protocol?.isLogged) return false;
      if (!canRequest()) {
        addToast({ title: "没有点歌权限，请向房主或管理员申请", color: "warning" });
        return true;
      }
      if (isAdminDeletingCurrentTrack(usePlayList.getState().list.filter(x => x.id !== item.id))) {
        addToast({ title: "管理员不能删除正在播放的歌曲", color: "warning" });
        return true;
      }
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().del(item.id));
        syncRoomFromLocal();
      })();
      return true;
    },
    delPage: id => {
      if (!protocol?.isLogged) return false;
      if (!canRequest()) {
        addToast({ title: "没有点歌权限，请向房主或管理员申请", color: "warning" });
        return true;
      }
      if (isAdminDeletingCurrentTrack(usePlayList.getState().list.filter(x => x.id !== id))) {
        addToast({ title: "管理员不能删除正在播放的歌曲", color: "warning" });
        return true;
      }
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().delPage(id));
        syncRoomFromLocal();
      })();
      return true;
    },
    clear: () => {
      if (!protocol?.isLogged) return false;
      if (!canRequest()) {
        addToast({ title: "没有点歌权限，请向房主或管理员申请", color: "warning" });
        return true;
      }
      if (isAdminDeletingCurrentTrack([])) {
        addToast({ title: "管理员不能删除正在播放的歌曲", color: "warning" });
        return true;
      }
      withSyncplayBypass(() => usePlayList.getState().clear());
      syncRoomFromLocal();
      return true;
    },
    onEnded: () => {
      if (!protocol?.isLogged) return false;
      // 自动切歌只由房主端触发，管理员/成员端播完等待房主广播
      if (!canHostControlAction()) return true;
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      const roomPosition = protocol.getRoomPosition();
      // 本地提前播完但房间进度离曲末还远（时长不一致/位置偏差）：不切歌，回到房间位置续播
      if (!protocol.getRoomPaused() && duration > 0 && roomPosition < duration - 5) {
        log.warn("[syncplay] ended early, realign instead of next", { duration, roomPosition });
        const target = Math.min(Math.max(0, roomPosition), Math.max(0, duration - 0.25));
        audio.currentTime = target;
        void audio.play().catch(() => {});
        return true;
      }
      const { playMode, list, playId } = usePlayList.getState();
      const roomPlayMode = useSyncplayStore.getState().roomPlayMode ?? playMode;
      if (roomPlayMode === PlayMode.Sequence && playId && playId === list.at(-1)?.id) {
        audio.pause();
        audio.currentTime = 0;
        usePlayProgress.getState().setCurrentTime(0);
        reportLocalControl(0, true);
        return true;
      }
      if (roomPlayMode === PlayMode.Single) {
        log.info("[syncplay] ended → single loop reset to 0");
        audio.currentTime = 0;
        void audio.play().catch(() => {});
        protocol.setLocalTimeline(0, false, true);
        reportLocalControl(0, false);
        return true;
      }
      log.info("[syncplay] ended → next", {
        duration,
        roomPosition,
        title: usePlayList.getState().getPlayItem()?.title,
      });
      // 放行软件本身的切歌逻辑（随机/顺序/历史记录），再把新曲目同步给房间
      prepareLocalTimelineForPlayback(0);
      void (async () => {
        await withSyncplayBypass(() => usePlayList.getState().advanceQueue());
        syncRoomFromLocal(true);
      })();
      return true;
    },
    getTarget: () => {
      if (!protocol?.isLogged || !protocol.room) return undefined;
      return { position: protocol.getRoomPosition(), paused: protocol.getRoomPaused() };
    },
    onLocalTrackChanged: item => {
      trackChangeAt = Date.now();
      trackChangeSrc = audio.src;
      log.info("[syncplay] local track changed", {
        title: item.title,
        switching,
        playlistIndex: useSyncplayStore.getState().playlistIndex,
      });
      if (!protocol?.isLogged || switching) return;
      // 本地切到房间队列里的另一首（如点了房间队列或列表里点歌）：把房间索引指过去
      const file = encodeSyncplayFile(trackFromPlayData(item));
      if (!file) return;
      const { playlist, playlistIndex } = useSyncplayStore.getState();
      const index = playlist.findIndex(entry => isSameSyncplayName(entry, file));
      if (index === -1) return;
      const info = syncplayFileForTrack(trackFromPlayData(item));
      if (info) protocol.sendFile(info);
      if (index !== playlistIndex) {
        protocol.sendPlaylistIndex(index);
        useSyncplayStore.getState().setPlaylistIndex(index);
        resetRoomTimelineForNewTrack();
      }
    },
  };
  setSyncplayHooks(hooks);
}

function clearRoomSessionTimers() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }
  if (hostElectionTimer) {
    clearTimeout(hostElectionTimer);
    hostElectionTimer = undefined;
  }
  if (roomPublishTimer) {
    clearTimeout(roomPublishTimer);
    roomPublishTimer = undefined;
  }
  if (republishTimer) {
    clearTimeout(republishTimer);
    republishTimer = undefined;
  }
  clearListRetryTimers();
}

function clearTimers() {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = undefined;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
  }
  clearRoomSessionTimers();
}

function prepareReconnectState() {
  const store = useSyncplayStore.getState();
  log.info("[syncplay] keep room state for reconnect", {
    previousHost: store.hostName,
    playlist: store.playlist.length,
  });
  store.setMembers([]);
  listSynced = false;
  awaitingRoomSync = true;
  initialRoomSync = false;
  pendingHostRecovery = false;
  pendingLocalControl = undefined;
  selfElectedUnsynced = false;
  lastPublishedRoomSignature = "";
}

function republishRoomAfterReconnect() {
  if (!protocol?.isLogged || !selfIsHostAuthority()) return;
  const store = useSyncplayStore.getState();
  const files = encodeLocalListToRoomFiles();
  if (!files.length) {
    if (store.playlist.length) broadcastHostState(true);
    return;
  }
  const playing = usePlayList.getState().getPlayItem();
  const currentFile = playing ? encodeSyncplayFile(trackFromPlayData(playing)) : undefined;
  const index = currentFile
    ? Math.max(
        0,
        files.findIndex(entry => isSameSyncplayName(entry, currentFile)),
      )
    : 0;
  log.info("[syncplay] republish room queue", {
    files: files.length,
    index,
    storePlaylist: store.playlist.length,
  });
  sendRoomTracks(files, undefined, true);
  store.setPlaylist(files, store.username);
  protocol.sendPlaylistIndex(index);
  store.setPlaylistIndex(index);
  if (playing) {
    const hasAudio = Boolean(audio.src) && Number.isFinite(audio.currentTime);
    const position = hasAudio ? Math.max(0, audio.currentTime) : 0;
    const paused = hasAudio ? audio.paused : true;
    protocol.setLocalTimeline(position, paused, true);
    protocol.reportLocalState({ position, paused, doSeek: true, stateChange: true });
  }
}

function scheduleHostRepublish(delay = 250) {
  if (republishTimer) return;
  republishTimer = setTimeout(() => {
    republishTimer = undefined;
    republishRoomAfterReconnect();
  }, delay);
}

async function disposeTransport() {
  cancelSocketOpen?.();
  cancelSocketOpen = undefined;
  suppressClosedUntil = Date.now() + 1500;
  unlistenMessage?.();
  unlistenClosed?.();
  unlistenMessage = undefined;
  unlistenClosed = undefined;
  const socket = wsSocket;
  wsSocket = undefined;
  if (socket) {
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    try {
      socket.close();
    } catch {
      // 连接已关闭时忽略
    }
  }
  if (transportMode === "ws") {
    transportMode = "tcp";
    return;
  }
  try {
    await invoke("syncplay_disconnect");
  } catch {
    // 未连接时忽略
  }
}

let outgoingChain: Promise<unknown> = Promise.resolve();

function sendOutgoing(message: SyncplayOutgoing) {
  const line = JSON.stringify(message);
  if (transportMode === "ws") {
    if (wsSocket && wsSocket.readyState === 1) {
      try {
        wsSocket.send(line);
      } catch (error) {
        log.warn("[syncplay] ws send failed", String(error));
      }
    } else {
      log.warn("[syncplay] ws send skipped", wsSocket?.readyState);
    }
    return;
  }
  outgoingChain = outgoingChain
    .catch(() => {})
    .then(() => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        invoke("syncplay_send", { line }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("syncplay send timeout")), 5000);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    })
    .catch(error => {
      log.warn("[syncplay] send failed", String(error));
    });
}

function handleTransportMessage(seq: number, text: string) {
  if (seq !== activeSeq) return;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: SyncplayIncoming;
    try {
      parsed = JSON.parse(line) as SyncplayIncoming;
    } catch {
      continue;
    }
    try {
      protocol?.handleIncoming(parsed);
      handleMessage(parsed);
      flushRoomTrackMetaHydration();
    } catch (error) {
      log.warn("[syncplay] drop malformed message", String(error));
    }
  }
}

function handleTransportClosed(seq: number, reason: string, ignoreSuppress = false) {
  if (seq !== activeSeq) return;
  log.warn("[syncplay] connection closed", reason);
  if (!ignoreSuppress && Date.now() < suppressClosedUntil) return;
  protocol?.reset();
  if (activeConnection) scheduleReconnect();
}

function closeWebSocketSilently() {
  const socket = wsSocket;
  wsSocket = undefined;
  if (!socket) return;
  socket.onopen = null;
  socket.onmessage = null;
  socket.onerror = null;
  socket.onclose = null;
  try {
    socket.close();
  } catch {
    // ignore
  }
}

function openWebSocketTransport(seq: number, url: string) {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const socket = new WebSocket(url);
    wsSocket = socket;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        socket.close();
      } catch {
        // ignore
      }
      reject(new Error("WebSocket 连接超时"));
    }, 12000);
    cancelSocketOpen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      log.info("[syncplay] ws connected", { url });
      resolve();
    };
    socket.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error("WebSocket 连接失败"));
    };
    socket.onmessage = event => {
      if (seq !== activeSeq) return;
      const data = event.data;
      if (typeof data === "string") {
        handleTransportMessage(seq, data);
      } else if (data instanceof ArrayBuffer) {
        handleTransportMessage(seq, new TextDecoder().decode(data));
      } else if (typeof Blob !== "undefined" && data instanceof Blob) {
        void data.text().then(text => handleTransportMessage(seq, text));
      }
    };
    socket.onclose = event => {
      if (wsSocket === socket) wsSocket = undefined;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`WebSocket 连接已关闭 (${event.code})`));
        return;
      }
      handleTransportClosed(seq, `WebSocket 已关闭 (${event.code}${event.reason ? `: ${event.reason}` : ""})`, true);
    };
  });
}

function scheduleReconnect() {
  if (!activeConnection) return;
  const delay = RECONNECT_DELAYS[Math.min(reconnectAttempts, RECONNECT_DELAYS.length - 1)];
  reconnectAttempts += 1;
  log.warn("[syncplay] schedule reconnect", { delay, attempt: reconnectAttempts });
  useSyncplayStore.getState().setStatus("reconnecting");
  useSyncplayStore.getState().setError(undefined);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    if (!activeConnection) return;
    void connectTransport(activeConnection).catch(() => {});
  }, delay);
}

async function connectTransport(connection: ConnectionParams) {
  const isReconnect = reconnectAttempts > 0;
  const seq = ++connectionSeq;
  activeSeq = seq;
  clearRoomSessionTimers();
  const useWs = isWebSocketHost(connection.host);
  log.info("[syncplay] connect", {
    host: connection.host,
    port: connection.port,
    room: connection.room,
    seq,
    transport: useWs ? "ws" : "tcp",
  });
  await disposeTransport();
  if (seq !== activeSeq) return;
  outgoingChain = Promise.resolve();
  if (isReconnect) prepareReconnectState();
  protocol?.reset();
  transportMode = useWs ? "ws" : "tcp";
  protocol = new SyncplayProtocolClient({
    username: connection.username,
    room: connection.room,
    password: connection.password,
    baseRoom: connection.baseRoom,
    roomPasswordHash: connection.roomPasswordHash,
    createRoom: connection.createRoom,
    inviteToken: connection.inviteToken,
    send: message => {
      sendOutgoing(message);
    },
    onStateApplied: (state, room) => {
      const now = Date.now();
      if (now - lastStateLogAt > 5000 || room.paused !== lastStateLogPaused) {
        lastStateLogAt = now;
        lastStateLogPaused = room.paused;
        log.info("[syncplay] state", {
          position: Number(room.position.toFixed(2)),
          paused: room.paused,
          setBy: room.setBy,
        });
      }
      confirmPendingLocalControl(room);
      if (selfIsHostAuthority()) {
        // 房主默认忽略周期状态校准（含他人周期位置上报），只跟随显式控制（doSeek）广播避免多控制端互拉进度
        const playstate = state.playstate;
        if (playstate?.doSeek && playstate.setBy && playstate.setBy !== selfName()) {
          log.info("[syncplay] host follow explicit control", {
            setBy: playstate.setBy,
            paused: playstate.paused,
            position: Number((playstate.position ?? 0).toFixed(2)),
          });
          applyRoomState({ allowHost: true });
        }
        return;
      }
      applyRoomState();
    },
    getLocalPlaystate: () => {
      if (!protocol?.room) return undefined;
      const roomPosition = protocol.getRoomPosition();
      const roomPos = Number.isFinite(roomPosition) ? Math.max(0, roomPosition) : 0;
      const reportPaused = protocol.getRoomPaused();
      const sinceTrackChange = Date.now() - trackChangeAt;
      // 切歌/加载期间本地音频不可信，但必须继续上报房间推算位置：
      // 同步服务端会用最慢成员的位置校准房间进度，空着不报会把房间进度拉回旧值
      if (
        switching ||
        sinceTrackChange < 800 ||
        (trackChangeSrc && audio.src === trackChangeSrc && sinceTrackChange < 10000)
      ) {
        return { position: roomPos, paused: reportPaused };
      }
      const current = getCurrentRoomFile();
      const playing = usePlayList.getState().getPlayItem();
      const duration = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
      const localValid =
        current !== undefined &&
        playDataMatchesTrack(playing, current.payload) &&
        Boolean(audio.src) &&
        !audio.error &&
        Number.isFinite(audio.currentTime) &&
        (duration === 0 || audio.currentTime <= duration + 1);
      // 只有本地确实在播放时才上报本机进度；暂停/加载失败时上报房间位置，避免把服务端进度拖住
      const local = localValid && !audio.paused ? Math.max(0, audio.currentTime) : 0;
      // 房间位置超出当前曲目时长（旧位置残留）时不采用
      const safeRoom = duration > 0 && roomPos > duration + 1 ? 0 : roomPos;
      // 上报本地实际进度供服务端校准房间位置：本地落后时取房间推算位置避免拖住进度，
      // 本地超前（如重连后房间位置还停在旧值）时用本地值把房间位置拉回正常
      const reportPosition = Math.max(local, safeRoom);
      const now = Date.now();
      if (now - lastReportLogAt > 5000) {
        lastReportLogAt = now;
        log.info("[syncplay] report local position", {
          position: Number(reportPosition.toFixed(2)),
          local: Number(local.toFixed(2)),
          room: Number(roomPos.toFixed(2)),
          paused: reportPaused,
          title: playing?.title,
        });
      }
      return { position: reportPosition, paused: reportPaused };
    },
  });
  try {
    if (useWs) {
      await openWebSocketTransport(seq, resolveWebSocketUrl(connection.host, connection.port));
    } else {
      const offMessage = await listen<string>("syncplay-message", event => {
        handleTransportMessage(seq, event.payload);
      });
      if (seq !== activeSeq) return offMessage();
      unlistenMessage = offMessage;
      const offClosed = await listen<string>("syncplay-closed", event => {
        handleTransportClosed(seq, event.payload);
      });
      if (seq !== activeSeq) return offClosed();
      unlistenClosed = offClosed;
      await invoke("syncplay_connect", { host: connection.host, port: connection.port });
    }
    if (seq !== activeSeq) return;
    protocol.connect();
    // 握手超时保护：TCP 连上但服务器不回 Hello 时不能一直卡在“连接中”
    const pendingProtocol = protocol;
    setTimeout(() => {
      if (protocol !== pendingProtocol || pendingProtocol.isLogged) return;
      if (activeConnection !== connection) return;
      log.warn("[syncplay] handshake timeout");
      pendingProtocol.reset();
      void disposeTransport();
      useSyncplayStore.getState().setStatus("reconnecting");
      useSyncplayStore.getState().setError("连接超时：服务器未完成 Syncplay 握手，正在重试");
      addToast({ title: "一起听连接超时，正在重试", color: "warning" });
      scheduleReconnect();
    }, 12000);
  } catch (error) {
    if (seq !== activeSeq) return;
    const message = error instanceof Error ? error.message : String(error);
    if (useWs) {
      closeWebSocketSilently();
      transportMode = "tcp";
    }
    useSyncplayStore.getState().setError(message);
    if (reconnectAttempts > 0 && activeConnection) {
      // 重连失败：保留 activeConnection，按退避继续重试
      useSyncplayStore.getState().setStatus("reconnecting");
      scheduleReconnect();
    } else {
      const wasHost = selfIsHostAuthority();
      clearTimers();
      setSyncplayHooks(undefined);
      void restoreLocalSessionAfterDisconnect(wasHost);
      resetSessionFlags();
      protocol?.reset();
      activeConnection = undefined;
      const state = useSyncplayStore.getState();
      state.resetRoom();
      state.setStatus("disconnected");
      state.setError(message);
      addToast({ title: message, color: "danger" });
    }
    throw error;
  }
}

/**
 * 等待首次加入结果：收到服务端 Hello 视为成功；收到 Error / 断开 / 超时视为失败。
 * 仅供邀请弹窗在服务端拒绝（如房间不存在）时给出准确提示，不影响 joinSyncplayRoom 自身的返回时机。
 */
export function waitForSyncplayJoin(timeoutMs = 12_000): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (useSyncplayStore.getState().status === "connected") {
      resolve();
      return;
    }
    let done = false;
    const waiter: JoinWaiter = {
      resolve: () => finish(resolve),
      reject: error => finish(() => reject(error)),
    };
    const startedAt = Date.now();
    const timer = setInterval(tick, 50);
    function tick() {
      const state = useSyncplayStore.getState();
      if (state.status === "connected") {
        finish(resolve);
      } else if (state.status === "disconnected") {
        finish(() => reject(new Error(state.error || "加入房间失败")));
      } else if (Date.now() - startedAt >= timeoutMs) {
        finish(() => reject(new Error("加入房间超时")));
      }
    }
    function finish(fn: () => void) {
      if (done) return;
      done = true;
      clearInterval(timer);
      if (joinWaiter === waiter) joinWaiter = null;
      fn();
    }
    joinWaiter = waiter;
  });
}

export async function joinSyncplayRoom(params: {
  serverHost: string;
  serverPort: number;
  username: string;
  room: string;
  /** 服务器全局密码（Hello.password），连设了密码的自建服务器时用 */
  password?: string;
  /** 房间密码：用于派生隔离真实房间名，只有密码一致才会进入同一房间 */
  roomPassword?: string;
  /** 服务端生成的邀请凭证 */
  inviteToken?: string;
  /** 是否允许在房间不存在时创建（默认 true；分享链接加入传 false） */
  allowCreate?: boolean;
}) {
  const request = ++joinRequest;
  const host = params.serverHost.trim();
  const username = params.username.trim().slice(0, 16);
  const baseRoom = params.room.trim().slice(0, 35);
  const lockPassword = params.roomPassword?.trim() || undefined;
  const roomPasswordHash = lockPassword ? await hashSyncplayRoomPassword(lockPassword) : undefined;
  const officialHost = isOfficialServerHost(host);
  const room = officialHost ? deriveSyncplayRoomKey(baseRoom, lockPassword) : baseRoom;
  if (!host || !username || !room) {
    throw new Error("服务器、昵称和房间名不能为空");
  }
  if (request !== joinRequest) return;
  if (activeConnection) await disconnectRoom();
  if (pendingRestore) await pendingRestore.ready;
  if (request !== joinRequest) return;
  fallbackRoomSwitching = false;
  const port = isWebSocketHost(host) ? params.serverPort || 443 : params.serverPort;
  log.info("[syncplay] join", {
    host,
    port,
    room,
    username,
    list: usePlayList.getState().list.length,
    playing: usePlayList.getState().getPlayItem()?.title,
  });
  clearTimers();
  reconnectAttempts = 0;
  reconnectAlignUntil = 0;
  initialRoomSync = true;
  awaitingRoomSync = true;
  listSynced = false;
  hostClaimAt = 0;
  helloAt = 0;
  pendingHostRecovery = false;
  pendingLocalControl = undefined;
  selfElectedUnsynced = false;
  const store = useSyncplayStore.getState();
  lastPublishedRoomSignature = "";
  store.resetRoom();
  store.setConnectionParams({
    serverHost: host,
    serverPort: port,
    username,
    room,
    password: lockPassword ?? "",
  });
  store.setStatus("connecting");
  persistSyncplayConnection({ serverHost: host, serverPort: port, username, room: baseRoom });
  activeConnection = {
    host,
    port,
    username,
    room,
    baseRoom,
    password: params.password,
    roomPasswordHash,
    createRoom: params.allowCreate !== false,
    inviteToken: params.inviteToken?.trim() || undefined,
  };
  await connectTransport(activeConnection);
  if (request !== joinRequest || !activeConnection) return;
  let membersRefreshTicks = 0;
  reconcileTimer = setInterval(() => {
    if (!protocol?.isLogged) return;
    retryPendingLocalControl();
    membersRefreshTicks += 1;
    if (membersRefreshTicks % 16 === 0) protocol.requestList();
    if (selfIsHostAuthority()) {
      if (membersRefreshTicks % 20 === 0) broadcastRoomStateChat();
      return;
    }
    const roomState = protocol.room;
    if (roomState) applyRoomState();
  }, 500);
}

/** 通过分享链接的房间邀请直接加入（昵称优先 B 站用户名，其次上次昵称/BBPlayer 名，最后随机） */
export async function joinSyncplayRoomFromInvite(invite: SyncplayRoomInvite) {
  const user = useUser.getState().user;
  const biliName = user?.isLogin ? user.uname : "";
  const stored = useSyncplayStore.getState().username;
  const bbp = useBBPTokenStore.getState().account;
  const preferred = (biliName || stored || bbp?.name || "").slice(0, 16);
  const username = preferred || `Biu${Math.floor(1000 + Math.random() * 9000)}`;
  await joinSyncplayRoom({
    serverHost: invite.host,
    serverPort: invite.port,
    username,
    room: invite.room,
    roomPassword: invite.password,
    inviteToken: invite.invite,
    allowCreate: false,
  });
}

export async function leaveSyncplayRoom() {
  joinRequest++;
  await disconnectRoom();
}

async function disconnectRoom() {
  const leavingStore = useSyncplayStore.getState();
  const wasHost = Boolean(leavingStore.hostName) && leavingStore.hostName === leavingStore.username;
  log.info("[syncplay] leave", { wasHost, room: leavingStore.room });
  clearTimers();
  activeSeq = 0;
  activeConnection = undefined;
  reconnectAttempts = 0;
  reconnectAlignUntil = 0;
  setSyncplayHooks(undefined);
  protocol?.reset();
  protocol = undefined;
  resetSessionFlags();
  const restored = restoreLocalSessionAfterDisconnect(wasHost);
  const closed = disposeTransport();
  outgoingChain = Promise.resolve();
  const store = useSyncplayStore.getState();
  lastPublishedRoomSignature = "";
  store.resetRoom();
  store.setStatus("disconnected");
  store.setError(undefined);
  await Promise.all([closed, restored]);
}

/** 房间内且当前用户没有点歌权限（供调用方在添加操作后避免再弹成功提示） */
export function isSyncplayRequestBlocked() {
  return Boolean(protocol?.isLogged) && !canRequest();
}

export function sendSyncplayChat(message: string) {
  const text = message.trim().slice(0, 150);
  if (!text) return;
  if (!protocol?.isLogged) {
    addToast({ title: "尚未连接到一起听房间", color: "warning" });
    return;
  }
  protocol.sendChat(text);
  useSyncplayStore.getState().pushChat({ username: selfName(), message: text, at: Date.now() });
}

/** 房主设置点歌权限 */
export function setRoomSongRequestPolicy(policy: SongRequestPolicy) {
  const store = useSyncplayStore.getState();
  if (!isRoomHost(roomControlState(), selfName())) {
    if (store.serverEnforced) addToast({ title: "只有房主可以修改点歌权限", color: "warning" });
    return;
  }
  store.setSongRequestPolicy(policy);
  if (store.serverEnforced) {
    protocol?.sendRoomCommand({ action: "settings", policy });
    return;
  }
  broadcastHostState();
}

export function grantRoomAdmin(name: string) {
  if (useSyncplayStore.getState().serverEnforced) {
    if (protocol?.isLogged && name) protocol.sendRoomCommand({ action: "grant", target: name });
    return;
  }
  if (!isRoomHost(roomControlState(), selfName()) || !name) return;
  const admins = useSyncplayStore.getState().admins;
  if (!admins.includes(name) && admins.length >= 3) {
    addToast({ title: "管理员最多 3 人", color: "warning" });
    return;
  }
  log.info("[syncplay] grant admin", { name });
  useSyncplayStore.getState().setAdmins([...admins, name]);
  broadcastHostState();
}

export function revokeRoomAdmin(name: string) {
  if (useSyncplayStore.getState().serverEnforced) {
    if (protocol?.isLogged && name) protocol.sendRoomCommand({ action: "revoke", target: name });
    return;
  }
  if (!isRoomHost(roomControlState(), selfName()) || !name) return;
  log.info("[syncplay] revoke admin", { name });
  useSyncplayStore.getState().setAdmins(useSyncplayStore.getState().admins.filter(admin => admin !== name));
  broadcastHostState();
}

export function transferRoomHost(name: string) {
  if (useSyncplayStore.getState().serverEnforced) {
    if (protocol?.isLogged && name) protocol.sendRoomCommand({ action: "transfer", target: name });
    return;
  }
  if (!isRoomHost(roomControlState(), selfName()) || !name || name === selfName()) return;
  const store = useSyncplayStore.getState();
  const admins = store.admins.filter(admin => admin !== name);
  const claimAt = Date.now();
  log.info("[syncplay] transfer host", { from: selfName(), to: name, claimAt });
  const nextState: RoomControlState = {
    ...roomControlState(),
    host: name,
    admins,
    policy: store.songRequestPolicy,
    claimAt,
  };
  // 先以新房主身份广播一次完整状态（保留当前播放模式/倍速），再由本地切换
  sendRoomTracks(store.playlist, nextState);
  broadcastRoomStateChat(nextState);
  hostClaimAt = claimAt;
  store.setAdmins(admins);
  store.setHostName(name);
  // 移交后本端已不是房主，周期性广播不会再触发；短时间补发几次 Chat 状态，降低丢包导致新房主收不到的概率
  for (const delay of [700, 1600]) {
    setTimeout(() => {
      if (!protocol?.isLogged) return;
      if (useSyncplayStore.getState().hostName !== name) return;
      broadcastRoomStateChat(nextState);
    }, delay);
  }
}

function notifyOfficialServerUnsupported() {
  addToast({
    title: "原版服务器不支持该功能，如需要可下载专用服务器进行解决",
    color: "danger",
  });
}

export function kickRoomMember(name: string) {
  const store = useSyncplayStore.getState();
  if (!store.serverEnforced) {
    notifyOfficialServerUnsupported();
    return;
  }
  if (!protocol?.isLogged || !name || name === store.username) return;
  protocol.sendRoomCommand({ action: "kick", target: name });
}

export function unbanRoomMember(name: string) {
  const store = useSyncplayStore.getState();
  if (!store.serverEnforced) {
    notifyOfficialServerUnsupported();
    return;
  }
  if (!protocol?.isLogged || !name || store.hostName !== store.username) return;
  protocol.sendRoomCommand({ action: "unban", target: name });
}

export async function updateRoomPassword(password: string) {
  const store = useSyncplayStore.getState();
  if (!store.serverEnforced) {
    notifyOfficialServerUnsupported();
    return;
  }
  if (!protocol?.isLogged) return;
  if (store.hostName !== store.username) {
    addToast({ title: "只有房主可以修改房间密码", color: "warning" });
    return;
  }
  const trimmed = password.trim();
  protocol.sendRoomCommand({ action: "password", password: trimmed });
  const nextHash = trimmed ? await hashSyncplayRoomPassword(trimmed) : undefined;
  if (activeConnection) activeConnection.roomPasswordHash = nextHash;
  store.setConnectionParams({ password: trimmed });
  store.setRoomHasPassword(Boolean(trimmed));
  addToast({ title: trimmed ? "房间密码已更新" : "房间密码已清除", color: "success" });
}

export function setSyncplayReady(ready: boolean) {
  if (!protocol?.isLogged) return;
  protocol.sendSetReady(ready);
  useSyncplayStore.getState().setReady(ready);
}

/** 本地切歌（曲目已在队列里）后告诉房间当前在播什么 */
export function announceSyncplayLocalFile() {
  announceLocalFile();
}

/** 本地自然切到下一首后，把播放列表索引同步到房间 */
export function syncPlaylistIndexFromLocalItem() {
  if (!protocol?.isLogged) return;
  if (useSyncplayStore.getState().serverEnforced && !canHostControlAction()) return;
  const item = usePlayList.getState().getPlayItem();
  if (!item) return;
  const file = encodeSyncplayFile(trackFromPlayData(item));
  if (!file) return;
  const { playlist } = useSyncplayStore.getState();
  const index = playlist.findIndex(entry => isSameSyncplayName(entry, file));
  if (index === -1) return;
  if (useSyncplayStore.getState().playlistIndex !== index) {
    protocol.sendPlaylistIndex(index);
    useSyncplayStore.getState().setPlaylistIndex(index);
  }
}

export function isSyncplayLoggedIn() {
  return Boolean(protocol?.isLogged);
}

/** 主动刷新房间成员列表（打开一起听弹窗/窗口回到前台时调用） */
export function refreshSyncplayMembers() {
  if (!protocol?.isLogged) return;
  registerOwnProfile();
  protocol.requestList();
}

/** 切到房间共享队列的指定下标（队列面板点击用） */
export function selectSyncplayIndex(index: number) {
  if (!protocol?.isLogged) return;
  if (!canHostControlAction()) {
    addToast({
      title: "只有房主可以切歌",
      color: "warning",
    });
    return;
  }
  const { playlist } = useSyncplayStore.getState();
  if (index < 0 || index >= playlist.length) return;
  protocol.sendPlaylistIndex(index);
  useSyncplayStore.getState().setPlaylistIndex(index);
  resetRoomTimelineForNewTrack();
  playLocalRoomFile(index);
  applyRoomState();
}
