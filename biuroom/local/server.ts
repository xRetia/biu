// SPDX-License-Identifier: AGPL-3.0-only
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { SyncRoom } from "../src/room";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_LOCAL_ROOMS = 200;
const MAX_LOCAL_CONNECTIONS = 500;
const CONNECT_RATE_LIMIT = 30;
const CONNECT_RATE_WINDOW_MS = 60_000;
const ALLOWED_HOSTS = (process.env.BIUROOM_ALLOWED_HOSTS || "")
  .split(",")
  .map(item => item.trim().toLowerCase())
  .filter(Boolean);
const connectAttempts = new Map<string, { count: number; resetAt: number }>();
let activeConnections = 0;

function allowConnection(ip: string): boolean {
  const now = Date.now();
  const entry = connectAttempts.get(ip);
  if (!entry || entry.resetAt <= now) {
    connectAttempts.set(ip, { count: 1, resetAt: now + CONNECT_RATE_WINDOW_MS });
    if (connectAttempts.size > 10_000) {
      for (const [key, value] of connectAttempts) {
        if (value.resetAt <= now) connectAttempts.delete(key);
      }
    }
    return true;
  }
  if (entry.count >= CONNECT_RATE_LIMIT) return false;
  entry.count += 1;
  return true;
}

function parseArgs() {
  const args = process.argv.slice(2);
  let port = Number(process.env.PORT || 8799);
  let dataDir = process.env.DATA_DIR || path.join(process.cwd(), "data");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && args[i + 1]) port = Number(args[++i]);
    else if (args[i] === "--data" && args[i + 1]) dataDir = args[++i];
  }
  return { port, dataDir };
}

const { port: PORT, dataDir: DATA_DIR } = parseArgs();

type Listener = (event: any) => void;

class LocalWs {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 1;
  private listeners = new Map<string, Set<Listener>>();
  private attachment: unknown = null;
  private peer: LocalWs | null = null;
  private raw: RawConn | null = null;

  constructor(opts?: { raw?: RawConn }) {
    this.raw = opts?.raw ?? null;
  }

  addEventListener(type: string, fn: Listener): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, event: any): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch (error) {
        console.error("[biuroom] ws listener error", error);
      }
    }
  }

  send(data: string | ArrayBuffer | Uint8Array): void {
    if (this.readyState !== 1) return;
    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (this.peer) {
      if (this.peer.readyState === 1) this.peer.emit("message", { data: text });
      return;
    }
    this.raw?.sendText(text);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const peer = this.peer;
    if (peer && peer.readyState < 2) {
      peer.readyState = 3;
      peer.emit("close", { code, reason });
    }
    this.raw?.close(code, reason);
    this.emit("close", { code, reason });
  }

  terminate(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    const peer = this.peer;
    if (peer && peer.readyState < 2) {
      peer.readyState = 3;
      peer.emit("close", { code: 1006, reason: "" });
    }
    this.raw?.destroy();
    this.emit("close", { code: 1006, reason: "" });
  }

  serializeAttachment(value: unknown): void {
    this.attachment = value === undefined ? null : JSON.parse(JSON.stringify(value));
  }

  deserializeAttachment(): unknown {
    return this.attachment === null ? null : JSON.parse(JSON.stringify(this.attachment));
  }
}

class LocalWebSocketPair {
  constructor() {
    const a = new LocalWs();
    const b = new LocalWs();
    (a as any).peer = b;
    (b as any).peer = a;
    return [a, b];
  }
}

class LocalResponse {
  body: unknown;
  status: number;
  headers: unknown;
  webSocket: LocalWs | null;

  constructor(body: unknown = null, init: any = {}) {
    this.body = body;
    this.status = init?.status ?? 200;
    this.headers = init?.headers ?? {};
    this.webSocket = init?.webSocket ?? null;
  }

  static json(data: unknown, init: any = {}): LocalResponse {
    return new LocalResponse(JSON.stringify(data), {
      status: init?.status ?? 200,
      headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    });
  }
}

class LocalWebSocketRequestResponsePair {
  constructor(
    public request: string,
    public response: string,
  ) {}
}

