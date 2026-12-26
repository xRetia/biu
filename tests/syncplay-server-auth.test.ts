import { addToast } from "@heroui/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@heroui/react", async importOriginal => {
  const actual = await importOriginal<typeof import("@heroui/react")>();
  return { ...actual, addToast: vi.fn() };
});

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => {
    throw new Error("network disabled in server auth tests");
  }),
}));
vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async () => {
    throw new Error("network disabled in server auth tests");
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
import {
  grantRoomAdmin,
  joinSyncplayRoom,
  kickRoomMember,
  leaveSyncplayRoom,
  selectSyncplayIndex,
  setRoomSongRequestPolicy,
  transferRoomHost,
  unbanRoomMember,
  updateRoomPassword,
} from "@/common/utils/syncplay-controller";
import { encodeRoomControl } from "@/common/utils/syncplay-room-control";
import { deriveSyncplayRoomKey, hashSyncplayRoomPassword } from "@/common/utils/syncplay-room-key";
import { audio, usePlayList } from "@/store/play-list";
import { useSyncplayStore } from "@/store/syncplay";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason?: string }) => void) | null = null;
  readyState = 0;
  sent: string[] = [];

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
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

  messages(): Record<string, any>[] {
    return this.sent.map(line => JSON.parse(line) as Record<string, any>);
  }

  roomCommands() {
    return this.messages()
      .filter(m => m.Set?.biuRoomCmd)
      .map(m => m.Set.biuRoomCmd as Record<string, unknown>);
  }
}

async function joinBase(room = "魔改房", roomPassword?: string) {
  await joinSyncplayRoom({
    serverHost: "wss://room.test",
    serverPort: 443,
    username: "me",
    room,
    roomPassword,
  });
  return FakeWebSocket.instances.at(-1)!;
}

