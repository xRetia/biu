import { ipcMain } from "electron";
import net from "node:net";

import type { IpcHandlerProps } from "./types";

import { channel } from "./channel";

const CONNECT_TIMEOUT = 10_000;
/** 写入超时：网络异常时断开连接，避免消息一直积压 */
const WRITE_TIMEOUT = 5_000;
/** 后台心跳：窗口被后台节流导致渲染进程定时器停摆时，由主进程补发 State 保持连接 */
const HEARTBEAT_IDLE = 4_000;
const HEARTBEAT_TICK = 500;

interface HeartbeatState {
  /** 最近一次收到的服务端 State 播放状态（position, paused, 收到时间） */
  playback?: { position: number; paused: boolean; receivedAt: number };
  /** 服务端要求回传的 ignoringOnTheFly.server 计数 */
  serverIgnore?: number;
  lastOutgoing?: number;
}

interface SyncplayConnection {
  socket: net.Socket;
  buffer: Buffer;
  heartbeat: HeartbeatState;
  heartbeatTimer: NodeJS.Timeout;
  writeTimer?: NodeJS.Timeout;
  closed: boolean;
}

let handlerProps: IpcHandlerProps | null = null;
let connection: SyncplayConnection | null = null;

function sendToMain(kind: "message" | "closed", payload: string) {
  const win = handlerProps?.getMainWindow();
  if (!win || win.isDestroyed()) return;
  win.webContents.send(kind === "message" ? channel.syncplay.message : channel.syncplay.closed, payload);
}

function cleanupConnection(entry: SyncplayConnection) {
  entry.closed = true;
  clearInterval(entry.heartbeatTimer);
  if (entry.writeTimer) {
    clearTimeout(entry.writeTimer);
    entry.writeTimer = undefined;
  }
  entry.socket.removeAllListeners();
  // 主动销毁时避免未监听的 error 事件冒成未捕获异常
  entry.socket.on("error", () => {});
  entry.socket.destroy();
}

/** 主动断开：静默关闭，不向渲染进程发送 closed 事件 */
function disconnectCurrent() {
  const entry = connection;
  if (!entry) return;
  connection = null;
  cleanupConnection(entry);
}

function emitClosed(entry: SyncplayConnection, reason: string) {
  if (entry.closed) return;
  cleanupConnection(entry);
  if (connection === entry) connection = null;
  sendToMain("closed", reason);
}

/** 从服务端广播的 State 中提取房间播放进度，供后台心跳按时间线补发 State */
function updateHeartbeatPlayback(heartbeat: HeartbeatState, line: string) {
  if (!line.includes('"State"')) return;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return;
  }
  const state = (
    value as {
      State?: { playstate?: { position?: unknown; paused?: unknown }; ignoringOnTheFly?: { server?: unknown } };
    }
  ).State;
  const position = state?.playstate?.position;
  const paused = state?.playstate?.paused;
  const serverIgnore = state?.ignoringOnTheFly?.server;
  if (typeof position === "number" && Number.isFinite(position) && typeof paused === "boolean") {
    heartbeat.playback = { position, paused, receivedAt: Date.now() };
  }
  heartbeat.serverIgnore = typeof serverIgnore === "number" && Number.isFinite(serverIgnore) ? serverIgnore : undefined;
}

function writeLine(entry: SyncplayConnection, line: string) {
  if (entry.closed || entry.socket.destroyed) return;
  if (entry.writeTimer) clearTimeout(entry.writeTimer);
  entry.writeTimer = setTimeout(() => {
    entry.writeTimer = undefined;
    if (!entry.closed && entry.socket.writableLength > 0) {
      emitClosed(entry, "连接已断开");
    }
  }, WRITE_TIMEOUT);
  entry.writeTimer.unref?.();
  entry.socket.write(`${line}\r\n`, error => {
    if (entry.writeTimer) {
      clearTimeout(entry.writeTimer);
      entry.writeTimer = undefined;
    }
    if (error) emitClosed(entry, `读取连接失败: ${error.message}`);
  });
}