(globalThis as any).WebSocketPair = LocalWebSocketPair;
(globalThis as any).Response = LocalResponse;
(globalThis as any).WebSocketRequestResponsePair = LocalWebSocketRequestResponsePair;

class RawConn {
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private closed = false;
  onText: (text: string) => void = () => {};
  onClose: (code: number, reason: string) => void = () => {};

  constructor(private socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.finish(1006, ""));
    socket.on("error", () => this.finish(1006, ""));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  feed(chunk: Buffer): void {
    this.onData(chunk);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let length = b1 & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        length = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      if (length > MAX_FRAME_BYTES) {
        this.close(1009, "frame too large");
        return;
      }
      const maskOffset = offset;
      if (masked) offset += 4;
      if (this.buffer.length < offset + length) return;
      let payload = this.buffer.subarray(offset, offset + length);
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4);
        const unmasked = Buffer.allocUnsafe(length);
        for (let i = 0; i < length; i++) unmasked[i] = payload[i] ^ mask[i & 3];
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }
      this.buffer = this.buffer.subarray(offset + length);

      if (opcode === 0x8) {
        let code = 1000;
        let reason = "";
        if (payload.length >= 2) {
          code = payload.readUInt16BE(0);
          reason = payload.subarray(2).toString("utf8");
        }
        this.sendClose(code, reason);
        this.finish(code, reason);
        return;
      }
      if (opcode === 0x9) {
        this.sendFrame(0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2 || opcode === 0x0) {
        if (opcode !== 0x0) this.fragments = [];
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          this.fragments = [];
          this.onText(full.toString("utf8"));
        }
      }
    }
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.socket.destroyed) return;
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.from([0x80 | opcode, length]);
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch {
      // ignore broken pipe
    }
  }

  sendText(text: string): void {
    if (this.closed) return;
    this.sendFrame(0x1, Buffer.from(text, "utf8"));
  }

  private sendClose(code: number, reason: string): void {
    const reasonBuf = Buffer.from(reason || "", "utf8");
    const payload = Buffer.alloc(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendFrame(0x8, payload);
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.sendClose(code, reason);
    try {
      this.socket.end();
    } catch {
      // ignore
    }
    this.finish(code, reason);
  }

  destroy(): void {
    if (this.closed) return;
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
    this.finish(1006, "");
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose(code, reason);
  }
}

function sha256Hex(input: string): string {
  return crypto.createHash("sha256").update(input).digest("hex");
}

class RoomCtx {
  private sockets: LocalWs[] = [];
  private filePath: string;
  private alarmTimer: ReturnType<typeof setTimeout> | null = null;
  private putChain: Promise<void> = Promise.resolve();
  private tmpSeq = 0;
  lastActivity = Date.now();
  readyPromise: Promise<void> = Promise.resolve();
  room!: SyncRoom;

  constructor(roomName: string) {
    this.filePath = path.join(DATA_DIR, "rooms", `${sha256Hex(roomName)}.json`);
  }

  get socketCount(): number {
    return this.sockets.length;
  }

  acceptWebSocket(ws: LocalWs): void {
    this.sockets.push(ws);
    this.lastActivity = Date.now();
    let chain: Promise<unknown> = Promise.resolve();
    ws.addEventListener("message", (event: any) => {
      this.lastActivity = Date.now();
      chain = chain
        .then(() => this.room.webSocketMessage(ws as any, event.data))
        .catch(error => console.error("[biuroom] message error", error));
    });
    ws.addEventListener("close", (event: any) => {
      this.lastActivity = Date.now();
      this.sockets = this.sockets.filter(item => item !== ws);
      chain = chain
        .then(() => this.room.webSocketClose(ws as any, event?.code ?? 1000, event?.reason ?? ""))
        .catch(error => console.error("[biuroom] close error", error));
    });
    ws.addEventListener("error", () => {
      void Promise.resolve(this.room.webSocketError(ws as any)).catch(error =>
        console.error("[biuroom] socket error", error)
      );
    });
  }

  getWebSockets(): LocalWs[] {
    return [...this.sockets];
  }

