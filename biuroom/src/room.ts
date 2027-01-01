// SPDX-License-Identifier: AGPL-3.0-only
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";

const MAX_ADMINS = 3;
const MAX_MEMBERS = 50;
const MAX_PLAYLIST_ITEMS = 240;
const MAX_PLAYLIST_CHARS = 9960;
const MAX_CHAT_LENGTH = 150;
const MAX_CHAT_PER_WINDOW = 5;
const CHAT_RATE_WINDOW_MS = 5_000;
const MAX_USERNAME_LENGTH = 16;
const MAX_ROOM_LENGTH = 35;
const EMPTY_ROOM_GRACE_MS = 30_000;
const STATE_INTERVAL_MS = 5_000;
const SHARE_PAGE_BASE = "https://www.biumusic.xyz/share.html";
const MAX_INVITE_LENGTH = 64;
const PUBLIC_ORIGIN_PATTERN = /^wss?:\/\/[A-Za-z0-9._:[\]-]{1,190}$/i;

type SongRequestPolicy = "all" | "admin" | "host";

interface RoomPersisted {
  passwordHash: string | null;
  /** 加盐后的密码哈希：sha256(salt:clientHash)，旧房间可能为 null */
  passwordSalt: string | null;
  bans: string[];
  host: string | null;
  admins: string[];
  policy: SongRequestPolicy;
  playlist: string[];
  playlistIndex: number | null;
  position: number;
  paused: boolean;
  updatedAt: number;
  setBy: string | null;
  claimAt: number;
  playMode: number | null;
  rate: number | null;
  profiles: Record<string, string>;
  emptySince: number | null;
  /** 房间存活凭证：创建房间时生成，房间清空超时销毁后置空；同时用于分享链接鉴权 */
  inviteToken: string | null;
  /** 接入层传入的对外 WebSocket 地址（wss://host[:port]），用于生成分享链接 */
  publicOrigin: string | null;
}

interface ClientMeta {
  username: string;
  kind: "modern" | "legacy";
  loggedIn: boolean;
  joinedAt: number;
  room?: string;
  pos: number;
  file: { name: string; duration?: number; size?: number } | null;
  isReady: boolean | null;
  srvIgnore: number;
  clientIgnore: number;
  lastPingClientLatency?: number;
  lastProfileSig?: string;
  instanceId?: string;
}

function defaultRoom(): RoomPersisted {
  return {
    passwordHash: null,
    passwordSalt: null,
    bans: [],
    host: null,
    admins: [],
    policy: "admin",
    playlist: [],
    playlistIndex: null,
    position: 0,
    paused: true,
    updatedAt: Date.now(),
    setBy: null,
    claimAt: 0,
    playMode: null,
    rate: null,
    profiles: {},
    emptySince: null,
    inviteToken: null,
    publicOrigin: null,
  };
}

function randomToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function normalizePublicOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\/+$/, "");
  return PUBLIC_ORIGIN_PATTERN.test(trimmed) ? trimmed : null;
}

function originPort(origin: string): string {
  try {
    const url = new URL(origin);
    if (url.port) return url.port;
    return url.protocol === "wss:" || url.protocol === "https:" ? "443" : "80";
  } catch {
    return "443";
  }
}

function buildShareLinks(origin: string, roomKey: string, token: string) {
  const port = originPort(origin);
  const link = new URL(SHARE_PAGE_BASE);
  link.searchParams.set("type", "room");
  link.searchParams.set("host", origin);
  link.searchParams.set("port", port);
  link.searchParams.set("room", roomKey);
  link.searchParams.set("invite", token);
  const deepParams = new URLSearchParams({ host: origin, port, room: roomKey, invite: token });
  return { link: link.toString(), deepLink: `biu://room?${deepParams.toString()}` };
}

function defaultMeta(): ClientMeta {
  return {
    username: "",
    kind: "legacy",
    loggedIn: false,
    joinedAt: 0,
    pos: 0,
    file: null,
    isReady: null,
    srvIgnore: 0,
    clientIgnore: 0,
  };
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cleanStr(v: unknown, max = 200): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  return Array.from(s).slice(0, max).join("");
}

async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buf), b => b.toString(16).padStart(2, "0")).join("");
}

async function derivePasswordHash(clientHash: string, salt: string): Promise<string> {
  return sha256Hex(`${salt}:${clientHash}`);
}

async function passwordMatches(
  storedHash: string,
  salt: string | null,
  clientHash: string
): Promise<boolean> {
  if (salt) return (await derivePasswordHash(clientHash, salt)) === storedHash;
  return storedHash === clientHash;
}

function validHash(h: unknown): h is string {
  return typeof h === "string" && /^[0-9a-f]{64}$/.test(h);
}

function validFace(u: unknown): u is string {
  return typeof u === "string" && /^https?:\/\/\S+$/.test(u) && u.length <= 512;
}

function escapeField(v: string): string {
  return v
    .replace(/%/g, "%25")
    .replace(/&/g, "%26")
    .replace(/=/g, "%3D")
    .replace(/,/g, "%2C")
    .replace(/\+/g, "%2B")
    .replace(/\?/g, "%3F")
    .replace(/#/g, "%23");
}

function unescapeField(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return "";
  }
}

function playlistValid(files: string[]): boolean {
  if (files.length > MAX_PLAYLIST_ITEMS) return false;
  return files.reduce((sum, f) => sum + f.length, 0) <= MAX_PLAYLIST_CHARS;
}

