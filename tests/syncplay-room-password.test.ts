import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => {
    throw new Error("network disabled in room key tests");
  }),
}));
vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async () => {
    throw new Error("network disabled in room key tests");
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
import { joinSyncplayRoom, joinSyncplayRoomFromInvite, leaveSyncplayRoom } from "@/common/utils/syncplay-controller";
import { deriveSyncplayRoomKey, stripSyncplayRoomKeySuffix } from "@/common/utils/syncplay-room-key";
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
}

describe("一起听密码派生房间名隔离", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    usePlayList.setState({
      list: [],
      playId: undefined,
      nextId: undefined,
      playMode: PlayMode.Single,
      rate: 1.2,
    });
    audio.loop = true;
    audio.playbackRate = 1.2;
    audio.pause();
  });

  afterEach(async () => {
    await leaveSyncplayRoom();
    vi.unstubAllGlobals();
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  async function joinAndHello(room: string, password?: string): Promise<FakeWebSocket> {
    const connecting = joinSyncplayRoom({
      serverHost: "wss://room.test",
      serverPort: 443,
      username: "me",
      room,
      roomPassword: password,
    });
    await connecting;
    const socket = FakeWebSocket.instances.at(-1)!;
    const realRoom = deriveSyncplayRoomKey(room, password);
    socket.serverSend({ Hello: { username: "me", room: { name: realRoom }, version: "1.2.255" } });
    expect(useSyncplayStore.getState().status).toBe("connected");
    return socket;
  }

  it("派生规则：无密码不变，同密码同房，不同密码不同房且不含明文密码", () => {
    expect(deriveSyncplayRoomKey("房间A", undefined)).toBe("房间A");
    expect(deriveSyncplayRoomKey("房间A", "")).toBe("房间A");

    const k1 = deriveSyncplayRoomKey("房间A", "123456");
    const k2 = deriveSyncplayRoomKey("房间A", "123456");
    const k3 = deriveSyncplayRoomKey("房间A", "654321");
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
    expect(deriveSyncplayRoomKey("房间B", "123456")).not.toBe(k1);
    expect(k1).not.toContain("123456");
    expect(stripSyncplayRoomKeySuffix(k1)).toBe("房间A");
  });

  it("长房间名派生后不超过服务端 35 字上限，前缀截断但不同房间仍不撞名", () => {
    const longA = "超长的房间名称前缀用于验证截断逻辑时的稳定性和唯一性AAAA1";
    const longB = "超长的房间名称前缀用于验证截断逻辑时的稳定性和唯一性BBBB2";
    const kA = deriveSyncplayRoomKey(longA, "pw");
    const kB = deriveSyncplayRoomKey(longB, "pw");
    expect(Array.from(kA).length).toBeLessThanOrEqual(35);
    expect(Array.from(kB).length).toBeLessThanOrEqual(35);
    expect(kA).not.toBe(kB);
  });

  it("错密码加入时被分到不同的服务端房间，碰不到正确密码房间的成员", async () => {
    const correctRoom = deriveSyncplayRoomKey("pw-room", "right-pw");
    const socket = await joinAndHello("pw-room", "wrong-pw");

    expect(useSyncplayStore.getState().room).not.toBe(correctRoom);
    expect(useSyncplayStore.getState().room).toBe(deriveSyncplayRoomKey("pw-room", "wrong-pw"));

    const helloRaw = socket.sent.find(line => line.includes('"Hello"'));
    expect(helloRaw).toBeTruthy();
    expect(helloRaw).not.toContain("wrong-pw");

    // 服务器按真实房间键下发 List：本端只在自己的派生房间，不会看到正确房间里的 bob
    socket.serverSend({
      List: {
        [correctRoom]: { bob: {} },
        [useSyncplayStore.getState().room]: { me: {} },
      },
    });
    expect(useSyncplayStore.getState().members.map(m => m.name)).toEqual(["me"]);

    await leaveSyncplayRoom();
    expect(audio.loop).toBe(true);
  });

  it("正确密码与邀请链接路径进入同一个派生房间且不二次派生", async () => {
    const correctRoom = deriveSyncplayRoomKey("pw-room", "right-pw");

    await joinSyncplayRoomFromInvite({
      host: "wss://room.test",
      port: 443,
      room: "pw-room",
      password: "right-pw",
    });
    const inviteSocket = FakeWebSocket.instances.at(-1)!;
    const helloRaw = inviteSocket.sent.find(line => line.includes('"Hello"'))!;
    expect(JSON.parse(helloRaw).Hello.room.name).toBe(correctRoom);

    inviteSocket.serverSend({
      Hello: { username: "me", room: { name: correctRoom }, version: "1.2.255" },
    });
    inviteSocket.serverSend({ List: { [correctRoom]: { me: {}, bob: {} } } });
    expect(useSyncplayStore.getState().room).toBe(correctRoom);
    expect(
      useSyncplayStore
        .getState()
        .members.map(m => m.name)
        .sort(),
    ).toEqual(["bob", "me"]);
  });
});
