const SYNCPLAY_CLIENT_VERSION = "1.7.5";
const INSTANCE_ID_STORAGE_KEY = "biu.syncplay.instanceId";

function createInstanceId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `biu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  );
}

/** 安装级实例 ID：重启后保持不变，服务端据此允许本人重连顶替旧连接。 */
function loadInstanceId(): string {
  try {
    const storage = globalThis.localStorage;
    const existing = storage?.getItem(INSTANCE_ID_STORAGE_KEY);
    if (existing) return existing;
    const created = createInstanceId();
    storage?.setItem(INSTANCE_ID_STORAGE_KEY, created);
    return created;
  } catch {
    return createInstanceId();
  }
}

const CLIENT_INSTANCE_ID = loadInstanceId();

export interface SyncplayFeatures {
  sharedPlaylists?: boolean;
  chat?: boolean;
  featureList?: boolean;
  readiness?: boolean;
  managedRooms?: boolean;
  persistentRooms?: boolean;
  uiMode?: string;
  maxChatMessageLength?: number;
  maxUsernameLength?: number;
  maxRoomNameLength?: number;
  maxFilenameLength?: number;
  biuRoomAuth?: boolean | number;
  [key: string]: unknown;
}

export interface SyncplayBiuRoomState {
  serverMode?: number;
  host?: string | null;
  admins?: string[];
  policy?: string;
  playMode?: number | null;
  rate?: number | null;
  avatars?: Record<string, string>;
  hasPassword?: boolean;
  bans?: string[];
  /** 服务端生成的网页分享链接（房间无人后失效） */
  shareLink?: string;
  /** 服务端生成的客户端深链 */
  shareDeepLink?: string;
}

export interface SyncplayHello {
  username?: string;
  room?: { name?: string };
  version?: string;
  realversion?: string;
  features?: SyncplayFeatures;
  motd?: string;
}

export interface SyncplayPlaystate {
  position?: number;
  paused?: boolean;
  doSeek?: boolean;
  setBy?: string | null;
}

export interface SyncplayStatePayload {
  playstate?: SyncplayPlaystate;
  ping?: {
    latencyCalculation?: number;
    serverRtt?: number;
    clientLatencyCalculation?: number;
    clientRtt?: number;
  };
  ignoringOnTheFly?: { server?: number; client?: number };
}

export interface SyncplayFileInfo {
  name?: string;
  duration?: number;
  size?: number;
}

export interface SyncplayUser {
  position?: number;
  file?: SyncplayFileInfo;
  controller?: boolean;
  isReady?: boolean | null;
  features?: SyncplayFeatures;
}

export interface SyncplayServerHello {
  username: string;
  room?: { name: string };
  version?: string;
  realversion?: string;
  features?: SyncplayFeatures;
  motd?: string;
}

export interface SyncplaySetUserInfo {
  room?: { name?: string };
  file?: SyncplayFileInfo;
  event?: { joined?: boolean; left?: boolean };
}

export interface SyncplayIncoming {
  Hello?: SyncplayHello | SyncplayServerHello;
  Set?: {
    user?: Record<string, SyncplaySetUserInfo>;
    ready?: { username?: string; isReady?: boolean | null; manuallyInitiated?: boolean; setBy?: string };
    playlistChange?: { user?: string | null; files?: string[] };
    playlistIndex?: { user?: string | null; index?: number | null };
    room?: { name?: string };
    features?: unknown;
    biuRoom?: SyncplayBiuRoomState;
    [key: string]: unknown;
  };
  List?: Record<string, Record<string, SyncplayUser>>;
  State?: SyncplayStatePayload;
  Chat?: { message: string; username: string };
  Error?: { message?: string };
}

export interface SyncplayOutgoing {
  Hello?: Record<string, unknown>;
  Set?: Record<string, unknown>;
  State?: Record<string, unknown>;
  List?: null;
  Chat?: string;
}

export interface SyncplayRoomState {
  position: number;
  paused: boolean;
  doSeek: boolean;
  setBy: string | null;
  /** 收到该条状态时的本地时间戳（毫秒），用于推算当前位置 */
  receivedAt: number;
  /** 客户端估算的转发延迟（秒），非暂停时补偿用 */
  forwardDelay: number;
}

export interface SyncplayLocalState {
  position: number;
  paused: boolean;
  doSeek: boolean;
  /** 本次上报是否为控制类变化（播放/暂停切换、seek） */
  stateChange?: boolean;
}

const PING_WEIGHT = 0.85;
/** 本端控制发出后等待服务端回声的超时（毫秒） */
const CLIENT_IGNORE_TIMEOUT = 3000;

/** 与官方 PingService 等价的延迟估算：记录服务端时间戳与本端时间差，推算单程转发延迟 */
export class SyncplayPingTracker {
  rtt = 0;
  private averageRtt = 0;
  private forwardDelay = 0;

  receiveServerTimestamp(timestamp: number, senderRtt: number, now: number) {
    if (!timestamp) return;
    const rtt = now - timestamp;
    // 两端时钟不同步或网络异常时 rtt 会虚高，丢弃这类样本，避免把房间位置推偏
    if (rtt < 0 || rtt > 2 || senderRtt < 0) return;
    this.rtt = rtt;
    if (!this.averageRtt) this.averageRtt = rtt;
    this.averageRtt = this.averageRtt * PING_WEIGHT + rtt * (1 - PING_WEIGHT);
    this.forwardDelay = senderRtt < rtt ? this.averageRtt / 2 + (rtt - senderRtt) : this.averageRtt / 2;
  }

  getForwardDelay() {
    // 延迟补偿封顶 0.5 秒，防止异常样本把推算位置推远
    return Math.min(this.forwardDelay, 0.5);
  }

  getRtt() {
    return this.rtt;
  }

  reset() {
    this.rtt = 0;
    this.averageRtt = 0;
    this.forwardDelay = 0;
  }
}

export interface SyncplayClientOptions {
  username: string;
  room: string;
  password?: string;
  baseRoom?: string;
  roomPasswordHash?: string;
  /** 加入方式：true 允许在房间不存在时创建（表单加入）；false 要求房间存在（分享链接加入） */
  createRoom?: boolean;
  /** 服务端生成的邀请凭证，与房间匹配时可免密码加入 */
  inviteToken?: string;
  send: (message: SyncplayOutgoing) => void;
  /** 收到服务端 State、更新完房间状态后、回复前调用；同步引擎在这里对齐播放器 */
  onStateApplied?: (state: SyncplayStatePayload, room: SyncplayRoomState) => void;
  /**
   * 返回本端播放器的实际播放状态（position 为本地真实进度，paused 取房间暂停状态避免误暂停）。
   * 服务端会用所有客户端上报的位置校准房间进度，所以每次 State 回复都要带上。
   * 本地尚未就绪/正在切歌加载时返回 undefined，只回 ping。
   */
  getLocalPlaystate?: () => { position: number; paused: boolean } | undefined;
}

/**
 * 纯协议客户端：负责生成/解析消息，维护 ignoringOnTheFly 计数与延迟估算。
 * 同步引擎（syncplay-controller）在此基础上做播放器对齐。
 */
export class SyncplayProtocolClient {
  private readonly options: SyncplayClientOptions;
  private readonly pingTracker = new SyncplayPingTracker();
  private clientIgnoringOnTheFly = 0;
  private serverIgnoringOnTheFly = 0;
  private logged = false;
  private pendingLatencyCalculation: number | undefined;
  private serverFeatures: SyncplayFeatures = {};
  private roomState: SyncplayRoomState | undefined;
  private playbackRate = 1;
  /** 本端控制上报等待服务端回声的最长时间，超时后放弃忽略旧状态，避免永久失同步 */
  private clientIgnoringExpiresAt = 0;

  constructor(options: SyncplayClientOptions) {
    this.options = options;
  }

  get isLogged() {
    return this.logged;
  }

  get room(): SyncplayRoomState | undefined {
    return this.roomState;
  }

  get features() {
    return this.serverFeatures;
  }

  /** 发送 Hello 握手 */
  connect() {
    this.options.send({
      Hello: {
        username: this.options.username,
        password: this.options.password || undefined,
        room: { name: this.options.room },
        version: "1.2.255",
        realversion: SYNCPLAY_CLIENT_VERSION,
        biu: {
          room: this.options.baseRoom ?? this.options.room,
          passwordHash: this.options.roomPasswordHash || undefined,
          create: this.options.createRoom !== false,
          invite: this.options.inviteToken || undefined,
          instanceId: CLIENT_INSTANCE_ID,
        },
        features: {
          sharedPlaylists: true,
          chat: true,
          uiMode: "GUI",
          featureList: true,
          readiness: true,
          managedRooms: true,
          persistentRooms: false,
          setOthersReadiness: true,
        },
      },
    });
  }

  requestList() {
    this.options.send({ List: null });
  }

  sendSetReady(isReady: boolean) {
    this.options.send({ Set: { ready: { isReady, manuallyInitiated: true } } });
  }

  sendPlaylist(files: string[]) {
    this.options.send({ Set: { playlistChange: { files } } });
  }

  sendPlaylistIndex(index: number) {
    this.options.send({ Set: { playlistIndex: { index } } });
  }

  sendRoomCommand(command: Record<string, unknown>) {
    this.options.send({ Set: { biuRoomCmd: command } });
  }

  sendFile(file: SyncplayFileInfo | null) {
    if (!file) return;
    this.options.send({ Set: { file } });
  }

  sendChat(message: string) {
    this.options.send({ Chat: message });
  }

  reportLocalState(state: SyncplayLocalState) {
    // 本地先乐观更新房间时间线：服务端回声到达前，对齐定时器不会用旧状态把本地操作回退
    this.setLocalTimeline(state.position, state.paused, Boolean(state.doSeek));
    this.sendStateReply({ local: state });
  }

  heartbeat() {
    if (!this.logged) return;
    this.sendStateReply();
  }

  /** 本地乐观更新房间时间线（切歌/控制时先按目标状态定位，不等服务端回显） */
  setLocalTimeline(position: number, paused: boolean, doSeek = false) {
    this.roomState = {
      position: Math.max(0, position),
      paused,
      doSeek,
      setBy: this.options.username,
      receivedAt: Date.now(),
      forwardDelay: 0,
    };
  }

  /**
   * 发送一条带 ping 的 State 回复。
   *
   * 与官方客户端一致：回复里携带本端播放器的实际播放状态（getLocalPlaystate 提供本地真实进度，
   * paused 跟随房间暂停状态），服务端用它校准房间进度；本地未就绪时只回 ping。
   * 本端主动控制（reportLocalState）时以显式状态为准并带 stateChange/doSeek。
   */
  private sendStateReply(override?: { local?: SyncplayLocalState }) {
    const explicit = override?.local;
    const ping: Record<string, unknown> = {
      clientLatencyCalculation: Date.now() / 1000,
      clientRtt: this.pingTracker.getRtt(),
    };
    if (this.pendingLatencyCalculation !== undefined) {
      ping.latencyCalculation = this.pendingLatencyCalculation;
      this.pendingLatencyCalculation = undefined;
    }
    const payload: Record<string, unknown> = { ping };
    const clientIgnoreIsNotSet = this.clientIgnoringOnTheFly === 0 || this.serverIgnoringOnTheFly !== 0;
    if (explicit) {
      // 用户主动控制（播放/暂停/seek/切歌）始终上报，不受 clientIgnoring 计数拦截，避免控制丢失
      payload.playstate = {
        position: Math.max(0, explicit.position),
        paused: explicit.paused,
        doSeek: explicit.doSeek || undefined,
      };
      if (explicit.stateChange) {
        this.clientIgnoringOnTheFly += 1;
        this.clientIgnoringExpiresAt = Date.now() + CLIENT_IGNORE_TIMEOUT;
      }
    } else if (clientIgnoreIsNotSet) {
      const local = this.options.getLocalPlaystate?.();
      if (local) {
        payload.playstate = { position: Math.max(0, local.position), paused: local.paused };
      }
    }
    if (this.serverIgnoringOnTheFly || this.clientIgnoringOnTheFly) {
      const ignore: Record<string, number> = {};
      if (this.serverIgnoringOnTheFly) {
        ignore.server = this.serverIgnoringOnTheFly;
        this.serverIgnoringOnTheFly = 0;
      }
      if (this.clientIgnoringOnTheFly) {
        ignore.client = this.clientIgnoringOnTheFly;
      }
      payload.ignoringOnTheFly = ignore;
    }
    this.options.send({ State: payload });
  }

  handleIncoming(message: SyncplayIncoming): SyncplayIncoming | undefined {
    if (message.Hello) {
      const hello = message.Hello as SyncplayServerHello;
      this.logged = true;
      this.serverFeatures = hello.features ?? {};
      return message;
    }
    if (message.Error || message.Set || message.List || message.Chat) {
      return message;
    }
    if (message.State) {
      this.handleState(message.State);
      return message;
    }
    return undefined;
  }

  private handleState(state: SyncplayStatePayload) {
    const now = Date.now();
    if (this.clientIgnoringOnTheFly > 0 && now > this.clientIgnoringExpiresAt) {
      this.clientIgnoringOnTheFly = 0;
    }
    if (state.ignoringOnTheFly) {
      const ignore = state.ignoringOnTheFly;
      if (ignore.server !== undefined) {
        this.serverIgnoringOnTheFly = ignore.server;
      }
      // 只有服务端回声带上了本端控制计数才清除忽略标记；
      // 其他人触发的强制广播（只有 server 计数）不能冲掉本端刚发出的控制
      if (ignore.client !== undefined && ignore.client === this.clientIgnoringOnTheFly) {
        this.clientIgnoringOnTheFly = 0;
        this.clientIgnoringExpiresAt = 0;
      }
    }
    const ping = state.ping;
    if (ping) {
      if (ping.latencyCalculation !== undefined) {
        this.pendingLatencyCalculation = ping.latencyCalculation;
      }
      if (ping.clientLatencyCalculation !== undefined) {
        this.pingTracker.receiveServerTimestamp(ping.clientLatencyCalculation, ping.serverRtt ?? 0, now / 1000);
      }
    }
    if (state.playstate && this.clientIgnoringOnTheFly === 0) {
      const playstate = state.playstate;
      this.roomState = {
        position: playstate.position ?? 0,
        paused: Boolean(playstate.paused),
        doSeek: Boolean(playstate.doSeek),
        setBy: playstate.setBy ?? null,
        receivedAt: now,
        forwardDelay: this.pingTracker.getForwardDelay(),
      };
      this.options.onStateApplied?.(state, this.roomState);
    }
    // 必须回一条 State，否则服务端不再推送周期心跳
    this.sendStateReply();
  }

  /** 变速前先结算已经播放的部分，避免把新速度应用到上一次同步以来的全部时间。 */
  setPlaybackRate(rate: number) {
    if (!Number.isFinite(rate) || rate < 0.5 || rate > 2 || rate === this.playbackRate) return;
    if (this.roomState) {
      const now = Date.now();
      this.roomState = { ...this.roomState, position: this.getRoomPosition(now), receivedAt: now };
    }
    this.playbackRate = rate;
  }

  /** 当前房间时间线的推算位置（秒） */
  getRoomPosition(now = Date.now()): number {
    if (!this.roomState) return 0;
    if (this.roomState.paused) return this.roomState.position;
    const elapsed = Math.max(0, now - this.roomState.receivedAt) / 1000;
    // 不叠加 forwardDelay：本地按服务器外推位置对齐并上报本地实际进度，若再叠加延迟补偿，
    // 上报位置会逐轮偏高、把服务端房间位置越推越快，提前到曲末触发切歌
    return this.roomState.position + elapsed * this.playbackRate;
  }

  getRoomPaused(): boolean {
    return this.roomState?.paused ?? true;
  }

  reset() {
    this.logged = false;
    this.serverFeatures = {};
    this.roomState = undefined;
    this.playbackRate = 1;
    this.clientIgnoringOnTheFly = 0;
    this.clientIgnoringExpiresAt = 0;
    this.serverIgnoringOnTheFly = 0;
    this.pendingLatencyCalculation = undefined;
    this.pingTracker.reset();
  }
}