function sendHeartbeat(entry: SyncplayConnection) {
  if (entry.closed || entry.socket.destroyed) return;
  const now = Date.now();
  const idle = entry.heartbeat.lastOutgoing === undefined || now - entry.heartbeat.lastOutgoing >= HEARTBEAT_IDLE;
  const playback = entry.heartbeat.playback;
  if (!idle || !playback) return;
  const elapsed = playback.paused ? 0 : Math.max(0, (now - playback.receivedAt) / 1000);
  const state: Record<string, unknown> = {
    ping: {
      clientLatencyCalculation: now / 1000,
      clientRtt: 0,
    },
    playstate: {
      position: Math.max(0, playback.position + elapsed),
      paused: playback.paused,
    },
  };
  if (entry.heartbeat.serverIgnore !== undefined) {
    state.ignoringOnTheFly = { server: entry.heartbeat.serverIgnore };
  }
  entry.heartbeat.lastOutgoing = now;
  writeLine(entry, JSON.stringify({ State: state }));
}

function handleData(entry: SyncplayConnection, chunk: Buffer) {
  if (entry.closed) return;
  // 按字节找行尾再解码，避免多字节字符被 TCP 分片截断
  entry.buffer = entry.buffer.length ? Buffer.concat([entry.buffer, chunk]) : chunk;
  for (;;) {
    const index = entry.buffer.indexOf(0x0a);
    if (index === -1) break;
    const raw = entry.buffer.subarray(0, index).toString("utf8");
    entry.buffer = entry.buffer.subarray(index + 1);
    const line = raw.trim();
    if (!line) continue;
    updateHeartbeatPlayback(entry.heartbeat, line);
    sendToMain("message", line);
  }
}

function connect(hostInput: string, portInput: number): Promise<void> {
  disconnectCurrent();
  const host = String(hostInput ?? "").trim();
  if (!host) {
    return Promise.reject(new Error("服务器地址不能为空"));
  }
  const port = Number(portInput);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.reject(new Error("端口不合法"));
  }
  return new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      reject(error);
    };
    const timeout = setTimeout(() => {
      fail(new Error("连接服务器失败: 连接超时"));
    }, CONNECT_TIMEOUT);
    timeout.unref?.();

    const handleInitialError = (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN") {
        fail(new Error(`无法解析服务器地址: ${error.message}`));
        return;
      }
      fail(new Error(`连接服务器失败: ${error.message}`));
    };

    socket.once("error", handleInitialError);
    socket.once("connect", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      socket.removeListener("error", handleInitialError);
      socket.setNoDelay(true);
      const entry: SyncplayConnection = {
        socket,
        buffer: Buffer.alloc(0),
        heartbeat: {},
        heartbeatTimer: setInterval(() => sendHeartbeat(entry), HEARTBEAT_TICK),
        closed: false,
      };
      entry.heartbeatTimer.unref?.();
      connection = entry;
      socket.on("data", (chunk: Buffer) => handleData(entry, chunk));
      socket.on("error", (error: Error) => emitClosed(entry, `读取连接失败: ${error.message}`));
      socket.on("close", () => emitClosed(entry, "连接已断开"));
      resolve();
    });
  });
}

function sendLine(lineInput: string) {
  const line = typeof lineInput === "string" ? lineInput : String(lineInput ?? "");
  if (line.includes("\n") || line.includes("\r")) {
    throw new Error("消息不能包含换行");
  }
  const entry = connection;
  if (!entry) {
    throw new Error("尚未连接服务器");
  }
  if (entry.closed || entry.socket.destroyed) {
    throw new Error("连接已关闭");
  }
  writeLine(entry, line);
  entry.heartbeat.lastOutgoing = Date.now();
}

export function registerSyncplayHandlers(props: IpcHandlerProps) {
  handlerProps = props;
  ipcMain.handle(channel.syncplay.connect, (_event, host: string, port: number) => connect(host, port));
  ipcMain.handle(channel.syncplay.send, (_event, line: string) => {
    sendLine(line);
  });
  ipcMain.handle(channel.syncplay.disconnect, () => {
    disconnectCurrent();
  });
}

/** 应用退出时释放连接，避免残留 socket */
export function destroySyncplay() {
  disconnectCurrent();
}