  waitUntil(promise: Promise<unknown>): void {
    void Promise.resolve(promise).catch(error => console.error("[biuroom] waitUntil error", error));
  }

  blockConcurrencyWhile(fn: () => Promise<void>): void {
    this.readyPromise = Promise.resolve().then(fn);
  }

  setWebSocketAutoResponse(_pair: unknown): void {
    // 心跳由本地 Node 直接回 ping/pong，无需额外配置
  }

  storage = {
    get: async <T>(key: string): Promise<T | undefined> => {
      try {
        const text = await fs.promises.readFile(this.filePath, "utf8");
        const parsed = JSON.parse(text) as Record<string, unknown>;
        return parsed[key] as T | undefined;
      } catch (error: any) {
        if (error?.code === "ENOENT") return undefined;
        console.error("[biuroom] storage read error", error);
        return undefined;
      }
    },
    put: async (key: string, value: unknown): Promise<void> => {
      this.putChain = this.putChain
        .then(async () => {
          await fs.promises.mkdir(path.dirname(this.filePath), { recursive: true });
          let current: Record<string, unknown> = {};
          try {
            current = JSON.parse(await fs.promises.readFile(this.filePath, "utf8"));
          } catch {
            current = {};
          }
          current[key] = value;
          const tmp = `${this.filePath}.${process.pid}.${++this.tmpSeq}.tmp`;
          await fs.promises.writeFile(tmp, JSON.stringify(current), "utf8");
          await fs.promises.rename(tmp, this.filePath);
        })
        .catch(error => console.error("[biuroom] storage write error", error));
      return this.putChain;
    },
    setAlarm: async (timestamp: number): Promise<void> => {
      this.clearAlarm();
      const delay = Math.max(0, timestamp - Date.now());
      this.alarmTimer = setTimeout(() => {
        this.alarmTimer = null;
        void Promise.resolve(this.room.alarm()).catch(error => console.error("[biuroom] alarm error", error));
      }, delay);
    },
    deleteAlarm: async (): Promise<void> => {
      this.clearAlarm();
    },
  };

  private clearAlarm(): void {
    if (this.alarmTimer) {
      clearTimeout(this.alarmTimer);
      this.alarmTimer = null;
    }
  }
}

interface RoomEntry {
  ctx: RoomCtx;
  room: SyncRoom;
}

const rooms = new Map<string, RoomEntry>();

function getRoom(roomName: string): RoomEntry | null {
  let entry = rooms.get(roomName);
  if (entry) return entry;
  if (rooms.size >= MAX_LOCAL_ROOMS) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [key, item] of rooms) {
      if (item.ctx.socketCount > 0) continue;
      if (item.ctx.lastActivity < oldestTime) {
        oldestTime = item.ctx.lastActivity;
        oldestKey = key;
      }
    }
    if (!oldestKey) return null;
    rooms.delete(oldestKey);
  }
  const ctx = new RoomCtx(roomName);
  const room = new SyncRoom(ctx as any, {} as any);
  ctx.room = room;
  entry = { ctx, room };
  rooms.set(roomName, entry);
  return entry;
}

