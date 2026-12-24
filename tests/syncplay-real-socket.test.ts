import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const ipcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: IpcHandler) => {
      ipcHandlers.set(channel, handler);
    },
  },
}));

import { PlayMode } from "@/common/constants/audio";
import { joinSyncplayRoom, leaveSyncplayRoom } from "@/common/utils/syncplay-controller";
import { getSyncplayControlHooks, isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { encodeRoomControl } from "@/common/utils/syncplay-room-control";
import { audio, usePlayList } from "@/store/play-list";
import { useSyncplayStore } from "@/store/syncplay";

import { channel } from "../electron/ipc/channel";
import { destroySyncplay, registerSyncplayHandlers } from "../electron/ipc/syncplay";

interface FakeServer {
  port: number;
  received: Array<Record<string, unknown>>;
  sockets: Set<net.Socket>;
  close: () => Promise<void>;
  pushToAll: (payload: unknown) => void;
}

async function startFakeSyncplayServer(options?: { password?: string }): Promise<FakeServer> {
  const sockets = new Set<net.Socket>();
  const received: Array<Record<string, unknown>> = [];

  const server = net.createServer(socket => {
    sockets.add(socket);
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8");
      let index: number;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const msg = JSON.parse(line) as Record<string, any>;
        if (msg.Hello) {
          if (options?.password && msg.Hello.password !== options.password) {
            socket.write(JSON.stringify({ Error: { message: "Wrong password" } }) + "\r\n");
            continue;
          }
          socket.write(
            JSON.stringify({
              Hello: {
                username: msg.Hello.username,
                room: { name: msg.Hello.room?.name || "room-1" },
                version: "1.2.255",
                realversion: "1.3.0",
                features: { sharedPlaylists: true, chat: true },
              },
            }) + "\r\n",
          );
          continue;
        }
        received.push(msg);
        if (msg.List === null) {
          socket.write(JSON.stringify({ List: { "room-1": { me: {}, alice: {} } } }) + "\r\n");
        }
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("failed to bind TCP server");

  return {
    port: address.port,
    received,
    sockets,
    pushToAll: payload => {
      const line = (typeof payload === "string" ? payload : JSON.stringify(payload)) + "\r\n";
      for (const s of sockets) s.write(line);
    },
    close: async () => {
      for (const s of sockets) s.destroy();
      sockets.clear();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 8000, label = "condition") {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
}

describe("一起听真实 TCP socket 与主进程 IPC 全链路", () => {
  let messageListeners: Array<(line: string) => void>;
  let closedListeners: Array<(reason: string) => void>;
  let activeServers: FakeServer[];

  beforeEach(() => {
    messageListeners = [];
    closedListeners = [];
    activeServers = [];
    ipcHandlers.clear();

    registerSyncplayHandlers({
      getMainWindow: () => ({
        isDestroyed: () => false,
        webContents: {
          send: (ch: string, payload: string) => {
            if (ch === channel.syncplay.message) {
              for (const cb of [...messageListeners]) cb(payload);
            } else if (ch === channel.syncplay.closed) {
              for (const cb of [...closedListeners]) cb(payload);
            }
          },
        },
      }),
    } as never);

    (window as unknown as { electron: unknown }).electron = {
      syncplayConnect: (host: string, port: number) => ipcHandlers.get(channel.syncplay.connect)!(null, host, port),
      syncplaySend: (line: string) => ipcHandlers.get(channel.syncplay.send)!(null, line),
      syncplayDisconnect: () => ipcHandlers.get(channel.syncplay.disconnect)!(null),
      onSyncplayMessage: (cb: (line: string) => void) => {
        messageListeners.push(cb);
        return () => {
          messageListeners = messageListeners.filter(item => item !== cb);
        };
      },
      onSyncplayClosed: (cb: (reason: string) => void) => {
        closedListeners.push(cb);
        return () => {
          closedListeners = closedListeners.filter(item => item !== cb);
        };
      },
    };

    usePlayList.setState({
      list: [],
      playId: undefined,
      nextId: undefined,
      playMode: PlayMode.Sequence,
      rate: 1,
    });
    audio.loop = false;
    audio.playbackRate = 1;
    audio.currentTime = 0;
    audio.duration = 100;
    audio.pause();
  });

  afterEach(async () => {
    await leaveSyncplayRoom();
    destroySyncplay();
    for (const s of activeServers) await s.close();
    (window as unknown as { electron: unknown }).electron = undefined;
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  it("真实 TCP 完成握手收发、单曲循环广播回 0、非房主退出恢复本地设置", async () => {
    const server = await startFakeSyncplayServer();
    activeServers.push(server);
    usePlayList.setState({
      list: [{ id: "song-1", title: "测试曲", type: "audio", bvid: "BV1xx411c7mD" }],
      playId: "song-1",
      playMode: PlayMode.Single,
      rate: 1.25,
    });
    audio.loop = true;
    audio.playbackRate = 1.25;

    await joinSyncplayRoom({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      username: "me",
      room: "room-1",
    });
    await waitFor(() => useSyncplayStore.getState().status === "connected", 5000, "connected");
    expect(isSyncplayActive()).toBe(true);
    expect(audio.loop).toBe(false);

    // 本端声明为房主并开启单曲循环（模拟房主状态经服务端广播回来）
    server.pushToAll({
      Chat: {
        username: "me",
        message: encodeRoomControl({
          type: "state",
          host: "me",
          admins: [],
          policy: "all",
          playMode: PlayMode.Single,
          rate: 1.25,
          claimAt: Date.now(),
        }),
      },
    });
    await waitFor(() => useSyncplayStore.getState().hostName === "me", 3000, "self host");
    expect(audio.loop).toBe(false);

    // 房间进度推进到接近曲末后触发本地 ended hook
    server.pushToAll({ State: { playstate: { position: 99.8, paused: false, setBy: "me" } } });
    await new Promise(resolve => setTimeout(resolve, 80));
    audio.currentTime = 100;
    audio.paused = false;

    const handled = getSyncplayControlHooks()!.onEnded();
    expect(handled).toBe(true);
    expect(audio.currentTime).toBe(0);
    expect(audio.paused).toBe(false);

    await waitFor(
      () =>
        server.received.some(
          m =>
            (m as { State?: { playstate?: { position?: number; doSeek?: boolean } } }).State?.playstate?.doSeek ===
              true &&
            Math.abs(((m as { State?: { playstate?: { position?: number } } }).State?.playstate?.position ?? -1) - 0) <
              0.01,
        ),
      4000,
      "single-loop State(position=0, doSeek) over TCP",
    );

    await leaveSyncplayRoom();
    expect(useSyncplayStore.getState().status).toBe("disconnected");
    expect(isSyncplayActive()).toBe(false);
    expect(audio.loop).toBe(true);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(usePlayList.getState().rate).toBe(1.25);
  }, 20000);

  it("TCP 连上后密码错误被异步拒绝时恢复原生单曲循环并断开残留连接，随后可用正确密码重进", async () => {
    const server = await startFakeSyncplayServer({ password: "secret" });
    activeServers.push(server);
    usePlayList.setState({ playMode: PlayMode.Single, rate: 1.2 });
    audio.loop = true;
    audio.playbackRate = 1.2;

    await joinSyncplayRoom({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      username: "me",
      room: "room-1",
      password: "wrong",
    });
    await waitFor(() => useSyncplayStore.getState().status === "disconnected", 4000, "rejected disconnected");

    expect(isSyncplayActive()).toBe(false);
    expect(audio.loop).toBe(true);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    await waitFor(() => server.sockets.size === 0, 3000, "rejected socket closed");

    await joinSyncplayRoom({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      username: "me",
      room: "room-1",
      password: "secret",
    });
    await waitFor(() => useSyncplayStore.getState().status === "connected", 5000, "rejoin connected");
    await leaveSyncplayRoom();
    expect(audio.loop).toBe(true);
  }, 20000);

  it("服务端异常断开后客户端经真实 socket 重连成功并恢复 connected", async () => {
    const server = await startFakeSyncplayServer();
    activeServers.push(server);

    await joinSyncplayRoom({
      serverHost: "127.0.0.1",
      serverPort: server.port,
      username: "me",
      room: "room-1",
    });
    await waitFor(() => useSyncplayStore.getState().status === "connected", 5000, "initial connected");

    for (const s of server.sockets) s.destroy();
    await waitFor(() => useSyncplayStore.getState().status === "reconnecting", 3000, "reconnecting");

    await waitFor(() => useSyncplayStore.getState().status === "connected", 8000, "reconnected");
    expect(isSyncplayActive()).toBe(true);
    await leaveSyncplayRoom();
    expect(useSyncplayStore.getState().status).toBe("disconnected");
  }, 20000);
});
