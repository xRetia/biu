// SPDX-License-Identifier: AGPL-3.0-only
import { SyncRoom } from "./room";
import type { Env } from "./env";

export { SyncRoom };
export type { Env };

function extractRoomName(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as {
        Hello?: { room?: { name?: string } };
      };
      const hello = parsed.Hello;
      if (hello && typeof hello === "object") {
        const roomName = hello.room?.name;
        if (typeof roomName === "string" && roomName.trim()) return roomName.trim().slice(0, 35);
      }
    } catch {
      // keep scanning lines
    }
  }
  return null;
}

// 接入层按来源 IP 做连接频率限制（单实例内存计数，超出直接 429），缓解批量建房/撞库
const CONNECT_RATE_LIMIT = 30;
const CONNECT_RATE_WINDOW_MS = 60_000;
const connectAttempts = new Map<string, { count: number; resetAt: number }>();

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

async function handleSession(serverWs: WebSocket, env: Env, publicOrigin: string): Promise<void> {
  const inbox: (string | ArrayBuffer)[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let roomWs: WebSocket | null = null;
  let finish: (() => void) | null = null;

  const closeBoth = () => {
    if (closed) return;
    closed = true;
    try {
      roomWs?.close(1000, "session closed");
    } catch {
      // ignore
    }
    try {
      serverWs.close(1000, "session closed");
    } catch {
      // ignore
    }
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
    if (finish) {
      finish();
      finish = null;
    }
  };

  serverWs.addEventListener("message", event => {
    if (roomWs && roomWs.readyState === WebSocket.OPEN) {
      try {
        roomWs.send(event.data);
      } catch {
        closeBoth();
      }
    } else {
      inbox.push(event.data);
      if (wake) {
        const w = wake;
        wake = null;
        w();
      }
    }
  });
  serverWs.addEventListener("close", closeBoth);
  serverWs.addEventListener("error", closeBoth);

  const deadline = Date.now() + 10000;
  while (inbox.length === 0 && !closed) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, remaining);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
    wake = null;
  }

  if (inbox.length === 0 || closed) {
    closeBoth();
    return;
  }

  const firstFrame = inbox.shift()!;
  const firstText = typeof firstFrame === "string" ? firstFrame : new TextDecoder().decode(firstFrame);
  const roomName = extractRoomName(firstText);
  if (!roomName) {
    closeBoth();
    return;
  }

  const id = env.ROOMS.idFromName(roomName);
  const stub = env.ROOMS.get(id, { locationHint: "apac" });
  const roomUrl = new URL("https://room.internal/connect");
  roomUrl.searchParams.set("room", roomName);
  roomUrl.searchParams.set("origin", publicOrigin);

  const resp = await stub.fetch(roomUrl.toString(), {
    headers: { Upgrade: "websocket" },
  });
  const targetWs = resp.webSocket;
  if (!targetWs) {
    closeBoth();
    return;
  }
  targetWs.accept();
  roomWs = targetWs;

  targetWs.addEventListener("message", event => {
    if (serverWs.readyState === WebSocket.OPEN) {
      try {
        serverWs.send(event.data);
      } catch {
        closeBoth();
      }
    }
  });
  targetWs.addEventListener("close", closeBoth);
  targetWs.addEventListener("error", closeBoth);

  targetWs.send(firstText);
  for (const frame of inbox.splice(0)) {
    targetWs.send(frame);
  }

  await new Promise<void>(resolve => {
    if (closed) {
      resolve();
      return;
    }
    finish = resolve;
  });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true, service: "biu-room-sync", v: 4 });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      if (url.hostname === "biumusic.xyz") {
        return Response.redirect(`https://www.biumusic.xyz${url.pathname}${url.search}`, 301);
      }
      return new Response("biu-room-sync websocket endpoint\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!allowConnection(clientIp)) {
      return new Response("too many connections\n", {
        status: 429,
        headers: { "content-type": "text/plain; charset=utf-8", "retry-after": "60" },
      });
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    server.accept();

    const publicOrigin = `${url.protocol === "http:" ? "ws:" : "wss:"}//${url.host}`;
    ctx.waitUntil(
      handleSession(server, env, publicOrigin).catch(() => {
        try {
          server.close(1011, "session error");
        } catch {
          // ignore
        }
      })
    );

    return new Response(null, { status: 101, webSocket: client });
  },
} satisfies ExportedHandler<Env>;