describe("Biu 魔改服务端与官方降级适配", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.mocked(addToast).mockClear();
    vi.stubGlobal("WebSocket", FakeWebSocket);
    usePlayList.setState({
      list: [
        { id: "1", type: "audio", bvid: "BV1", sid: 1, title: "歌1" } as never,
        { id: "2", type: "audio", bvid: "BV2", sid: 2, title: "歌2" } as never,
      ],
      playId: undefined,
      nextId: undefined,
      playMode: PlayMode.Sequence,
      rate: 1,
    });
    audio.loop = false;
    audio.playbackRate = 1;
    audio.pause();
  });

  afterEach(async () => {
    await leaveSyncplayRoom();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  it("自建服 Hello 使用明文基础房名与 SHA-256 密码哈希（不含明文密码），官方服直接用派生房名", async () => {
    const socket = await joinBase("测试房间", "pw-secret-1");
    const hello = socket.messages().find(m => m.Hello)!.Hello;
    expect(hello.room.name).toBe("测试房间");
    expect(hello.biu.room).toBe("测试房间");
    expect(hello.biu.passwordHash).toBe(await hashSyncplayRoomPassword("pw-secret-1"));
    expect(hello.biu.passwordHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(hello)).not.toContain("pw-secret-1");
    await leaveSyncplayRoom();

    await joinSyncplayRoom({
      serverHost: "wss://syncplay.pl",
      serverPort: 8999,
      username: "me",
      room: "测试房间",
      roomPassword: "pw-secret-1",
    });
    const officialSocket = FakeWebSocket.instances.at(-1)!;
    const officialHello = officialSocket.messages().find(m => m.Hello)!.Hello;
    expect(officialHello.room.name).toBe(deriveSyncplayRoomKey("测试房间", "pw-secret-1"));
  });

  it("识别 biuRoomAuth 后进入魔改模式：房名归一到基础名，房主由服务端指定，客户端不自封", async () => {
    const socket = await joinBase("强管房", "pw");
    socket.serverSend({
      Set: { biuRoom: { serverMode: 1, host: "alice", admins: [], policy: "admin" } },
    });
    socket.serverSend({
      Hello: { username: "me", room: { name: "强管房" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    socket.serverSend({ List: { 强管房: { me: {}, alice: {} } } });
    await new Promise(resolve => setTimeout(resolve, 300));

    const store = useSyncplayStore.getState();
    expect(store.status).toBe("connected");
    expect(store.serverEnforced).toBe(true);
    expect(store.room).toBe("强管房");
    expect(store.hostName).toBe("alice");
  });

  it("魔改模式下房主通过 biuRoomCmd 管理管理员、移交与踢人，普通成员不能切歌但管理员可以", async () => {
    const socket = await joinBase("强管房2", "pw");
    socket.serverSend({
      Hello: { username: "me", room: { name: "强管房2" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "alice", admins: [] } } });
    socket.serverSend({ List: { 强管房2: { me: {}, alice: {} } } });

    selectSyncplayIndex(0);
    expect(socket.messages().some(m => m.Set?.playlistIndex)).toBe(false);

    kickRoomMember("bob");
    expect(socket.roomCommands()).toContainEqual({ action: "kick", target: "bob" });

    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "me", admins: ["bob"] } } });
    grantRoomAdmin("carol");
    transferRoomHost("bob");
    expect(socket.roomCommands()).toContainEqual({ action: "grant", target: "carol" });
    expect(socket.roomCommands()).toContainEqual({ action: "transfer", target: "bob" });
    expect(socket.sent.some(line => line.includes("[[BIU]]"))).toBe(false);

    // 服务端把管理员权限授给 me 后，me 可以切歌
    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "alice", admins: ["me"] } } });
    expect(useSyncplayStore.getState().admins).toEqual(["me"]);
  });

  it("被房主踢出或收到服务端 Error 后直接进入 disconnected 且不自动重连", async () => {
    vi.useFakeTimers();
    const socket = await joinBase("踢人房", "pw");
    socket.serverSend({
      Hello: { username: "me", room: { name: "踢人房" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "alice", admins: [] } } });
    expect(useSyncplayStore.getState().status).toBe("connected");

    socket.serverSend({ Error: { message: "你已被房主移出房间" } });
    expect(useSyncplayStore.getState().status).toBe("disconnected");
    expect(useSyncplayStore.getState().error).toContain("移出房间");

    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(useSyncplayStore.getState().status).toBe("disconnected");
  });

  it("官方 syncplay.pl（无 biuRoomAuth 标记）自动降级为派生房名与客户端房主约定", async () => {
    const socket = await joinBase("官方房", "pw-official");
    socket.serverSend({
      Hello: {
        username: "me",
        room: { name: "官方房" },
        version: "1.2.255",
        realversion: "1.7.6",
        features: { chat: true, sharedPlaylists: true, persistentRooms: false },
      },
    });
    await new Promise(resolve => setTimeout(resolve, 50));
    const nextSocket = FakeWebSocket.instances.at(-1)!;
    expect(nextSocket).not.toBe(socket);
    const derivedRoom = deriveSyncplayRoomKey("官方房", "pw-official");
    expect(nextSocket.messages().find(m => m.Hello)!.Hello.room.name).toBe(derivedRoom);
    nextSocket.serverSend({
      Hello: {
        username: "me",
        room: { name: derivedRoom },
        version: "1.2.255",
        realversion: "1.7.6",
        features: { chat: true, sharedPlaylists: true, persistentRooms: false },
      },
    });
    expect(useSyncplayStore.getState().status).toBe("connected");
    expect(useSyncplayStore.getState().serverEnforced).toBe(false);
    expect(useSyncplayStore.getState().room).toBe(deriveSyncplayRoomKey("官方房", "pw-official"));

    nextSocket.serverSend({
      Chat: {
        username: "alice",
        message: encodeRoomControl({ type: "state", host: "alice", admins: [], policy: "all" }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("alice");
    expect(nextSocket.roomCommands()).toHaveLength(0);
  });

  it("魔改模式下房主可修改/清除房间密码并同步分享与重连凭证", async () => {
    const socket = await joinBase("改密房", "old-pw");
    socket.serverSend({
      Hello: { username: "me", room: { name: "改密房" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "me", admins: [], hasPassword: true } } });
    expect(useSyncplayStore.getState().roomHasPassword).toBe(true);

    await updateRoomPassword("brand-new-pw");
    expect(socket.roomCommands()).toContainEqual({ action: "password", password: "brand-new-pw" });
    expect(useSyncplayStore.getState().password).toBe("brand-new-pw");
    expect(useSyncplayStore.getState().roomHasPassword).toBe(true);

    await updateRoomPassword("");
    expect(socket.roomCommands()).toContainEqual({ action: "password", password: "" });
    expect(useSyncplayStore.getState().password).toBe("");
    expect(useSyncplayStore.getState().roomHasPassword).toBe(false);
  });

  it("魔改模式下房主可直接切换点歌权限，非房主切换会被拒绝", async () => {
    const socket = await joinBase("权限房", "pw");
    socket.serverSend({
      Hello: { username: "me", room: { name: "权限房" }, version: "1.2.255", features: { biuRoomAuth: 1 } },
    });
    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "me", admins: [], policy: "admin" } } });
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("admin");

    setRoomSongRequestPolicy("all");
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("all");
    expect(socket.roomCommands()).toContainEqual({ action: "settings", policy: "all" });

    socket.serverSend({ Set: { biuRoom: { serverMode: 1, host: "alice", admins: ["me"], policy: "admin" } } });
    vi.mocked(addToast).mockClear();
    const commandsBefore = socket.roomCommands().length;
    setRoomSongRequestPolicy("host");
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("admin");
    expect(socket.roomCommands()).toHaveLength(commandsBefore);
    expect(String(vi.mocked(addToast).mock.calls[0][0].title)).toContain("只有房主");
  });

  it("原版/官方服务器下踢人与改房间密码直接失效并提示不支持", async () => {
    const socket = await joinBase("原版房", "pw");
    socket.serverSend({
      Hello: {
        username: "me",
        room: { name: deriveSyncplayRoomKey("原版房", "pw") },
        version: "1.2.255",
        features: { chat: true },
      },
    });
    expect(useSyncplayStore.getState().serverEnforced).toBe(false);

    kickRoomMember("bob");
    await updateRoomPassword("new-pw");

    expect(socket.roomCommands()).toHaveLength(0);
    expect(addToast).toHaveBeenCalledTimes(2);
    for (const call of vi.mocked(addToast).mock.calls) {
      expect(String(call[0].title)).toContain("原版服务器不支持该功能");
    }
  });

  it("服务端下发黑名单时同步到 store，房主移出黑名单发送 unban 指令", () => {
    const store = useSyncplayStore.getState();
    store.setRoomBans(["Bob", "Bob", "Alice"]);
    expect(useSyncplayStore.getState().roomBans).toEqual(["Bob", "Alice"]);
  });

  it("原版服务器下移出黑名单同样提示不支持且不发指令", async () => {
    const socket = await joinBase("原版黑名单房");
    socket.serverSend({
      Hello: { username: "me", room: { name: "原版黑名单房" }, version: "1.2.255", features: { chat: true } },
    });
    vi.mocked(addToast).mockClear();
    unbanRoomMember("bob");
    expect(socket.roomCommands()).toHaveLength(0);
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(addToast).mock.calls[0][0].title)).toContain("原版服务器不支持该功能");
  });
});
