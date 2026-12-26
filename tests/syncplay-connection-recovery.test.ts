import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => {
    throw new Error("network disabled in connection recovery tests");
  }),
}));
vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async () => {
    throw new Error("network disabled in connection recovery tests");
  }),
}));
vi.mock("@/common/utils/audio", async importOriginal => {
  const actual = await importOriginal<typeof import("@/common/utils/audio")>();
  return {
    ...actual,
    getDashUrl: vi.fn(async () => ({ audioUrl: "https://cdn.test/mock.m4s", isLossless: false, isDolby: false })),
    getAudioUrl: vi.fn(async () => ({ audioUrl: "https://cdn.test/mock.m4a", isLossless: false, isDolby: false })),
  };
});

import { PlayMode } from "@/common/constants/audio";
import { isSyncplayLoggedIn, joinSyncplayRoom, leaveSyncplayRoom } from "@/common/utils/syncplay-controller";
import { isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { audio, usePlayList } from "@/store/play-list";
import { useSyncplayStore } from "@/store/syncplay";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static failNext = false;

  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  readyState = 0;
  sent: string[] = [];
  private readonly failOnConnect: boolean;

  constructor(public url: string) {
    this.failOnConnect = FakeWebSocket.failNext;
    FakeWebSocket.failNext = false;
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.failOnConnect) {
        this.readyState = 3;
        this.onerror?.();
        return;
      }
      this.readyState = 1;
      this.onopen?.();
    });
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.readyState = 3;
  }

  serverSend(payload: unknown) {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }
}

async function joinWithPassword(): Promise<FakeWebSocket> {
  await joinSyncplayRoom({
    serverHost: "wss://room.test",
    serverPort: 443,
    username: "me",
    room: "测试房",
    roomPassword: "pw",
  });
  return FakeWebSocket.instances.at(-1)!;
}

describe("一起听连接失败恢复", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.failNext = false;
    vi.stubGlobal("WebSocket", FakeWebSocket);
    usePlayList.setState({ list: [], playId: undefined, nextId: undefined, playMode: PlayMode.Single, rate: 1 });
    audio.loop = true;
    audio.playbackRate = 1;
    audio.pause();
  });

  afterEach(async () => {
    await leaveSyncplayRoom();
    vi.unstubAllGlobals();
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  it("无 biuRoomAuth 的降级重连失败时恢复进房前的单曲循环状态", async () => {
    const first = await joinWithPassword();
    FakeWebSocket.failNext = true;
    first.serverSend({ Hello: { username: "me", room: { name: "测试房" }, version: "1.2.255" } });

    await new Promise(resolve => setTimeout(resolve, 30));

    expect(useSyncplayStore.getState().status).toBe("disconnected");
    expect(isSyncplayActive()).toBe(false);
    expect(audio.loop).toBe(true);
  });

  it("服务端 Error 后一起听登录状态应彻底复位", async () => {
    const socket = await joinWithPassword();
    // 自建服标记：跳过密码降级，进入正常房间
    socket.serverSend({
      Hello: { username: "me", room: { name: "测试房" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    expect(useSyncplayStore.getState().status).toBe("connected");

    socket.serverSend({ Error: { message: "你已被房主移出房间" } });

    expect(useSyncplayStore.getState().status).toBe("disconnected");
    expect(isSyncplayLoggedIn()).toBe(false);
    expect(isSyncplayActive()).toBe(false);
  });
});
