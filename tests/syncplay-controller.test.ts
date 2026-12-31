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
import {
  joinSyncplayRoom,
  joinSyncplayRoomFromInvite,
  leaveSyncplayRoom,
  selectSyncplayIndex,
} from "@/common/utils/syncplay-controller";
import { encodeSyncplayFile } from "@/common/utils/syncplay-file";
import { getSyncplayHooks, isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { encodeRoomControl } from "@/common/utils/syncplay-room-control";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { audio, usePlayList } from "@/store/play-list";
import { useSyncplayStore } from "@/store/syncplay";
import * as audioProxy from "@/tauri/audio-proxy";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static failNext = false;
  static holdNext = false;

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
    if (FakeWebSocket.holdNext) {
      FakeWebSocket.holdNext = false;
      return;
    }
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

async function joinFakeRoom(username = "me"): Promise<FakeWebSocket> {
  await joinSyncplayRoom({
    serverHost: "wss://room.test",
    serverPort: 443,
    username,
    room: "room-1",
  });
  const socket = FakeWebSocket.instances.at(-1)!;
  socket.serverSend({ Hello: { username, room: { name: "room-1" }, version: "1.2.255" } });
  expect(useSyncplayStore.getState().status).toBe("connected");
  return socket;
}

describe("一起听控制器（连接状态恢复 / 消息健壮性 / 房主来源）", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    FakeWebSocket.failNext = false;
    vi.stubGlobal("WebSocket", FakeWebSocket);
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
    vi.useRealTimers();
    vi.unstubAllGlobals();
    usePlayList.setState({ list: [], playId: undefined, playMode: PlayMode.Sequence, rate: 1 });
    audio.loop = false;
    audio.playbackRate = 1;
  });

  const params = { serverHost: "wss://room.test", serverPort: 443, username: "me", room: "room-1" };
  const localTrack = {
    id: "a",
    type: "audio" as const,
    source: "local" as const,
    title: "A",
    audioUrl: "file:///a.mp3",
  };
  const roomTrack = { id: "b", type: "audio" as const, sid: 102, title: "B" };

  async function playLocalTrack() {
    usePlayList.setState({ list: [localTrack], playId: localTrack.id });
    await vi.waitFor(() => expect(audio.paused).toBe(false));
    audio.currentTime = 60;
  }

  it.each(["failure", "cancel", "error"])("首次握手前 %s 不干扰继续播放的本地歌曲", async action => {
    await playLocalTrack();
    const play = vi.spyOn(audio, "play");
    const pause = vi.spyOn(audio, "pause");
    const load = vi.spyOn(audio, "load");
    FakeWebSocket.holdNext = action !== "error";
    const joining = joinSyncplayRoom(params);
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    const socket = FakeWebSocket.instances[0];
    audio.currentTime = 70;
    usePlayList.getState().setRate(1.25);
    if (action === "failure") {
      socket.onerror?.();
      await expect(joining).rejects.toThrow();
    } else if (action === "cancel") {
      await leaveSyncplayRoom();
      await joining;
    } else {
      await joining;
      socket.serverSend({ Error: { message: "无法加入房间" } });
    }
    expect(useSyncplayStore.getState().status).toBe("disconnected");
    expect(isSyncplayActive()).toBe(false);
    expect(audio.currentTime).toBe(70);
    expect(audio.playbackRate).toBe(1.25);
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  async function joinAsListener() {
    await playLocalTrack();
    const socket = await joinFakeRoom();
    socket.serverSend({ Set: { biuRoom: { host: "boss" } } });
    audio.pause();
    usePlayList.setState({ list: [roomTrack], playId: roomTrack.id });
    await vi.waitFor(() => expect(audio.paused).toBe(false));
    audio.currentTime = 8;
    return socket;
  }

  it.each(["normal", "invite", "timeout"])("退房取流未完成时重新加入 %s 不丢失本地进度", async path => {
    await joinAsListener();
    const delayed = Promise.withResolvers<string>();
    vi.spyOn(audioProxy, "resolvePlayableAudioUrl").mockReturnValueOnce(delayed.promise);
    vi.useFakeTimers();
    const leaving = leaveSyncplayRoom();
    expect(useSyncplayStore.getState().status).toBe("disconnected");
    const joining =
      path === "normal"
        ? joinSyncplayRoom(params)
        : joinSyncplayRoomFromInvite({ host: params.serverHost, port: 443, room: "new-room" });
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeWebSocket.instances).toHaveLength(1);
    if (path !== "timeout") delayed.resolve(localTrack.audioUrl);
    await vi.advanceTimersByTimeAsync(3500);
    await Promise.all([joining, leaving]);
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.serverSend({ Hello: { username: "me" } });
    socket.serverSend({ Set: { biuRoom: { host: "boss" } } });
    if (path === "timeout") expect(audio.src).toBe("");
    delayed.resolve("blob:obsolete");
    await vi.advanceTimersByTimeAsync(0);
    expect(audio.src).not.toBe("blob:obsolete");
    usePlayList.setState({ list: [roomTrack], playId: roomTrack.id });
    await vi.advanceTimersByTimeAsync(0);
    await leaveSyncplayRoom();
    expect(audio.currentTime).toBe(60);
    expect(audio.paused).toBe(false);
    expect(usePlayList.getState().playId).toBe(localTrack.id);
  });

  it("恢复期间手动选歌后，邀请重入保留新选择且旧请求不得覆盖它", async () => {
    await joinAsListener();
    const delayed = Promise.withResolvers<string>();
    vi.spyOn(audioProxy, "resolvePlayableAudioUrl").mockReturnValueOnce(delayed.promise);
    const leaving = leaveSyncplayRoom();
    const other = { ...localTrack, id: "c", title: "C", audioUrl: "file:///c.mp3" };
    usePlayList.setState({ list: [other], playId: other.id });
    await leaving;
    await vi.waitFor(() => expect(audio.src).toBe(other.audioUrl));
    audio.currentTime = 25;
    audio.pause();
    await joinSyncplayRoomFromInvite({ host: params.serverHost, port: 443, room: "other" });
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.serverSend({ Hello: { username: "me" } });
    socket.serverSend({ Set: { biuRoom: { host: "boss" } } });
    delayed.resolve("blob:obsolete");
    await leaveSyncplayRoom();
    expect(usePlayList.getState().playId).toBe(other.id);
    expect(audio.src).toBe(other.audioUrl);
    expect(audio.currentTime).toBe(25);
    expect(audio.paused).toBe(true);
  });

  it("旧连接被新邀请取代后，迟到的超时不能关闭新房间", async () => {
    vi.useFakeTimers();
    FakeWebSocket.holdNext = true;
    const first = joinSyncplayRoom(params);
    await vi.advanceTimersByTimeAsync(0);
    await joinSyncplayRoomFromInvite({ host: params.serverHost, port: 443, room: "other" });
    await first;
    const socket = FakeWebSocket.instances.at(-1)!;
    socket.serverSend({ Hello: { username: "me", room: { name: "other" } } });
    socket.serverSend({ Set: { biuRoom: { host: "boss" } } });
    await vi.advanceTimersByTimeAsync(13_000);
    expect(useSyncplayStore.getState().status).toBe("connected");
    expect(useSyncplayStore.getState().room).toBe("other");
    expect(socket.readyState).toBe(1);
  });

  it("已接管的房间在掉线重连期间退出仍恢复入房前的会话", async () => {
    const socket = await joinAsListener();
    socket.onclose?.({ code: 1006 });
    expect(useSyncplayStore.getState().status).toBe("reconnecting");
    await leaveSyncplayRoom();
    expect(audio.currentTime).toBe(60);
    expect(audio.paused).toBe(false);
    expect(usePlayList.getState().playId).toBe(localTrack.id);
  });

  it.each([true, false])("听众离开后恢复原曲进度和暂停状态 paused=%s", async paused => {
    const local = { id: "local", type: "audio" as const, sid: 101, title: "本地列表 A" };
    const remote = { id: "remote", type: "audio" as const, sid: 102, title: "房间 B" };
    usePlayList.setState({ list: [local], playId: local.id });
    await vi.waitFor(() => expect(audio.paused).toBe(false));
    audio.currentTime = 60;
    if (paused) audio.pause();
    const socket = await joinFakeRoom();
    socket.serverSend({ Set: { biuRoom: { host: "boss", rate: 1.5 } } });
    audio.pause();
    usePlayList.setState({ list: [remote], playId: remote.id });
    await vi.waitFor(() => expect(audio.paused).toBe(false));
    audio.currentTime = 8;
    const play = vi.spyOn(audio, "play");

    await leaveSyncplayRoom();
    expect(usePlayList.getState().playId).toBe(local.id);
    expect(audio.currentTime).toBe(60);
    expect(audio.paused).toBe(paused);
    expect(audio.playbackRate).toBe(1);
    if (paused) expect(play).not.toHaveBeenCalled();
  });

  it.each(["boss", "me"])("房间倍速按旧值结算、按新值外推并在暂停时冻结，房主为 %s", async host => {
    const socket = await joinFakeRoom();
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    socket.serverSend({ Set: { biuRoom: { host, rate: 0.5 } } });
    socket.serverSend({ State: { playstate: { position: 5, paused: false } } });
    now.mockReturnValue(110_000);
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(10);
    if (host === "me") usePlayList.getState().setRate(2);
    else socket.serverSend({ Set: { biuRoom: { host, rate: 2 } } });
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(10);
    now.mockReturnValue(112_000);
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(14);
    socket.serverSend({ State: { playstate: { position: 14, paused: true } } });
    now.mockReturnValue(122_000);
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(14);
    socket.serverSend({ State: { playstate: { position: 0, paused: false, doSeek: true } } });
    now.mockReturnValue(125_000);
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(6);
  });

  it("兼容旧版房间的倍速消息，已播放的时间不受变速影响", async () => {
    const socket = await joinFakeRoom();
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    socket.serverSend({ State: { playstate: { position: 0, paused: false } } });
    now.mockReturnValue(105_000);
    socket.serverSend({
      Chat: {
        username: "boss",
        message: encodeRoomControl({ type: "state", host: "boss", admins: [], policy: "all", rate: 0.75 }),
      },
    });
    now.mockReturnValue(109_000);
    expect(getSyncplayHooks()?.getTarget()?.position).toBe(8);
  });

  it("新房间还没有倍速时，房主发布进房前的本地倍速", async () => {
    usePlayList.getState().setRate(1.5);
    const socket = await joinFakeRoom();
    socket.serverSend({ Set: { biuRoom: { host: "me", rate: null } } });
    expect(socket.sent.map(line => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        Set: expect.objectContaining({ biuRoomCmd: expect.objectContaining({ action: "settings", rate: 1.5 }) }),
      }),
    );
  });

  it("非房主退出房间后恢复进房前的播放模式、倍速与原生循环状态", async () => {
    usePlayList.setState({ playMode: PlayMode.Single, rate: 1.25 });
    audio.playbackRate = 1.25;
    audio.loop = true;

    const socket = await joinFakeRoom();
    socket.serverSend({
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
    expect(usePlayList.getState().rate).toBe(1.5);

    await leaveSyncplayRoom();
    expect(isSyncplayActive()).toBe(false);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(usePlayList.getState().rate).toBe(1.25);
    expect(audio.playbackRate).toBe(1.25);
    expect(audio.loop).toBe(true);
  });

  it("进房连接失败时恢复被 installHooks 关闭的原生单曲循环", async () => {
    usePlayList.setState({ playMode: PlayMode.Single });
    audio.loop = true;
    FakeWebSocket.failNext = true;

    await expect(
      joinSyncplayRoom({
        serverHost: "wss://room.test",
        serverPort: 443,
        username: "me",
        room: "room-1",
      }),
    ).rejects.toThrow();

    expect(isSyncplayActive()).toBe(false);
    expect(usePlayList.getState().playMode).toBe(PlayMode.Single);
    expect(audio.loop).toBe(true);
  });

  it("房主退出房间时保留自己设定的播放模式与倍速", async () => {
    const socket = await joinFakeRoom();
    socket.serverSend({
      Chat: {
        username: "me",
        message: encodeRoomControl({
          type: "state",
          host: "me",
          admins: [],
          policy: "all",
          playMode: PlayMode.Loop,
          rate: 1.5,
        }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("me");

    await leaveSyncplayRoom();
    expect(usePlayList.getState().playMode).toBe(PlayMode.Loop);
    expect(usePlayList.getState().rate).toBe(1.5);
  });

  it("第三方捎带的房主 claimAt 仍参与时间收敛，但权限字段只采纳房主本人的消息", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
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
    expect(useSyncplayStore.getState().hostName).toBe("zoe");

    // 官方服务器丢包时 bob 队列里捎带了 amy 更早的声明时间 claimAt=1000：房主应按时间收敛为 amy，
    // 但 bob 不是房主本人，不能借这条消息改掉管理员名单、点歌策略、播放模式或倍速
    socket.serverSend({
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
    expect(usePlayList.getState().playMode).toBe(PlayMode.Sequence);
    expect(usePlayList.getState().rate).toBe(1);

    // amy 本人随后发来自己的状态：完整应用她声明的权限设置
    socket.serverSend({
      Chat: {
        username: "amy",
        message: encodeRoomControl({
          type: "state",
          host: "amy",
          admins: ["helper"],
          policy: "admin",
          claimAt: 1000,
          playMode: PlayMode.Loop,
          rate: 1.5,
        }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("amy");
    expect(useSyncplayStore.getState().admins).toEqual(["helper"]);
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("admin");
    expect(usePlayList.getState().playMode).toBe(PlayMode.Loop);
    expect(usePlayList.getState().rate).toBe(1.5);
  });

  it("现房主本人发起房主移交时完整应用新房主与权限名单", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({
          type: "state",
          host: "zoe",
          admins: ["zoeAdmin"],
          policy: "all",
          claimAt: 2000,
        }),
      },
    });
    // transferRoomHost：由现房主 zoe 发送、host 为新房主 amy 的 state
    socket.serverSend({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({
          type: "state",
          host: "amy",
          admins: ["bob"],
          policy: "host",
          claimAt: 3000,
        }),
      },
    });
    expect(useSyncplayStore.getState().hostName).toBe("amy");
    expect(useSyncplayStore.getState().admins).toEqual(["bob"]);
    expect(useSyncplayStore.getState().songRequestPolicy).toBe("host");
  });

  it("成员列表已同步但未选出房主时，已离开成员的残留状态不会写入权限", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
      List: { "room-1": { zoe: { isReady: true }, me: { isReady: true } } },
    });
    expect(useSyncplayStore.getState().hostName).toBeUndefined();

    socket.serverSend({
      Set: {
        playlistChange: {
          user: "zoe",
          files: [
            encodeRoomControl({
              type: "state",
              host: "ghost",
              admins: ["ghost"],
              policy: "host",
              claimAt: 500,
            }),
          ],
        },
      },
    });

    expect(useSyncplayStore.getState().hostName).not.toBe("ghost");
    expect(useSyncplayStore.getState().admins).not.toContain("ghost");
    expect(useSyncplayStore.getState().songRequestPolicy).not.toBe("host");
  });

  it("同一帧里畸形类型的 Chat 不会中断后续正常消息，也不会进入聊天列表", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend(
      [
        JSON.stringify({ Chat: { username: "eve", message: { bad: true } } }),
        JSON.stringify({ Chat: { username: "friend", message: "大家好" } }),
      ].join("\n"),
    );

    const chat = useSyncplayStore.getState().chat;
    expect(chat).toHaveLength(1);
    expect(chat[0]).toMatchObject({ username: "friend", message: "大家好" });
  });

  it("playlistChange 混入非字符串条目时忽略异常项并保留有效曲目", async () => {
    const socket = await joinFakeRoom("me");
    const track = encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mD", title: "有效曲目" })!;
    socket.serverSend({
      Set: { playlistChange: { user: "friend", files: [123, null, track] } },
    });

    expect(useSyncplayStore.getState().playlist).toEqual([track]);
  });

  it("进房身份未定时不补全房间曲目元数据，确认是房客后才补全", async () => {
    vi.mocked(getWebInterfaceView).mockClear();
    const mvTrack = {
      id: "m1",
      type: "mv" as const,
      bvid: "BV1room411c7mD",
      cid: "cid-2",
      pageIndex: 2,
      title: "房间曲目",
    };
    const file = encodeSyncplayFile({
      type: "mv",
      bvid: mvTrack.bvid,
      cid: mvTrack.cid,
      pageIndex: mvTrack.pageIndex,
      title: mvTrack.title,
    })!;
    usePlayList.setState({ list: [mvTrack], playId: mvTrack.id });
    audio.src = "https://cdn.test/existing.m4s";

    const socket = await joinFakeRoom("me");
    socket.serverSend({ Set: { playlistChange: { user: "boss", files: [file] } } });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(getWebInterfaceView).not.toHaveBeenCalled();

    socket.serverSend({ Set: { biuRoom: { host: "boss" } } });
    await vi.waitFor(() => expect(getWebInterfaceView).toHaveBeenCalledWith({ bvid: mvTrack.bvid }));
  });

  it("房主进房不补全房间曲目元数据", async () => {
    vi.mocked(getWebInterfaceView).mockClear();
    const mvTrack = {
      id: "m1",
      type: "mv" as const,
      bvid: "BV1host411c7mD",
      cid: "cid-2",
      pageIndex: 2,
      title: "房主曲目",
    };
    const file = encodeSyncplayFile({
      type: "mv",
      bvid: mvTrack.bvid,
      cid: mvTrack.cid,
      pageIndex: mvTrack.pageIndex,
      title: mvTrack.title,
    })!;
    usePlayList.setState({ list: [mvTrack], playId: mvTrack.id });
    audio.src = "https://cdn.test/existing.m4s";

    const socket = await joinFakeRoom("me");
    socket.serverSend({ Set: { playlistChange: { user: "me", files: [file] } } });
    socket.serverSend({ Set: { biuRoom: { host: "me" } } });
    expect(useSyncplayStore.getState().hostName).toBe("me");
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(getWebInterfaceView).not.toHaveBeenCalled();
  });

  it("selectSyncplayIndex 对非房主拒绝发送 playlistIndex", async () => {
    const socket = await joinFakeRoom("me");
    const trackA = encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mD", title: "A" })!;
    const trackB = encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mE", title: "B" })!;
    useSyncplayStore.getState().setPlaylist([trackA, trackB], "zoe");
    useSyncplayStore.getState().setPlaylistIndex(0);
    useSyncplayStore.getState().setHostName("zoe");

    const beforeCount = socket.sent.length;
    selectSyncplayIndex(1);

    expect(socket.sent.length).toBe(beforeCount);
    expect(useSyncplayStore.getState().playlistIndex).toBe(0);
  });

  it("List 包含服务器其他房间时只保留本房间成员", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
      List: {
        "room-1": { me: {}, alice: {}, bob: {} },
        "5555": { stranger1: {}, stranger2: {}, me: {} },
      },
    });

    expect(useSyncplayStore.getState().members.map(m => m.name)).toEqual(["me", "alice", "bob"]);
  });

  it("Set.user 外房间用户加入/离开不混入本房间成员，也不触发房主重广播", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
      Chat: {
        username: "zoe",
        message: encodeRoomControl({ type: "state", host: "zoe", admins: [], policy: "all" }),
      },
    });
    socket.serverSend({
      Set: { user: { "room-member": { room: { name: "room-1" }, event: { joined: true } } } },
    });
    expect(useSyncplayStore.getState().members.map(m => m.name)).toContain("room-member");

    // 让本端成为房主以便观察 broadcastHostState 是否被外房间事件误触发
    useSyncplayStore.getState().setHostName("me");
    const countPlaylistChanges = () => socket.sent.filter(line => line.includes("playlistChange")).length;
    const before = countPlaylistChanges();

    socket.serverSend({
      Set: {
        user: {
          outsider: { room: { name: "5555" }, event: { joined: true } },
          "nobody-here": { room: { name: "5555" }, event: { left: true } },
        },
      },
    });

    expect(useSyncplayStore.getState().members.map(m => m.name)).toContain("room-member");
    expect(useSyncplayStore.getState().members.map(m => m.name)).not.toContain("outsider");
    expect(countPlaylistChanges()).toBe(before);

    // 外房间同名用户的 left 事件不会把本房间成员 zoe 移除
    socket.serverSend({
      Set: { user: { "room-member": { room: { name: "5555" }, event: { left: true } } } },
    });
    expect(useSyncplayStore.getState().members.map(m => m.name)).toContain("room-member");
  });

  it("房间单曲循环模式不启用原生 loop，房主播完按时间线回 0 重播且不切下一首", async () => {
    const socket = await joinFakeRoom("me");
    socket.serverSend({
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
      socket.serverSend({
        State: { playstate: { position: 199.5, paused: false }, ping: {} },
      });
      fakeAudio.currentTime = 199.8;
      fakeAudio.paused = false;

      const handled = getSyncplayHooks()?.onEnded();
      expect(handled).toBe(true);
      expect(nextSpy).not.toHaveBeenCalled();
      expect(audio.currentTime).toBe(0);
      expect(audio.paused).toBe(false);
      expect(audio.loop).toBe(false);

      const stateSends = socket.sent.filter(line => line.includes('"State"'));
      const lastState = (JSON.parse(stateSends.at(-1)!) as { State: { playstate: unknown } }).State;
      expect(lastState.playstate).toMatchObject({ position: 0, paused: false, doSeek: true });
    } finally {
      usePlayList.setState({ next: originalNext });
    }
  });

  it("房间单曲循环播完触发 audio ended 时重播当前曲而不是停住", async () => {
    await usePlayList.getState().init();
    const socket = await joinFakeRoom("me");
    socket.serverSend({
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

    const item = { id: "ended-loop-track", type: "audio" as const, sid: 43, title: "播完循环测试", duration: 200 };
    usePlayList.setState({ list: [item], playId: item.id, nextId: undefined });
    await new Promise(resolve => setTimeout(resolve, 20));

    const fakeAudio = audio as unknown as {
      duration: number;
      currentTime: number;
      paused: boolean;
    };
    fakeAudio.duration = 200;
    fakeAudio.currentTime = 200;
    fakeAudio.paused = true;

    const originalNext = usePlayList.getState().next;
    const nextSpy = vi.fn();
    usePlayList.setState({ next: nextSpy });

    try {
      socket.serverSend({
        State: { playstate: { position: 200, paused: false }, ping: {} },
      });

      // 房间关闭了原生 loop，正常走 audio.onended；此前 Single 模式直接 return 导致停住
      audio.onended?.(new Event("ended"));

      expect(nextSpy).not.toHaveBeenCalled();
      expect(audio.currentTime).toBe(0);
      expect(audio.paused).toBe(false);
      expect(audio.loop).toBe(false);

      const stateSends = socket.sent.filter(line => line.includes('"State"'));
      const lastState = (JSON.parse(stateSends.at(-1)!) as { State: { playstate: unknown } }).State;
      expect(lastState.playstate).toMatchObject({ position: 0, paused: false, doSeek: true });
    } finally {
      usePlayList.setState({ next: originalNext });
    }
  });
});