function extractRoomName(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as { Hello?: { room?: { name?: string } } };
      const hello = parsed.Hello;
      if (hello && typeof hello === "object") {
        const roomName = hello.room?.name;
        if (typeof roomName === "string" && roomName.trim()) return roomName.trim().slice(0, 35);
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

async function handleClient(raw: RawConn, head: Buffer | undefined, publicOrigin: string): Promise<void> {
  const inbox: string[] = [];
  const firstText = await new Promise<string | null>(resolve => {
    let settled = false;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), 10_000);
    raw.onText = text => {
      if (!settled) finish(text);
      else inbox.push(text);
    };
    raw.onClose = () => finish(null);
    if (head && head.length) raw.feed(head);
  });
  if (firstText === null) {
    console.log("[biuroom] drop: hello timeout");
    raw.close(1000, "hello timeout");
    return;
  }
  const roomName = extractRoomName(firstText);
  if (!roomName) {
    console.log("[biuroom] drop: bad hello", firstText.slice(0, 120));
    raw.close(1000, "bad hello");
    return;
  }

  const entry = getRoom(roomName);
  if (!entry) {
    console.log("[biuroom] drop: room limit reached");
    raw.close(1013, "server busy");
    return;
  }
  await entry.ctx.readyPromise;
  const response = (await entry.room.fetch(
    new Request(
      `https://room.internal/connect?room=${encodeURIComponent(roomName)}&origin=${encodeURIComponent(publicOrigin)}`,
      {
        headers: { Upgrade: "websocket" },
      }
    )
  )) as unknown as LocalResponse;
  const client = response.webSocket;
  if (!client) {
    console.log("[biuroom] drop: room unavailable", roomName, response.status);
    raw.close(1011, "room unavailable");
    return;
  }
  console.log(`[biuroom] session opened room=${roomName} inbox=${inbox.length}`);

  client.addEventListener("message", (event: any) => {
    raw.sendText(typeof event.data === "string" ? event.data : String(event.data));
  });
  client.addEventListener("close", (event: any) => {
    raw.close(event?.code ?? 1000, event?.reason ?? "");
  });

  client.send(firstText);
  for (const frame of inbox.splice(0)) client.send(frame);

  raw.onText = text => {
    if (client.readyState === 1) client.send(text);
  };
  raw.onClose = (code, reason) => {
    if (client.readyState < 2) client.close(code || 1000, reason);
  };
  if (raw.isClosed) client.close(1006, "");
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", "http://localhost");
  if (url.pathname === "/health") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "biu-room-sync", v: 4, runtime: "node-local" }));
    return;
  }
  res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
  res.end("biu-room-sync websocket endpoint\n");
});

function isTrustedHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase();
  if (!/^[A-Za-z0-9._:[\]-]{1,190}$/.test(host)) return false;
  const name = host.startsWith("[") ? host.slice(1, host.indexOf("]")) : host.split(":")[0];
  if (!name) return false;
  if (name === "localhost" || name === "127.0.0.1" || name === "::1") return true;
  if (net.isIP(name) !== 0) return true;
  return ALLOWED_HOSTS.includes(host) || ALLOWED_HOSTS.includes(name);
}

function publicOriginFromRequest(req: http.IncomingMessage): string {
  const configured = (process.env.PUBLIC_ORIGIN || process.env.BIUROOM_PUBLIC_ORIGIN || "").trim().replace(/\/+$/, "");
  if (/^wss?:\/\/[A-Za-z0-9._:[\]-]{1,190}$/i.test(configured)) return configured;
  const rawHost = String(req.headers.host || "").trim();
  // 只信任回环/内网 IP 字面量或 BIUROOM_ALLOWED_HOSTS 白名单里的域名，防止 Host 头把分享链接投毒到外部域名
  const host = isTrustedHost(rawHost) ? rawHost : `127.0.0.1:${PORT}`;
  const forwardedProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const secure = ALLOWED_HOSTS.length > 0 && (forwardedProto === "https" || forwardedProto === "wss");
  return `${secure ? "wss" : "ws"}://${host}`;
}

server.on("upgrade", (req, socket, head) => {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key) {
    socket.destroy();
    return;
  }
  const remoteIp = String(req.socket.remoteAddress || "unknown");
  if (!allowConnection(remoteIp) || activeConnections >= MAX_LOCAL_CONNECTIONS) {
    socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    return;
  }
  activeConnections += 1;
  socket.once("close", () => {
    activeConnections = Math.max(0, activeConnections - 1);
  });
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  socket.write(
    ["HTTP/1.1 101 Switching Protocols", "Upgrade: websocket", "Connection: Upgrade", `Sec-WebSocket-Accept: ${accept}`, "", ""].join("\r\n")
  );
  const raw = new RawConn(socket as net.Socket);
  const origin = publicOriginFromRequest(req);
  void handleClient(raw, head, origin).catch(error => {
    console.error("[biuroom] session error", error);
    raw.close(1011, "session error");
  });
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[biuroom] node-local listening on :${PORT} (data: ${DATA_DIR})`);
});

function shutdown(): void {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