export class SyncRoom extends DurableObject<Env> {
  private roomName = "";
  private lastSeenAt = new Map<WebSocket, number>();
  private chatRate = new Map<WebSocket, { start: number; count: number }>();
  private state: RoomPersisted = defaultRoom();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    try {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    } catch {
      // AutoResponse optional
    }
    this.ctx.blockConcurrencyWhile(async () => {
      const [stored, storedRoomName] = await Promise.all([
        this.ctx.storage.get<RoomPersisted>("room"),
        this.ctx.storage.get<string>("roomName"),
      ]);
      this.state = stored ? { ...defaultRoom(), ...stored } : defaultRoom();
      if (this.state.policy !== "all" && this.state.policy !== "admin" && this.state.policy !== "host") {
        this.state.policy = "admin";
      }
      if (storedRoomName) this.roomName = cleanStr(storedRoomName, MAX_ROOM_LENGTH);
    });
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected websocket", { status: 400 });
    }
    const url = new URL(request.url);
    const requestedRoom = cleanStr(url.searchParams.get("room"), MAX_ROOM_LENGTH);
    const nextRoom = requestedRoom && requestedRoom !== "room" ? requestedRoom : this.roomName || requestedRoom;
    if (nextRoom && nextRoom !== this.roomName) {
      this.roomName = nextRoom;
      await this.ctx.storage.put("roomName", nextRoom);
    }
    const origin = normalizePublicOrigin(url.searchParams.get("origin"));
    // 对外地址只认第一次接入的合法值，防止后续连接（或伪造 Host）覆盖已持久化的分享域名
    if (origin && !this.state.publicOrigin) {
      this.state.publicOrigin = origin;
      await this.saveState();
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.serializeAttachment(defaultMeta());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  private meta(ws: WebSocket): ClientMeta {
    return (ws.deserializeAttachment() as ClientMeta | null) ?? defaultMeta();
  }

  private saveMeta(ws: WebSocket, patch: Partial<ClientMeta>): ClientMeta {
    const next = { ...this.meta(ws), ...patch };
    ws.serializeAttachment(next);
    return next;
  }

  private async saveState(): Promise<void> {
    await this.ctx.storage.put("room", this.state);
  }

  private members(): { ws: WebSocket; meta: ClientMeta }[] {
    const list: { ws: WebSocket; meta: ClientMeta }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== 1) continue;
      const meta = this.meta(ws);
      if (meta.loggedIn && meta.username) list.push({ ws, meta });
    }
    return list.sort((a, b) => a.meta.joinedAt - b.meta.joinedAt);
  }

  private roomLabel(): string {
    if (this.roomName) return this.roomName;
    for (const { meta } of this.members()) {
      if (meta.room) return meta.room;
    }
    return "room";
  }

  private isRoomCreated(): boolean {
    return Boolean(this.state.inviteToken);
  }

  /** 清空房间状态（房间销毁或新建时调用），保留对外地址便于继续生成分享链接 */
  private destroyRoom(): void {
    const origin = this.state.publicOrigin;
    this.state = defaultRoom();
    this.state.publicOrigin = origin;
  }

  /** 空房超时后清空播放内容与角色，但保留密码/封禁/邀请凭证，避免房名被他人重建接管 */
  private clearRoomPlayback(): void {
    this.state = {
      ...defaultRoom(),
      passwordHash: this.state.passwordHash,
      passwordSalt: this.state.passwordSalt,
      bans: this.state.bans,
      inviteToken: this.state.inviteToken,
      publicOrigin: this.state.publicOrigin,
    };
  }

  /** 空房超过宽限期后判定为不存在：清空状态并返回 true */
  private expireEmptyRoomIfNeeded(now: number): boolean {
    if (!this.isRoomCreated()) return false;
    if (this.members().length > 0) return false;
    if (this.state.emptySince === null) return false;
    if (now - this.state.emptySince < EMPTY_ROOM_GRACE_MS) return false;
    const label = this.roomLabel();
    this.clearRoomPlayback();
    console.log(`[room] empty room expired, reset playback (${label})`);
    return true;
  }

  private sharePayload(): { shareLink?: string; shareDeepLink?: string } {
    const origin = this.state.publicOrigin;
    const token = this.state.inviteToken;
    if (!origin || !token) return {};
    const { link, deepLink } = buildShareLinks(origin, this.roomLabel(), token);
    return { shareLink: link, shareDeepLink: deepLink };
  }

  private send(ws: WebSocket, payload: unknown): void {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // ignore closed sockets
    }
  }

  private seenAt(ws: WebSocket): number {
    const t = this.lastSeenAt.get(ws);
    if (t !== undefined) return t;
    const now = Date.now();
    this.lastSeenAt.set(ws, now);
    return now;
  }

  private forceClose(ws: WebSocket, code: number, reason: string): void {
    this.lastSeenAt.delete(ws);
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
    const wsAny = ws as unknown as { terminate?: () => void };
    if (typeof wsAny.terminate === "function") {
      this.ctx.waitUntil(
        new Promise<void>(resolve => {
          setTimeout(() => {
            try {
              wsAny.terminate?.call(ws);
            } catch {
              // ignore
            }
            resolve();
          }, 250);
        })
      );
    }
  }

  private isHostName(name: string): boolean {
    return Boolean(this.state.host) && this.state.host === name;
  }

  private currentPlaylistFile(): string | null {
    const index = this.state.playlistIndex;
    if (index === null || index < 0 || index >= this.state.playlist.length) return null;
    return this.state.playlist[index] ?? null;
  }

  private canEditQueue(name: string): boolean {
    if (this.isHostName(name)) return true;
    if (this.state.policy === "all") return true;
    if (this.state.policy === "admin") return this.state.admins.includes(name);
    return false;
  }

  private isBanned(roomName: string, name: string): boolean {
    const low = name.toLowerCase();
    return this.state.bans.some(b => b.toLowerCase() === low);
  }

  private ensureHost(): void {
    const names = this.members().map(m => m.meta.username);
    this.state.admins = Array.from(new Set(this.state.admins)).filter(
      a => names.includes(a) && a !== this.state.host
    ).slice(0, MAX_ADMINS);

    if (!this.state.host || !names.includes(this.state.host)) {
      const nextAdmin = this.state.admins.find(a => names.includes(a));
      const next = nextAdmin ?? names[0] ?? null;
      if (next !== this.state.host) {
        console.log(`[room] host -> ${next} (${this.roomLabel()})`);
      }
      this.state.host = next;
      this.state.claimAt = Date.now();
    }
  }

  private legacyStateText(): string {
    const host = this.state.host;
    if (!host) return "";
    const admins = this.state.admins.map(escapeField).join(",");
    let text = `[[BIU]]S?h=${escapeField(host)}&a=${admins}&p=${this.state.policy}`;
    if (this.state.playMode) text += `&m=${this.state.playMode}`;
    if (this.state.rate) text += `&r=${this.state.rate}`;
    text += `&c=${this.state.claimAt || Date.now()}`;
    return text;
  }

  private profileEntries(): string[] {
    return Object.entries(this.state.profiles).map(
      ([n, f]) => `[[BIU]]U?n=${escapeField(n)}&f=${escapeField(f)}`
    );
  }

  private authPayload() {
    return {
      serverMode: 1,
      host: this.state.host,
      admins: this.state.admins,
      policy: this.state.policy,
      playMode: this.state.playMode,
      rate: this.state.rate,
      avatars: this.state.profiles,
      hasPassword: Boolean(this.state.passwordHash),
      bans: this.state.bans,
      ...this.sharePayload(),
    };
  }

  private sendAuthTo(ws: WebSocket, meta: ClientMeta, senderUsername?: string): void {
    if (this.meta(ws).kind === "modern") {
      this.send(ws, { Set: { biuRoom: this.authPayload() } });
      return;
    }
    if (!this.state.host) return;
    const sender = senderUsername || this.state.host;
    this.send(ws, { Chat: { username: sender, message: this.legacyStateText() } });

    if (Object.keys(this.state.profiles).length > 0) {
      const sig = JSON.stringify(this.state.profiles);
      if (meta.lastProfileSig !== sig) {
        const files = [...this.state.playlist, ...this.profileEntries()];
        if (playlistValid(files)) {
          this.saveMeta(ws, { lastProfileSig: sig });
          this.send(ws, {
            Set: { playlistChange: { user: this.state.host, files } },
          });
        }
      }
    }
  }

  private broadcastAuth(senderUsername?: string): void {
    for (const { ws, meta } of this.members()) {
      this.sendAuthTo(ws, meta, senderUsername);
    }
  }

  private getPosition(now = Date.now()): number {
    if (this.state.paused) return this.state.position;
    return this.state.position + Math.max(0, now - this.state.updatedAt) / 1000 * (this.state.rate ?? 1);
  }

  private setPlaybackRate(rate: number): void {
    if (rate === this.state.rate) return;
    const now = Date.now();
    this.state.position = this.getPosition(now);
    this.state.updatedAt = now;
    this.state.rate = rate;
  }

  private sendCurrentStateTo(ws: WebSocket): void {
    const now = Date.now();
    const position = this.getPosition(now);
    const ping: Record<string, unknown> = { latencyCalculation: now / 1000, serverRtt: 0 };
    this.send(ws, {
      State: {
        ping,
        playstate: {
          position,
          paused: this.state.paused,
          doSeek: true,
          setBy: this.state.setBy,
        },
      },
    });
  }

  private broadcastState(forced: boolean, doSeek = false): void {
    if (this.members().length === 0) return;
    const now = Date.now();
    const position = this.getPosition(now);
    this.state.position = position;
    this.state.updatedAt = now;

    for (const { ws, meta } of this.members()) {
      let srvIgnore = meta.srvIgnore;
      if (forced) srvIgnore += 1;
      if (!forced && srvIgnore > 0) continue;
      const clientIgnore = meta.clientIgnore;
      if (forced || srvIgnore !== meta.srvIgnore || clientIgnore > 0) {
        this.saveMeta(ws, { srvIgnore, clientIgnore: 0 });
      }
      const ping: Record<string, unknown> = { latencyCalculation: now / 1000, serverRtt: 0 };
      if (meta.lastPingClientLatency) {
        ping.clientLatencyCalculation = meta.lastPingClientLatency;
      }
      const state: Record<string, unknown> = {
        ping,
        playstate: {
          position,
          paused: this.state.paused,
          doSeek: doSeek || undefined,
          setBy: this.state.setBy,
        },
      };
      if (srvIgnore || clientIgnore) {
        const ignore: Record<string, number> = {};
        if (srvIgnore) ignore.server = srvIgnore;
        if (clientIgnore) ignore.client = clientIgnore;
        state.ignoringOnTheFly = ignore;
      }
      this.send(ws, { State: state });
    }
  }

  private async scheduleNext(): Promise<void> {
    const now = Date.now();
    const times: number[] = [];
    if (this.members().length > 0) times.push(now + STATE_INTERVAL_MS);
    if (this.members().length === 0 && this.isRoomCreated() && this.state.emptySince !== null) {
      times.push(this.state.emptySince + EMPTY_ROOM_GRACE_MS);
    }
    if (times.length === 0) {
      await this.ctx.storage.deleteAlarm();
    } else {
      await this.ctx.storage.setAlarm(Math.min(...times));
    }
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    for (const m of this.members()) {
      if (now - this.seenAt(m.ws) > 25_000) {
        console.log(`[room] idle timeout, dropping ${m.meta.username} (${this.roomLabel()})`);
        this.lastSeenAt.delete(m.ws);
        this.saveMeta(m.ws, { loggedIn: false });
        this.forceClose(m.ws, 1000, "heartbeat timeout");
      }
    }
    this.ensureHost();
    let changed = false;
    if (this.members().length === 0 && this.isRoomCreated()) {
      if (this.state.emptySince === null) {
        this.state.emptySince = now;
        changed = true;
      } else if (now - this.state.emptySince >= EMPTY_ROOM_GRACE_MS) {
        const label = this.roomLabel();
        this.clearRoomPlayback();
        console.log(`[room] empty room expired, reset playback (${label})`);
        changed = true;
      }
    }
    if (changed) await this.saveState();
    if (this.members().length > 0) {
      this.broadcastState(false, false);
    }
    await this.scheduleNext();
  }

  private async dropWithError(ws: WebSocket, message: string): Promise<void> {
    console.log(`[room] drop (${this.roomLabel()}): ${message}`);
    this.send(ws, { Error: { message } });
    this.lastSeenAt.delete(ws);
    this.saveMeta(ws, { loggedIn: false });
    this.forceClose(ws, 1000, message);
  }

  private findFreeUsername(base: string): string {
    const names = new Set(this.members().map(m => m.meta.username.toLowerCase()));
    const cleanBase = Array.from(base || "BiuUser").slice(0, MAX_USERNAME_LENGTH).join("");
    if (!names.has(cleanBase.toLowerCase())) return cleanBase;

    for (let suffixNumber = 1; ; suffixNumber += 1) {
      const suffix = suffixNumber === 1 ? "_" : `_${suffixNumber}`;
      const prefixLength = Math.max(1, MAX_USERNAME_LENGTH - Array.from(suffix).length);
      const candidate = Array.from(cleanBase).slice(0, prefixLength).join("") + suffix;
      if (!names.has(candidate.toLowerCase())) return candidate;
    }
  }

  private async handleHello(ws: WebSocket, hello: Record<string, unknown>): Promise<void> {
    if (this.meta(ws).loggedIn) return;
    const usernameRaw = cleanStr(hello.username, MAX_USERNAME_LENGTH);
    const version = cleanStr(hello.realversion ?? hello.version, 32) || "1.7.5";
    if (!usernameRaw || !version) {
      await this.dropWithError(ws, "握手参数不完整");
      return;
    }

    const biuInfo = isObj(hello.biu) ? hello.biu : null;
    const kind: "modern" | "legacy" = biuInfo ? "modern" : "legacy";
    const roomBlock = isObj(hello.room) ? hello.room : {};
    const helloRoomName = cleanStr(roomBlock.name, MAX_ROOM_LENGTH);
    const biuRoomName = biuInfo ? cleanStr(biuInfo.room, MAX_ROOM_LENGTH) : "";
    const preferredRoom = biuRoomName || helloRoomName;
    if (preferredRoom && preferredRoom !== "room" && (!this.roomName || this.roomName === "room")) {
      this.roomName = preferredRoom;
      await this.ctx.storage.put("roomName", preferredRoom);
    }

    const now = Date.now();
    if (this.expireEmptyRoomIfNeeded(now)) await this.saveState();

    // Bind to the URL/DO room; hello room must match target room in biu or default room.
    const reqUsername = usernameRaw;
    if (this.isBanned(this.roomLabel(), reqUsername)) {
      await this.dropWithError(ws, "你已被列入该房间黑名单，需房主移出黑名单后才能加入");
      return;
    }

    const inviteProvided = biuInfo ? cleanStr(biuInfo.invite, MAX_INVITE_LENGTH) : "";
    const allowCreate = !biuInfo || biuInfo.create !== false;
    if (!this.isRoomCreated()) {
      if (!allowCreate || inviteProvided) {
        await this.dropWithError(ws, "房间不存在");
        return;
      }
      this.destroyRoom();
      this.state.inviteToken = randomToken();
      console.log(`[room] created (${this.roomLabel()})`);
    }

    const inviteAuthorized = Boolean(
      inviteProvided && this.state.inviteToken && inviteProvided === this.state.inviteToken
    );
    if (inviteProvided && !inviteAuthorized) {
      await this.dropWithError(ws, "邀请链接已失效");
      return;
    }

    let passwordHashCandidate: string | null = null;
    if (kind === "modern" && biuInfo) {
      if (validHash(biuInfo.passwordHash)) passwordHashCandidate = biuInfo.passwordHash;
      else if (cleanStr(biuInfo.password, 128)) passwordHashCandidate = await sha256Hex(cleanStr(biuInfo.password, 128));
    } else {
      const pw = cleanStr(roomBlock.password, 128) || cleanStr(hello.password, 128);
      if (pw) passwordHashCandidate = await sha256Hex(pw);
    }

    const occupied = this.members().length > 0;
    if (!inviteAuthorized) {
      if (this.state.passwordHash) {
        if (!passwordHashCandidate) {
          await this.dropWithError(ws, "房间密码错误或缺少密码");
          return;
        }
        const matched = await passwordMatches(
          this.state.passwordHash,
          this.state.passwordSalt,
          passwordHashCandidate
        );
        if (!matched) {
          await this.dropWithError(ws, "房间密码错误或缺少密码");
          return;
        }
        if (!this.state.passwordSalt) {
          const salt = randomToken();
          this.state.passwordSalt = salt;
          this.state.passwordHash = await derivePasswordHash(passwordHashCandidate, salt);
        }
      } else if (!occupied && passwordHashCandidate) {
        const salt = randomToken();
        this.state.passwordSalt = salt;
        this.state.passwordHash = await derivePasswordHash(passwordHashCandidate, salt);
        console.log(`[room] password set on empty room (${this.roomLabel()})`);
      }
    }
    this.state.emptySince = null;

    const instanceId = biuInfo ? cleanStr(biuInfo.instanceId, 64) : "";
    for (const m of this.members()) {
      if (m.meta.username.toLowerCase() !== reqUsername.toLowerCase()) continue;
      const sameInstance = Boolean(instanceId) && m.meta.instanceId === instanceId;
      if (sameInstance) {
        console.log(`[room] replacing stale connection for ${reqUsername} (sameInstance=true)`);
        this.lastSeenAt.delete(m.ws);
        this.saveMeta(m.ws, { loggedIn: false });
        this.forceClose(m.ws, 1000, "replaced by reconnect");
      }
    }
    if (this.members().length >= MAX_MEMBERS) {
      await this.dropWithError(ws, "房间人数已满");
      return;
    }
    const assignedName = this.findFreeUsername(usernameRaw);
    this.saveMeta(ws, {
      username: assignedName,
      kind,
      instanceId: instanceId || undefined,
      loggedIn: true,
      joinedAt: Date.now(),
      room: this.roomName || preferredRoom || undefined,
      pos: 0,
      file: null,
      isReady: null,
      srvIgnore: 0,
      clientIgnore: 0,
    });

    const features: Record<string, unknown> = {
      isolateRooms: true,
      sharedPlaylists: true,
      chat: true,
      featureList: true,
      readiness: true,
      managedRooms: true,
      persistentRooms: false,
      uiMode: "GUI",
      maxChatMessageLength: MAX_CHAT_LENGTH,
      maxUsernameLength: MAX_USERNAME_LENGTH,
      maxRoomNameLength: MAX_ROOM_LENGTH,
      maxFilenameLength: 255,
      setOthersReadiness: true,
    };
    if (kind === "modern") features.biuRoomAuth = 1;

    this.send(ws, {
      Hello: {
        username: assignedName,
        room: { name: this.roomLabel() },
        version: "1.2.255",
        realversion: "BiuRoom-1.0",
        features,
        motd: "",
      },
    });

    const roomLabel = this.roomLabel();
    if (roomLabel && roomLabel !== "room") {
      for (const { ws: mWs } of this.members()) {
        this.send(mWs, { Set: { room: { name: roomLabel } } });
      }
    }

    console.log(`[room] join: ${assignedName} kind=${kind} room=${roomLabel}`);

    // Send current room snapshot to the newcomer.
    const senderForPl = this.state.setBy || this.state.host || null;
    this.send(ws, { Set: { playlistChange: { user: senderForPl, files: this.state.playlist } } });
    this.send(ws, { Set: { playlistIndex: { user: this.state.host, index: this.state.playlistIndex } } });

    for (const { ws: otherWs } of this.members()) {
      if (otherWs === ws) continue;
      this.send(otherWs, {
        Set: {
          user: {
            [assignedName]: { room: { name: this.roomLabel() }, event: { joined: true } },
          },
        },
      });
      this.send(otherWs, {
        Set: { ready: { username: assignedName, isReady: null, manuallyInitiated: false } },
      });
    }
    this.send(ws, {
      Set: { ready: { username: assignedName, isReady: null, manuallyInitiated: false } },
    });

    this.ensureHost();
    await this.saveState();
    this.broadcastAuth();
    this.sendList(ws);
    this.sendCurrentStateTo(ws);
    await this.scheduleNext();
  }

  private sendList(target?: WebSocket): void {
    const list: Record<string, Record<string, unknown>> = { [this.roomLabel()]: {} };
    for (const { meta } of this.members()) {
      list[this.roomLabel()][meta.username] = {
        position: meta.pos,
        file: meta.file ?? {},
        controller: this.canEditQueue(meta.username),
        isReady: meta.isReady,
        features: { sharedPlaylists: true, chat: true, uiMode: "GUI" },
      };
    }
    if (target) {
      this.send(target, { List: list });
    } else {
      for (const { ws } of this.members()) this.send(ws, { List: list });
    }
  }

  private handleUserBroadcastRemoved(ws: WebSocket, meta: ClientMeta): void {
    if (!meta.loggedIn || !meta.username) return;
    const leavingName = meta.username;
    this.saveMeta(ws, { loggedIn: false });
    console.log(`[room] leave: ${leavingName} room=${this.roomLabel()}`);
    for (const { ws: otherWs } of this.members()) {
      this.send(otherWs, {
        Set: {
          user: {
            [leavingName]: { room: { name: this.roomLabel() }, event: { left: true } },
          },
        },
      });
    }
    this.ensureHost();
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code || 1000, reason);
    } catch {
      // ignore
    }
    this.lastSeenAt.delete(ws);
    this.chatRate.delete(ws);
    const meta = this.meta(ws);
    if (meta.loggedIn) {
      this.handleUserBroadcastRemoved(ws, meta);
      this.state.admins = this.state.admins.filter(a => this.members().some(m => m.meta.username === a));
      if (this.members().length === 0) {
        this.state.host = null;
        this.state.admins = [];
        if (this.isRoomCreated() && this.state.emptySince === null) {
          this.state.emptySince = Date.now();
          console.log(`[room] empty, expires in ${EMPTY_ROOM_GRACE_MS}ms (${this.roomLabel()})`);
        }
      }
      await this.saveState();
      this.broadcastAuth();
      await this.scheduleNext();
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const meta = this.meta(ws);
    if (meta.loggedIn) {
      this.handleUserBroadcastRemoved(ws, meta);
      if (this.members().length === 0) {
        this.state.host = null;
        this.state.admins = [];
        if (this.isRoomCreated() && this.state.emptySince === null) {
          this.state.emptySince = Date.now();
        }
      }
      await this.saveState();
      this.broadcastAuth();
      await this.scheduleNext();
    }
  }

  private async handleSet(ws: WebSocket, meta: ClientMeta, set: Record<string, unknown>): Promise<void> {
    for (const [key, value] of Object.entries(set)) {
      if (!isObj(value)) continue;
      if (key === "playlistChange") {
        await this.handlePlaylistChange(ws, meta, value);
      } else if (key === "playlistIndex") {
        this.handlePlaylistIndex(ws, meta, value);
      } else if (key === "ready") {
        const ready = Boolean(value.isReady);
        const targetName = cleanStr(value.username, MAX_USERNAME_LENGTH) || meta.username;
        if (targetName === meta.username || this.isHostName(meta.username)) {
          for (const m of this.members()) {
            if (m.meta.username === targetName) this.saveMeta(m.ws, { isReady: ready });
          }
          for (const { ws: mWs } of this.members()) {
            this.send(mWs, {
              Set: {
                ready: {
                  username: targetName,
                  isReady: ready,
                  manuallyInitiated: value.manuallyInitiated !== false,
                  ...(targetName !== meta.username ? { setBy: meta.username } : {}),
                },
              },
            });
          }
        }
      } else if (key === "biuRoomCmd" && meta.kind === "modern") {
        await this.handleBiuCommand(ws, meta, value);
      }
    }
  }

  private parseParams(entry: string): URLSearchParams {
    const q = entry.includes("?") ? entry.slice(entry.indexOf("?") + 1) : "";
    return new URLSearchParams(q);
  }

  private applyLegacySFields(entry: string, allowRoles: boolean, allowSettings: boolean): boolean {
    let changed = false;
    const params = this.parseParams(entry);
    const p = (k: string) => unescapeField(params.get(k) ?? "");
    if (allowSettings) {
      const m = Number(p("m"));
      const r = Number(p("r"));
      if (m === 1 || m === 2 || m === 3 || m === 4) {
        if (this.state.playMode !== m) {
          this.state.playMode = m;
          changed = true;
        }
      }
      if (Number.isFinite(r) && r >= 0.5 && r <= 2) {
        if (this.state.rate !== r) {
          this.setPlaybackRate(r);
          changed = true;
        }
      }
    }
    if (allowRoles) {
      const policy = p("p");
      if (policy === "all" || policy === "admin" || policy === "host") {
        if (this.state.policy !== policy) {
          this.state.policy = policy;
          changed = true;
        }
      }
      const claimedH = p("h");
      const names = this.members().map(m => m.meta.username);
      const newHost = claimedH && names.includes(claimedH) ? claimedH : this.state.host;
      const aRaw = params.get("a") ?? "";
      const nextAdmins: string[] = [];
      if (aRaw) {
        for (const item of aRaw.split(",")) {
          const admin = unescapeField(item).trim();
          if (admin && names.includes(admin) && admin !== newHost && !nextAdmins.includes(admin)) {
            nextAdmins.push(admin);
          }
        }
      }
      const finalAdmins = nextAdmins.slice(0, MAX_ADMINS);
      if (this.state.host !== newHost || JSON.stringify(this.state.admins) !== JSON.stringify(finalAdmins)) {
        console.log(`[room] legacy roles: host ${this.state.host} -> ${newHost}, admins=${finalAdmins.join(",")}`);
        this.state.host = newHost;
        this.state.admins = finalAdmins;
        const c = Number(p("c"));
        this.state.claimAt = Number.isFinite(c) && c > 0 ? Math.round(c) : Date.now();
        changed = true;
      }
    }
    return changed;
  }

  private handleLegacySByMember(senderMeta: ClientMeta, senderWs: WebSocket, entry: string): boolean {
    const name = senderMeta.username;
    const params = this.parseParams(entry);
    const claimedH = unescapeField(params.get("h") ?? "").trim();
    if (name === this.state.host) {
      this.applyLegacySFields(entry, true, true);
      return true;
    }
    if (claimedH && claimedH === this.state.host) {
      return true;
    }
    this.sendAuthTo(senderWs, senderMeta);
    return false;
  }

  private broadcastLegacyApprovedS(senderName: string): void {
    const text = this.legacyStateText();
    for (const { ws, meta } of this.members()) {
      if (meta.kind === "legacy") {
        this.send(ws, { Chat: { username: senderName, message: text } });
      } else {
        this.send(ws, { Set: { biuRoom: this.authPayload() } });
      }
    }
  }

  private async handlePlaylistChange(
    ws: WebSocket,
    meta: ClientMeta,
    value: Record<string, unknown>
  ): Promise<void> {
    const rawFiles = Array.isArray(value.files) ? value.files.filter((f): f is string => typeof f === "string") : [];
    const cleanFiles: string[] = [];
    let profileChanged = false;

    for (const f of rawFiles) {
      if (f.startsWith("[[BIU]]U?")) {
        const params = this.parseParams(f);
        const n = unescapeField(params.get("n") ?? "").trim();
        const face = unescapeField(params.get("f") ?? "").trim();
        if (
          n &&
          n.toLowerCase() === meta.username.toLowerCase() &&
          validFace(face) &&
          this.state.profiles[meta.username] !== face
        ) {
          this.state.profiles[meta.username] = face;
          profileChanged = true;
        }
        continue;
      }
      if (f.startsWith("[[BIU]]")) {
        if (f.startsWith("[[BIU]]S") && meta.kind === "legacy") {
          const handled = this.handleLegacySByMember(meta, ws, f);
          if (handled) this.broadcastLegacyApprovedS(meta.username);
        }
        continue;
      }
      cleanFiles.push(f);
    }

    const name = meta.username;
    if (!this.canEditQueue(name) || !playlistValid(cleanFiles)) {
      this.send(ws, { Set: { playlistChange: { user: name, files: this.state.playlist } } });
      this.send(ws, { Set: { playlistIndex: { user: name, index: this.state.playlistIndex } } });
      if (profileChanged) {
        await this.saveState();
        this.broadcastAuth();
      }
      return;
    }

    const oldIndex = this.state.playlistIndex;
    const curFile = this.currentPlaylistFile();
    let newIndex = oldIndex;

    if (curFile !== null) {
      const idx = cleanFiles.indexOf(curFile);
      if (idx === -1) {
        if (!this.isHostName(name)) {
          console.log(`[room] admin ${name} tried to remove current track, rejected`);
          this.send(ws, { Set: { playlistChange: { user: name, files: this.state.playlist } } });
          this.send(ws, { Set: { playlistIndex: { user: name, index: oldIndex } } });
          return;
        }
        newIndex = null;
      } else {
        newIndex = idx;
      }
    }

    this.state.playlist = cleanFiles;
    this.state.playlistIndex = newIndex;
    await this.saveState();
    for (const { ws: mWs } of this.members()) {
      this.send(mWs, { Set: { playlistChange: { user: name, files: cleanFiles } } });
    }

    if (newIndex !== oldIndex) {
      for (const { ws: mWs } of this.members()) {
        this.send(mWs, { Set: { playlistIndex: { user: this.state.host, index: newIndex } } });
      }
    }
    if (profileChanged) {
      await this.saveState();
      this.broadcastAuth();
    }
  }

  private handlePlaylistIndex(ws: WebSocket, meta: ClientMeta, value: Record<string, unknown>): void {
    const index = typeof value.index === "number" && Number.isInteger(value.index) ? value.index : null;
    const name = meta.username;
    if (!this.isHostName(name)) {
      this.send(ws, { Set: { playlistIndex: { user: name, index: this.state.playlistIndex } } });
      return;
    }

    const oldIndex = this.state.playlistIndex;
    const oldFile = this.currentPlaylistFile();
    const newFile =
      index !== null && index >= 0 && index < this.state.playlist.length ? this.state.playlist[index] : null;
    // 同一首曲目仅索引变化（重复上报或队列增删导致索引平移）时保留房间时间线，避免把刚开播的进度拉回 0
    if (oldFile !== null && newFile !== null && oldFile === newFile) {
      if (oldIndex !== index) {
        this.state.playlistIndex = index;
        void this.saveState();
        for (const { ws: mWs } of this.members()) {
          this.send(mWs, { Set: { playlistIndex: { user: name, index } } });
        }
      }
      return;
    }

    this.state.playlistIndex = index;
    this.state.position = 0;
    this.state.paused = false;
    this.state.updatedAt = Date.now();
    this.state.setBy = name;
    void this.saveState();
    for (const { ws: mWs } of this.members()) {
      this.send(mWs, { Set: { playlistIndex: { user: name, index } } });
    }
    this.broadcastState(true, true);
  }

  private async handleBiuCommand(
    ws: WebSocket,
    meta: ClientMeta,
    cmd: Record<string, unknown>
  ): Promise<void> {
    const action = cleanStr(cmd.action, 32);
    const name = meta.username;
    const isHost = this.isHostName(name);
    const members = this.members();
    const names = members.map(m => m.meta.username);

    if (action === "query") {
      this.sendAuthTo(ws, meta);
      return;
    }
    if (action === "profile") {
      const face = cmd.face;
      if (validFace(face) && this.state.profiles[name] !== face) {
        this.state.profiles[name] = face;
        await this.saveState();
        this.broadcastAuth();
      }
      return;
    }
    if (action === "settings") {
      if (!isHost) {
        this.sendAuthTo(ws, meta);
        return;
      }
      const pm = cmd.playMode;
      const rt = cmd.rate;
      const policy = cleanStr(cmd.policy, 16);
      let changed = false;
      if (pm === 1 || pm === 2 || pm === 3 || pm === 4) {
        this.state.playMode = pm;
        changed = true;
      }
      if (typeof rt === "number" && rt >= 0.5 && rt <= 2) {
        this.setPlaybackRate(rt);
        changed = true;
      }
      if (policy === "all" || policy === "admin" || policy === "host") {
        if (this.state.policy !== policy) {
          this.state.policy = policy;
          changed = true;
        }
      }
      if (changed) {
        await this.saveState();
        this.broadcastAuth();
      }
      return;
    }

    if (action === "kick") {
      const target = typeof cmd.target === "string" ? cmd.target : "";
      if (isHost) {
        if (!target || target === name || target === this.state.host || !names.includes(target)) {
          this.sendAuthTo(ws, meta);
          return;
        }
      } else {
        const targetIsAdmin = this.state.admins.includes(target);
        const okAdminKick =
          this.state.admins.includes(name) &&
          names.includes(target) &&
          target !== name &&
          target !== this.state.host &&
          !targetIsAdmin;
        if (!okAdminKick) {
          this.sendAuthTo(ws, meta);
          return;
        }
      }

      const targetEntry = members.find(m => m.meta.username === target);
      this.state.admins = this.state.admins.filter(a => a !== target);
      if (!this.isBanned(this.roomLabel(), target)) this.state.bans.push(target);
      await this.saveState();
      console.log(`[room] kick+ban: ${target} by ${name} (${this.roomLabel()})`);

      if (targetEntry) {
        this.saveMeta(targetEntry.ws, { loggedIn: false });
        this.send(targetEntry.ws, {
          Error: {
            message: isHost ? "你已被房主移出房间并列入黑名单" : "你已被管理员移出房间并列入黑名单",
          },
        });
        this.forceClose(targetEntry.ws, 1000, "kicked");
      }
      this.ensureHost();
      await this.saveState();
      this.broadcastAuth();
      await this.scheduleNext();
      return;
    }

    if (["grant", "revoke", "transfer", "password", "unban"].includes(action)) {
      if (!isHost) {
        this.sendAuthTo(ws, meta);
        return;
      }

      if (action === "password") {
        const pw = cleanStr(cmd.password, 128);
        if (pw) {
          const salt = randomToken();
          this.state.passwordSalt = salt;
          this.state.passwordHash = await derivePasswordHash(await sha256Hex(pw), salt);
        } else {
          this.state.passwordSalt = null;
          this.state.passwordHash = null;
        }
        this.state.inviteToken = randomToken();
        await this.saveState();
        this.broadcastAuth();
        this.sendRoomSystemChat(pw ? "房间密码已由房主更新" : "房间密码已由房主取消");
        return;
      }
      if (action === "unban") {
        const target = typeof cmd.target === "string" ? cmd.target : "";
        const low = target.toLowerCase();
        this.state.bans = this.state.bans.filter(b => b.toLowerCase() !== low);
        await this.saveState();
        console.log(`[room] unban: ${target} by ${name}`);
        this.broadcastAuth();
        return;
      }

      const target = typeof cmd.target === "string" ? cmd.target : "";
      if (!target || !names.includes(target)) {
        this.sendAuthTo(ws, meta);
        return;
      }

      if (action === "grant") {
        if (target !== this.state.host && !this.state.admins.includes(target) && this.state.admins.length < MAX_ADMINS) {
          this.state.admins.push(target);
          await this.saveState();
          this.broadcastAuth(name);
        }
      } else if (action === "revoke") {
        this.state.admins = this.state.admins.filter(a => a !== target);
        await this.saveState();
        this.broadcastAuth(name);
      } else if (action === "transfer") {
        if (target !== name) {
          this.state.host = target;
          this.state.admins = this.state.admins.filter(a => a !== target);
          this.state.claimAt = Date.now();
          await this.saveState();
          this.broadcastAuth(name);
        }
      }
    }
  }

  private sendRoomSystemChat(text: string): void {
    for (const { ws } of this.members()) {
      this.send(ws, { Chat: { username: "Biu", message: text } });
    }
  }

  private handleChat(ws: WebSocket, meta: ClientMeta, value: unknown): void {
    let text = "";
    if (typeof value === "string") text = value;
    else if (isObj(value) && typeof value.message === "string") text = value.message;
    text = Array.from(text).slice(0, MAX_CHAT_LENGTH).join("");
    if (!text) return;

    if (text.startsWith("[[BIU]]")) {
      if (meta.kind !== "legacy") return;
      const rest = text.slice(7);
      const kind = rest[0];
      if (kind === "Q") {
        this.sendAuthTo(ws, meta);
      } else if (kind === "S") {
        const handled = this.handleLegacySByMember(meta, ws, text);
        if (handled) this.broadcastLegacyApprovedS(meta.username);
      } else if (kind === "T" || kind === "G" || kind === "R") {
        const params = this.parseParams(text);
        const target = unescapeField(params.get("t") ?? "");
        if (this.isHostName(meta.username) && target) {
          const actionMap: Record<string, string> = { T: "transfer", G: "grant", R: "revoke" };
          void this.handleBiuCommandFromLegacy(ws, meta, actionMap[kind], target);
        } else {
          this.sendAuthTo(ws, meta);
        }
      } else {
        this.sendAuthTo(ws, meta);
      }
      return;
    }

    const now = Date.now();
    const rate = this.chatRate.get(ws);
    if (!rate || now - rate.start > CHAT_RATE_WINDOW_MS) {
      this.chatRate.set(ws, { start: now, count: 1 });
    } else {
      rate.count += 1;
      if (rate.count > MAX_CHAT_PER_WINDOW) return;
    }

    for (const { ws: mWs } of this.members()) {
      this.send(mWs, { Chat: { username: meta.username, message: text } });
    }
  }

  private async handleBiuCommandFromLegacy(
    ws: WebSocket,
    meta: ClientMeta,
    action: string,
    target: string
  ): Promise<void> {
    const cmd = { action, target };
    // Reuse modern role logic but keep meta.kind unchanged by calling internal helpers through a wrapper copy.
    const fakeMeta = { ...meta, kind: "modern" as const };
    await this.handleBiuCommand(ws, fakeMeta, cmd);
  }

  private handleState(ws: WebSocket, meta: ClientMeta, state: Record<string, unknown>): void {
    if (isObj(state.ignoringOnTheFly)) {
      const ignore = state.ignoringOnTheFly;
      const patch: Partial<ClientMeta> = {};
      const serverIgnore = ignore.server;
      if (typeof serverIgnore === "number" && serverIgnore === meta.srvIgnore) {
        patch.srvIgnore = 0;
      }
      const clientIgnore = ignore.client;
      if (typeof clientIgnore === "number" && Number.isInteger(clientIgnore) && clientIgnore >= 0) {
        patch.clientIgnore = clientIgnore;
      }
      if (Object.keys(patch).length > 0) this.saveMeta(ws, patch);
    }
    if (isObj(state.ping)) {
      const cl = state.ping.clientLatencyCalculation;
      if (typeof cl === "number") this.saveMeta(ws, { lastPingClientLatency: cl });
    }

    const isHost = this.isHostName(meta.username);
    if (!isHost) {
      if (isObj(state.playstate) && typeof state.playstate.position === "number") {
        this.saveMeta(ws, { pos: Math.max(0, state.playstate.position) });
      }
      return;
    }

    if (!isObj(state.playstate)) return;
    const position = typeof state.playstate.position === "number" ? state.playstate.position : null;
    const paused = typeof state.playstate.paused === "boolean" ? state.playstate.paused : null;
    const doSeek = Boolean(state.playstate.doSeek);
    if (paused === null) return;

    const pauseChanged = this.state.paused !== paused;
    const currentPos = this.getPosition();
    if (!pauseChanged && !doSeek) {
      // Periodic host progress sync updates timeline anchor without forcing jumps.
      if (position !== null && Math.abs(position - currentPos) < 10) {
        this.state.position = position;
        this.state.updatedAt = Date.now();
        this.state.paused = paused;
      }
      return;
    }

    this.state.position = position !== null ? Math.max(0, position) : currentPos;
    this.state.paused = paused;
    this.state.updatedAt = Date.now();
    this.state.setBy = meta.username;
    void this.saveState();
    this.broadcastState(true, doSeek || pauseChanged);
  }

  private async dispatchMessage(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    if ("Hello" in msg && isObj(msg.Hello)) {
      await this.handleHello(ws, msg.Hello);
      return;
    }
    const meta = this.meta(ws);
    if (!meta.loggedIn) return;

    if ("Set" in msg && isObj(msg.Set)) {
      await this.handleSet(ws, meta, msg.Set);
    } else if ("List" in msg) {
      this.sendList(ws);
    } else if ("State" in msg && isObj(msg.State)) {
      this.handleState(ws, meta, msg.State);
    } else if ("Chat" in msg) {
      this.handleChat(ws, meta, msg.Chat);
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.lastSeenAt.set(ws, Date.now());
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (isObj(parsed)) await this.dispatchMessage(ws, parsed);
      } catch {
        // ignore malformed lines
      }
    }
  }
}
