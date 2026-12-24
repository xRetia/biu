import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(async () => {
    throw new Error("network disabled in controller tests");
  }),
}));
vi.mock("@/service/audio-song-info", () => ({
  getAudioSongInfo: vi.fn(async () => {
    throw new Error("network disabled in controller tests");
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
import { joinSyncplayRoom, leaveSyncplayRoom, selectSyncplayIndex } from "@/common/utils/syncplay-controller";
import { encodeSyncplayFile } from "@/common/utils/syncplay-file";
import { getSyncplayHooks, isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { encodeRoomControl } from "@/common/utils/syncplay-room-control";
import { audio, usePlayList } from "@/store/play-list";
import { useSyncplayStore } from "@/store/syncplay";

let sentLines: string[] = [];
let messageListeners: Array<(line: string) => void> = [];
let failNextConnect = false;
let syncplayConnectMock: ReturnType<typeof vi.fn>;

function emitServer(payload: unknown) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload);
  for (const listener of [...messageListeners]) listener(text);
}

async function joinFakeRoom(username = "me") {
  await joinSyncplayRoom({
    serverHost: "syncplay.test",
    serverPort: 8999,
    username,
    room: "room-1",
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  emitServer({ Hello: { username, room: { name: "room-1" }, version: "1.2.255" } });
  expect(useSyncplayStore.getState().status).toBe("connected");
}

describe("一起听控制器（Electron IPC 传输）", () => {
  beforeEach(() => {
    sentLines = [];
    messageListeners = [];
    failNextConnect = false;
    syncplayConnectMock = vi.fn(async () => {
      if (failNextConnect) throw new Error("mock connect failed");
    });
    (window as unknown as { electron: unknown }).electron = {
      syncplayConnect: syncplayConnectMock,
      syncplaySend: vi.fn(async (line: string) => {
        sentLines.push(line);
      }),
      syncplayDisconnect: vi.fn(async () => {}),
      onSyncplayMessage: (cb: (line: string) => void) => {
        messageListeners.push(cb);
        return () => {
          messageListeners = messageListeners.filter(item => item !== cb);
        };
      },
      onSyncplayClosed: () => () => {},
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
    audio.pause();
  });

  afterEach(async () => {
    await leaveSyncplayRoom();
    (window as unknown as { electron: unknown }).electron = undefined;
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  it("非房主退出房间后恢复进房前的播放模式、倍速与原生循环状态", async () => {
    usePlayList.setState({ playMode: PlayMode.Single, rate: 1.25 });
    audio.playbackRate = 1.25;
    audio.loop = true;

    await joinFakeRoom();
    emitServer({
      Chat: {
        username: "boss",
        message: encodeRoomControl({
          type: "state",
          host: "boss",
          admins: [],
          policy: "all",
          playMode: PlayMode.Loop,
          rate: 1.5,
        }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("boss");
    expect(usePlayList.getState().playMode).toBe(PlayMode.Loop);

    await leaveSyncplayRoom();
    expect(isSyncplayActive()).toBe(false);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(usePlayList.getState().rate).toBe(1.25);
    expect(audio.loop).toBe(true);
  });

  it("进房连接失败时恢复被 installHooks 关闭的原生单曲循环", async () => {
    usePlayList.setState({ playMode: PlayMode.Single });
    audio.loop = true;
    failNextConnect = true;

    await expect(
      joinSyncplayRoom({
        serverHost: "syncplay.test",
        serverPort: 8999,
        username: "me",
        room: "room-1",
      }),
    ).rejects.toThrow();

    expect(isSyncplayActive()).toBe(false);
    expect(audio.loop).toBe(true);
  });

  it("第三方捎带的房主 claimAt 仍参与时间收敛，但权限字段只采纳房主本人的消息", async () => {
    await joinFakeRoom("me");
    emitServer({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({
          type: "state",
          host: "zoe",
          admins: ["oldAdmin"],
          policy: "all",
          claimAt: 2000,
          playMode: PlayMode.Sequence,
          rate: 1,
        }),
      },
    });

    emitServer({
      Chat: {
        username: "bob",
        message: encodeRoomControl({
          type: "state",
          host: "amy",
          admins: ["bob"],
          policy: "host",
          claimAt: 1000,
          playMode: PlayMode.Loop,
          rate: 1.5,
        }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("amy");
    expect(useSyncplayStore.getState().admins).toEqual(["oldAdmin"]);
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("all");

    emitServer({
      Chat: {
        username: "amy",
        message: encodeRoomControl({
          type: "state",
          host: "amy",
          admins: ["helper"],
          policy: "admin",
          claimAt: 1000,
        }),
      },
    });
    expect(useSyncplayStore.getState().admins).toEqual(["helper"]);
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("admin");
  });

  it("现房主本人发起移交时完整应用新房主与权限名单，失效房主不写权限", async () => {
    await joinFakeRoom("me");
    emitServer({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({ type: "state", host: "zoe", admins: ["zoeAdmin"], policy: "all", claimAt: 2000 }),
      },
    });
    emitServer({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({ type: "state", host: "amy", admins: ["bob"], policy: "host", claimAt: 3000 }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("amy");
    expect(useSyncplayStore.getState().admins).toEqual(["bob"]);

    await leaveSyncplayRoom();
    await joinFakeRoom("me");
    emitServer({ List: { "room-1": { zoe: {}, me: {} } } });
    emitServer({
      Set: {
        playlistChange: {
          user: "zoe",
          files: [encodeRoomControl({ type: "state", host: "ghost", admins: ["ghost"], policy: "host" })],
        },
      },
    });
    expect(useSyncplayStore.getState().admins).not.toContain("ghost");
    expect(useSyncplayStore.getState().songRequestPolicy).not.toBe("host");
  });

  it("同一帧里畸形类型的 Chat 不会中断后续正常消息", async () => {
    await joinFakeRoom("me");
    emitServer(
      [
        JSON.stringify({ Chat: { username: "eve", message: { bad: true } } }),
        JSON.stringify({ Chat: { username: "friend", message: "大家好" } }),
      ].join("\n"),
    );

    const chat = useSyncplayStore.getState().chat;
    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ username: "friend", message: "大家好" });
  });

  it("List 只保留本房间成员，Set.user 外房间事件不混入也不触发房主重广播", async () => {
    await joinFakeRoom("me");
    emitServer({
      List: {
        "room-1": { me: {}, alice: {} },
        "5555": { stranger: {} },
      },
    });
    expect(useSyncplayStore.getState().members.map(m => m.name)).toEqual(["me", "alice"]);

    useSyncplayStore.getState().setHostName("me");
    const beforeCount = sentLines.filter(line => line.includes("playlistChange")).length;
    emitServer({
      Set: {
        user: {
          outsider: { room: { name: "5555" }, event: { joined: true } },
          "nobody-here": { room: { name: "5555" }, event: { left: true } },
        },
      },
    });
    expect(useSyncplayStore.getState().members.map(m => m.name)).toEqual(["me", "alice"]);
    expect(sentLines.filter(line => line.includes("playlistChange")).length).toBe(beforeCount);
  });

  it("selectSyncplayIndex 对非房主拒绝发送 playlistIndex", async () => {
    await joinFakeRoom("me");
    const trackA = encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mD", title: "A" })!;
    const trackB = encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mE", title: "B" })!;
    useSyncplayStore.getState().setPlaylist([trackA, trackB], "zoe");
    useSyncplayStore.getState().setPlaylistIndex(0);
    useSyncplayStore.getState().setHostName("zoe");

    await new Promise(resolve => setTimeout(resolve, 10));
    const beforeCount = sentLines.length;
    selectSyncplayIndex(1);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(sentLines.length).toBe(beforeCount);
    expect(useSyncplayStore.getState().playlistIndex).toBe(0);
  });

  it("房间单曲循环模式不启用原生 loop，房主播完按时间线回 0 重播且不切下一首", async () => {
    await joinFakeRoom("me");
    emitServer({
      Chat: {
        username: "me",
        message: encodeRoomControl({
          type: "state",
          host: "me",
          admins: [],
          policy: "all",
          playMode: PlayMode.Single,
          rate: 1,
        }),
      },
    });
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(audio.loop).toBe(false);

    const item = { id: "loop-track", type: "audio" as const, sid: 42, title: "单曲循环测试", duration: 200 };
    usePlayList.setState({ list: [item], playId: item.id, nextId: undefined });
    await new Promise(resolve => setTimeout(resolve, 20));

    const fakeAudio = audio as unknown as {
      duration: number;
      currentTime: number;
      paused: boolean;
      loop: boolean;
    };
    fakeAudio.duration = 200;
    fakeAudio.currentTime = 199.8;
    fakeAudio.paused = false;
    fakeAudio.loop = false;

    const originalNext = usePlayList.getState().next;
    const nextSpy = vi.fn();
    usePlayList.setState({ next: nextSpy });

    try {
      emitServer({ State: { playstate: { position: 199.5, paused: false }, ping: {} } });
      fakeAudio.currentTime = 199.8;
      fakeAudio.paused = false;

      const handled = getSyncplayHooks()?.onEnded();
      expect(handled).toBe(true);
      expect(nextSpy).not.toHaveBeenCalled();
      expect(audio.currentTime).toBe(0);
      expect(audio.loop).toBe(false);

      await new Promise(resolve => setTimeout(resolve, 10));
      const stateSends = sentLines.filter(line => line.includes('"State"'));
      const lastState = (JSON.parse(stateSends.at(-1)!) as { State: { playstate: unknown } }).State;
      expect(lastState.playstate).toMatchObject({ position: 0, paused: false, doSeek: true });
    } finally {
      usePlayList.setState({ next: originalNext });
    }
  });
});
