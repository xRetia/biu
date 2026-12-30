import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => {
    throw new Error("network disabled in same track tests");
  }),
}));
vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async () => {
    throw new Error("network disabled in same track tests");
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
import { joinSyncplayRoom, leaveSyncplayRoom } from "@/common/utils/syncplay-controller";
import { encodeSyncplayFile } from "@/common/utils/syncplay-file";
import { getSyncplayHooks } from "@/common/utils/syncplay-hooks";
import { encodeRoomControl } from "@/common/utils/syncplay-room-control";
import { audio, getQueueRevision, usePlayList } from "@/store/play-list";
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

  stateMessages(): Record<string, any>[] {
    return this.sent
      .map(line => JSON.parse(line) as Record<string, any>)
      .filter(message => message.State?.playstate !== undefined);
  }
}

const trackA = { id: "track-a", type: "audio" as const, sid: 51, title: "A", duration: 200 };
const trackB = { id: "track-b", type: "audio" as const, sid: 52, title: "B", duration: 200 };

describe("一起听同曲恢复", () => {
  beforeEach(async () => {
    FakeWebSocket.instances = [];
    vi.stubGlobal("WebSocket", FakeWebSocket);
    await usePlayList.getState().init();
    usePlayList.setState({
      list: [trackA, trackB],
      playId: trackA.id,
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
    vi.unstubAllGlobals();
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  async function joinHostRoom(): Promise<FakeWebSocket> {
    await joinSyncplayRoom({
      serverHost: "wss://room.test",
      serverPort: 443,
      username: "me",
      room: "room-1",
    });
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.serverSend({ Hello: { username: "me", room: { name: "room-1" }, version: "1.2.255" } });
    socket.serverSend({
      Chat: {
        username: "me",
        message: encodeRoomControl({
          type: "state",
          host: "me",
          admins: [],
          policy: "all",
          playMode: PlayMode.Sequence,
        }),
      },
    });
    useSyncplayStore
      .getState()
      .setPlaylist(
        [
          encodeSyncplayFile({ type: "audio", sid: trackA.sid, title: trackA.title })!,
          encodeSyncplayFile({ type: "audio", sid: trackB.sid, title: trackB.title })!,
        ],
        "me",
      );
    useSyncplayStore.getState().setPlaylistIndex(0);
    return socket;
  }

  it.each([[trackA], [trackA, trackB]].map(list => ({ list })))(
    "顺序播放末曲自然结束时停在当前曲目并向房间同步暂停和归零 $list",
    async ({ list }) => {
      const socket = await joinHostRoom();
      const last = list.at(-1)!;
      usePlayList.setState({ list, playId: last.id });
      await vi.waitFor(() => expect(audio.paused).toBe(false));
      audio.currentTime = audio.duration;
      socket.serverSend({
        State: { playstate: { position: audio.duration, paused: false }, ignoringOnTheFly: { client: 1 } },
      });
      audio.pause();
      audio.onended?.call(audio, new Event("ended"));
      expect(usePlayList.getState().playId).toBe(last.id);
      expect(audio.paused).toBe(true);
      expect(audio.currentTime).toBe(0);
      expect(socket.stateMessages().at(-1)?.State.playstate).toMatchObject({ paused: true, position: 0, doSeek: true });

      if (list.length > 1) {
        getSyncplayHooks()?.next();
        expect(usePlayList.getState().playId).toBe(trackA.id);
      }
    },
  );

  it.each([
    { mode: PlayMode.Sequence, current: trackA, next: trackB },
    { mode: PlayMode.Loop, current: trackB, next: trackA },
  ])("顺序播放非末曲、列表循环末曲仍自动切歌 $mode", async ({ mode, current, next }) => {
    const socket = await joinHostRoom();
    usePlayList.setState({ playMode: mode, playId: current.id });
    useSyncplayStore.getState().setRoomPlaySettings({ playMode: mode });
    await vi.waitFor(() => expect(audio.paused).toBe(false));
    audio.currentTime = audio.duration;
    socket.serverSend({
      State: { playstate: { position: audio.duration, paused: false }, ignoringOnTheFly: { client: 1 } },
    });
    audio.pause();
    const revision = getQueueRevision();
    audio.onended?.call(audio, new Event("ended"));
    expect(usePlayList.getState().playId).toBe(next.id);
    expect(getQueueRevision()).toBe(revision);
    await usePlayList.getState().next();
    expect(getQueueRevision()).not.toBe(revision);
  });

  it("房间列表回声不会中止加载，但成员真实添加歌曲会保护新队列", async () => {
    const socket = await joinHostRoom();
    const before = getQueueRevision();
    const files = useSyncplayStore.getState().playlist;
    socket.serverSend({ Set: { playlistChange: { user: "me", files } } });
    socket.serverSend({ Set: { playlistChange: { user: "guest", files } } });
    expect(getQueueRevision()).toBe(before);
    const added = encodeSyncplayFile({ type: "audio", sid: 53, title: "C" })!;
    socket.serverSend({ Set: { playlistChange: { user: "guest", files: [...files, added] } } });
    expect(usePlayList.getState().list.map(track => track.sid)).toEqual([51, 52, 53]);
    expect(getQueueRevision()).not.toBe(before);
  });

  it("房主自动展开同一 BV 的分 P 不会覆盖听众的排队意图，新增不同视频会", async () => {
    const socket = await joinHostRoom();
    useSyncplayStore.getState().setHostName("host");
    const mv = { type: "mv" as const, bvid: "BV1xx411c7mD", title: "A" };
    const b = encodeSyncplayFile(trackB)!;
    const original = [encodeSyncplayFile(mv)!, b];
    socket.serverSend({ Set: { playlistChange: { user: "host", files: original } } });
    expect(usePlayList.getState().list).toMatchObject([{ bvid: mv.bvid }, { sid: trackB.sid }]);
    const revision = getQueueRevision();
    const parts = [1, 2, 3].map(pageIndex => encodeSyncplayFile({ ...mv, pageIndex, cid: String(pageIndex) })!);
    socket.serverSend({ Set: { playlistChange: { user: "host", files: [...parts, b] } } });
    expect(usePlayList.getState().list).toHaveLength(4);
    expect(getQueueRevision()).toBe(revision);
    const other = encodeSyncplayFile({ ...mv, bvid: "BV1xx411c7mE" })!;
    socket.serverSend({ Set: { playlistChange: { user: "host", files: [...parts, b, other] } } });
    expect(getQueueRevision()).not.toBe(revision);
  });

  it("切歌时不会把旧曲残留进度当成新曲进度上报", async () => {
    const socket = await joinHostRoom();
    socket.serverSend({ State: { playstate: { position: 0, paused: true }, ping: {} } });
    const fakeAudio = audio as unknown as { paused: boolean; currentTime: number };
    fakeAudio.paused = true;
    fakeAudio.currentTime = 87;
    const before = socket.stateMessages().length;

    getSyncplayHooks()?.next();
    await new Promise(resolve => setTimeout(resolve, 80));

    const states = socket.stateMessages().slice(before);
    expect(states.length).toBeGreaterThan(0);
    expect(states.every(message => message.State.playstate.position === 0)).toBe(true);
  });

  it("切歌后 3 秒内、房间暂停时再次点当前曲目仍会上报播放状态", async () => {
    await joinSyncplayRoom({
      serverHost: "wss://room.test",
      serverPort: 443,
      username: "me",
      room: "room-1",
    });
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.serverSend({ Hello: { username: "me", room: { name: "room-1" }, version: "1.2.255" } });
    socket.serverSend({
      Chat: {
        username: "me",
        message: encodeRoomControl({
          type: "state",
          host: "me",
          admins: [],
          policy: "all",
          playMode: PlayMode.Sequence,
        }),
      },
    });
    socket.serverSend({ State: { playstate: { position: 0, paused: false }, ping: {} } });

    useSyncplayStore
      .getState()
      .setPlaylist(
        [
          encodeSyncplayFile({ type: "audio", sid: trackA.sid, title: trackA.title })!,
          encodeSyncplayFile({ type: "audio", sid: trackB.sid, title: trackB.title })!,
        ],
        "me",
      );
    useSyncplayStore.getState().setPlaylistIndex(0);

    // 模拟刚切到 B：onLocalTrackChanged 记录 trackChangeAt，紧接着 syncRoomFromLocal 不应把旧位置报回房间
    getSyncplayHooks()?.next();
    await new Promise(resolve => setTimeout(resolve, 80));
    expect(usePlayList.getState().playId).toBe(trackB.id);

    // 房间进入暂停，模拟房主很快又点了正在播的 B（回带 client 计数清除忽略状态）
    socket.serverSend({
      State: { playstate: { position: 0, paused: true }, ping: {}, ignoringOnTheFly: { client: 1 } },
    });
    const fakeAudio = audio as unknown as { paused: boolean; currentTime: number };
    fakeAudio.paused = true;
    fakeAudio.currentTime = 5;

    const before = socket.stateMessages().length;
    getSyncplayHooks()?.playItemById(trackB.id);
    await new Promise(resolve => setTimeout(resolve, 120));

    const states = socket.stateMessages();
    expect(states.length).toBeGreaterThan(before);
    expect(states.at(-1)?.State.playstate).toMatchObject({ paused: false, doSeek: true });
  });
});
