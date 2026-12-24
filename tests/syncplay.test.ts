import { describe, expect, it } from "vitest";

import {
  decodeSyncplayFile,
  encodeSyncplayFile,
  isSameSyncplayName,
  syncplayFileForTrack,
} from "@/common/utils/syncplay-file";
import {
  SyncplayPingTracker,
  SyncplayProtocolClient,
  type SyncplayOutgoing,
  type SyncplayStatePayload,
} from "@/common/utils/syncplay-protocol";
import {
  canControlPlayback,
  canHostControl,
  canRequestSongs,
  decodeRoomControl,
  decodeRoomProfile,
  encodeRoomControl,
  encodeRoomProfile,
  isRoomControlEntry,
  preferHostClaim,
} from "@/common/utils/syncplay-room-control";

describe("syncplay 曲目编码", () => {
  it("编码后可以还原出关键字段，并且足够紧凑", () => {
    const file = encodeSyncplayFile({
      type: "mv",
      bvid: "BV1xx411c7mD",
      cid: "123",
      pageIndex: 2,
      title: "测试歌曲",
      ownerName: "UP主",
      cover: "//i0.hdslb.com/bfs/archive/a.jpg",
      duration: 245.6,
    });
    expect(file!.startsWith("biu://3/")).toBe(true);
    expect(file!.length).toBeLessThan(200);
    const decoded = decodeSyncplayFile(file);
    expect(decoded).toMatchObject({
      type: "mv",
      bvid: "BV1xx411c7mD",
      cid: "123",
      pageIndex: 2,
      title: "测试歌曲",
    });
    expect(encodeSyncplayFile({ type: "mv", bvid: "BV1xx411c7mD", title: "x" })!.length).toBeLessThan(60);
  });

  it("单P 不携带 cid，多P 保留 cid 与分P", () => {
    const single = decodeSyncplayFile(encodeSyncplayFile({ type: "mv", bvid: "BV1", cid: "999", title: "单P" }));
    expect(single?.cid).toBeUndefined();
    expect(single?.pageIndex).toBeUndefined();
    const multi = decodeSyncplayFile(
      encodeSyncplayFile({ type: "mv", bvid: "BV1", cid: "999", pageIndex: 3, title: "多P" }),
    );
    expect(multi?.cid).toBe("999");
    expect(multi?.pageIndex).toBe(3);
  });

  it("兼容 v2 编码", () => {
    const body = Buffer.from("m|BV1|123|2|标题").toString("base64url");
    expect(decodeSyncplayFile(`biu://2/${body}`)).toMatchObject({
      type: "mv",
      bvid: "BV1",
      cid: "123",
      pageIndex: 2,
      title: "标题",
    });
  });

  it("音频曲目以 sid 标识", () => {
    const file = encodeSyncplayFile({ type: "audio", sid: 42, title: "音频", duration: 100 });
    expect(file!.startsWith("biu://3/")).toBe(true);
    expect(decodeSyncplayFile(file)).toMatchObject({ type: "audio", sid: 42, title: "音频" });
  });

  it("兼容旧版 biu:// 格式", () => {
    const legacy =
      "biu://mv/BV1xx411c7mD/2?" +
      encodeURIComponent(
        JSON.stringify({
          v: 1,
          type: "mv",
          bvid: "BV1xx411c7mD",
          cid: "123",
          pageIndex: 2,
          title: "测试歌曲",
          ownerName: "UP主",
          duration: 246,
        }),
      ) +
      "#" +
      encodeURIComponent("测试歌曲");
    expect(decodeSyncplayFile(legacy)).toMatchObject({
      type: "mv",
      bvid: "BV1xx411c7mD",
      cid: "123",
      pageIndex: 2,
      title: "测试歌曲",
      ownerName: "UP主",
      duration: 246,
    });
  });

  it("非 Biu 生成的文件名解析为 undefined", () => {
    expect(decodeSyncplayFile("some-movie.mkv")).toBeUndefined();
    expect(decodeSyncplayFile("biu://mv/BV1?not-json")).toBeUndefined();
    expect(decodeSyncplayFile("biu://2/***")).toBeUndefined();
    expect(decodeSyncplayFile(undefined)).toBeUndefined();
  });

  it("忽略标题尾部的差异做匹配", () => {
    const a = encodeSyncplayFile({ type: "mv", bvid: "BV1", title: "A" });
    const b = encodeSyncplayFile({ type: "mv", bvid: "BV1", title: "B" });
    expect(isSameSyncplayName(a, b)).toBe(true);
    expect(isSameSyncplayName(a, "other")).toBe(false);
  });

  it("生成 Syncplay 文件信息", () => {
    const info = syncplayFileForTrack({ type: "mv", bvid: "BV1", title: "t", duration: 12.4 });
    expect(info!.duration).toBe(12);
    expect(info!.size).toBe(0);
    expect(decodeSyncplayFile(info!.name)?.bvid).toBe("BV1");
    expect(syncplayFileForTrack({ type: "mv", title: "本地音乐" })).toBeUndefined();
  });

  it("20 首长标题歌曲总长度不超过服务器上限", () => {
    const titles = Array.from({ length: 20 }, (_, i) => `非常长的中文歌曲标题测试示例第${i}首`);
    const total = titles
      .map(
        (title, i) =>
          encodeSyncplayFile({ type: "mv", bvid: `BV1xx411c7${String(i).padStart(2, "0")}`, pageIndex: 1, title })!,
      )
      .reduce((sum, file) => sum + file.length, 0);
    expect(total).toBeLessThan(3000);
  });

  it("150 首歌曲总长度仍在服务器 10000 字符上限内", () => {
    let total = 0;
    for (let i = 0; i < 150; i++) {
      const file = encodeSyncplayFile({
        type: "mv",
        bvid: `BV1xx411c7${String(i).padStart(3, "0")}`,
        pageIndex: 1,
        title: "中文歌曲标题示例",
      });
      total += file!.length;
    }
    expect(total).toBeLessThan(9960);
  });
});

describe("Syncplay 协议客户端", () => {
  const createClient = () => {
    const sent: SyncplayOutgoing[] = [];
    const states: SyncplayStatePayload[] = [];
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
      onStateApplied: state => states.push(state),
    });
    return { client, sent, states };
  };

  it("握手携带共享播放列表等特性", () => {
    const { client, sent } = createClient();
    client.connect();
    expect(sent[0].Hello).toMatchObject({
      username: "biuUser",
      room: { name: "biu-room" },
      realversion: "1.7.5",
      features: { sharedPlaylists: true, chat: true, uiMode: "GUI" },
    });
  });

  it("收到服务端 State 后只回复 ping，不回写房间状态", () => {
    const { client, sent, states } = createClient();
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 1000.5, serverRtt: 0 },
        playstate: { position: 10, paused: false, doSeek: false, setBy: "other" },
      },
    });
    expect(states).toHaveLength(1);
    expect(states[0].playstate?.paused).toBe(false);
    expect(client.getRoomPaused()).toBe(false);
    expect(client.getRoomPosition()).toBeGreaterThanOrEqual(10);
    const reply = sent.at(-1)?.State as Record<string, unknown>;
    expect(reply.ping).toMatchObject({ latencyCalculation: 1000.5 });
    // 自动回复只带 ping，避免把本端推算的位置/暂停状态覆盖到服务端
    expect(reply.playstate).toBeUndefined();
    expect(reply.ignoringOnTheFly).toBeUndefined();
  });

  it("收到强制广播时回传 server 计数且不带 playstate", () => {
    const { client, sent } = createClient();
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 1001 },
        playstate: { position: 5, paused: true, doSeek: true, setBy: "me" },
        ignoringOnTheFly: { server: 1 },
      },
    });
    const reply = sent.at(-1)?.State as Record<string, unknown>;
    expect(reply.ignoringOnTheFly).toEqual({ server: 1 });
    expect(reply.playstate).toBeUndefined();
  });

  it("本端控制上报带 stateChange 并在后续回复附带 client 计数", () => {
    const { client, sent } = createClient();
    client.reportLocalState({ position: 12, paused: true, doSeek: true, stateChange: true });
    const first = sent.at(-1)?.State as Record<string, unknown>;
    expect(first.playstate).toEqual({ position: 12, paused: true, doSeek: true });
    expect(first.ignoringOnTheFly).toEqual({ client: 1 });

    client.handleIncoming({
      State: { ping: { latencyCalculation: 1 }, playstate: { position: 0, paused: true } },
    });
    const second = sent.at(-1)?.State as Record<string, unknown>;
    // 未收到服务端回声前，后续回复继续携带 client 计数且不带 playstate
    expect(second.ignoringOnTheFly).toEqual({ client: 1 });
    expect(second.playstate).toBeUndefined();
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 2 },
        playstate: { position: 0, paused: true },
        ignoringOnTheFly: { client: 1 },
      },
    });
    const third = sent.at(-1)?.State as Record<string, unknown>;
    expect(third.ignoringOnTheFly).toBeUndefined();
    expect(third.playstate).toBeUndefined();
  });

  it("收到服务端 State 后用本地实际进度回复，供服务端校准房间位置", () => {
    const sent: SyncplayOutgoing[] = [];
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
      getLocalPlaystate: () => ({ position: 12.5, paused: false }),
    });
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 1000 },
        playstate: { position: 10, paused: false, doSeek: false, setBy: "other" },
      },
    });
    const reply = sent.at(-1)?.State as Record<string, unknown>;
    expect(reply.playstate).toEqual({ position: 12.5, paused: false });

    client.handleIncoming({ Hello: { username: "biuUser", room: { name: "biu-room" } } });
    client.heartbeat();
    const heartbeat = sent.at(-1)?.State as Record<string, unknown>;
    expect(heartbeat.playstate).toEqual({ position: 12.5, paused: false });
  });

  it("本端控制上报会立即乐观更新房间时间线，避免回声前被旧状态回退", () => {
    const sent: SyncplayOutgoing[] = [];
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
    });
    client.handleIncoming({
      State: { playstate: { position: 10, paused: true, doSeek: false, setBy: "other" } },
    });
    expect(client.getRoomPaused()).toBe(true);
    client.reportLocalState({ position: 10, paused: false, doSeek: true, stateChange: true });
    expect(client.getRoomPaused()).toBe(false);
    expect(client.getRoomPosition()).toBeGreaterThanOrEqual(10);
    expect(client.room?.doSeek).toBe(true);
  });

  it("等待本端回声期间忽略其他人触发的强制广播，不冲掉刚发出的控制", () => {
    const sent: SyncplayOutgoing[] = [];
    const states: SyncplayStatePayload[] = [];
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
      onStateApplied: state => states.push(state),
    });
    client.reportLocalState({ position: 10, paused: false, doSeek: true, stateChange: true });
    // 其他人的控制触发强制广播（只有 server 计数，没有本端 client 计数）：不能覆盖本端刚发的播放状态
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 1 },
        playstate: { position: 0, paused: true, doSeek: true, setBy: "other" },
        ignoringOnTheFly: { server: 1 },
      },
    });
    expect(states).toHaveLength(0);
    expect(client.getRoomPaused()).toBe(false);
    const reply = sent.at(-1)?.State as Record<string, unknown>;
    expect(reply.ignoringOnTheFly).toEqual({ server: 1, client: 1 });

    // 服务端回声带回本端 client 计数后才接受并清除忽略
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 2 },
        playstate: { position: 10.2, paused: false, setBy: "biuUser" },
        ignoringOnTheFly: { server: 1, client: 1 },
      },
    });
    expect(states).toHaveLength(1);
    expect(client.getRoomPaused()).toBe(false);
  });

  it("本地未就绪时只回 ping；显式控制上报优先于本地进度", () => {
    const sent: SyncplayOutgoing[] = [];
    const localState: { value?: { position: number; paused: boolean } } = {};
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
      getLocalPlaystate: () => localState.value,
    });
    client.handleIncoming({
      State: { ping: { latencyCalculation: 1000 }, playstate: { position: 10, paused: false } },
    });
    expect((sent.at(-1)?.State as Record<string, unknown>).playstate).toBeUndefined();

    localState.value = { position: 11, paused: false };
    client.reportLocalState({ position: 3, paused: true, doSeek: true, stateChange: true });
    const control = sent.at(-1)?.State as Record<string, unknown>;
    expect(control.playstate).toEqual({ position: 3, paused: true, doSeek: true });
    expect(control.ignoringOnTheFly).toEqual({ client: 1 });

    client.handleIncoming({
      State: {
        ping: { latencyCalculation: 1001 },
        playstate: { position: 3, paused: true },
        ignoringOnTheFly: { client: 1 },
      },
    });
    const after = sent.at(-1)?.State as Record<string, unknown>;
    expect(after.playstate).toEqual({ position: 11, paused: false });
  });

  it("连续控制上报不会被 clientIgnoring 计数拦截", () => {
    const sent: SyncplayOutgoing[] = [];
    const client = new SyncplayProtocolClient({
      username: "biuUser",
      room: "biu-room",
      send: message => sent.push(message),
    });
    client.reportLocalState({ position: 1, paused: false, doSeek: true, stateChange: true });
    client.reportLocalState({ position: 2, paused: true, doSeek: true, stateChange: true });
    const second = sent.at(-1)?.State as Record<string, unknown>;
    expect(second.playstate).toEqual({ position: 2, paused: true, doSeek: true });
    expect(second.ignoringOnTheFly).toEqual({ client: 2 });
  });

  it("房间位置推算不叠加延迟补偿，避免进度被逐轮推高", () => {
    const { client } = createClient();
    const now = Date.now();
    client.handleIncoming({
      State: {
        ping: { latencyCalculation: now / 1000, clientLatencyCalculation: now / 1000 - 0.5, serverRtt: 0 },
        playstate: { position: 10, paused: false, doSeek: false, setBy: "other" },
      },
    });
    // 旧实现会把 forwardDelay(≈0.25s) 叠进位置推算，导致上报位置逐轮偏高
    expect(client.getRoomPosition(now + 20)).toBeLessThan(10.06);
  });

  it("服务端广播的 doSeek 会通知同步引擎", () => {
    const { client, states } = createClient();
    client.handleIncoming({
      State: { playstate: { position: 3, paused: false, doSeek: true } },
    });
    expect(states[0].playstate?.doSeek).toBe(true);
    expect(client.room?.doSeek).toBe(true);
  });

  it("延迟估算取最小差值并平滑", () => {
    const tracker = new SyncplayPingTracker();
    tracker.receiveServerTimestamp(100, 0.2, 100.1);
    expect(tracker.getRtt()).toBeCloseTo(0.1, 5);
    expect(tracker.getForwardDelay()).toBeGreaterThanOrEqual(0);
    tracker.reset();
    expect(tracker.getRtt()).toBe(0);
  });

  it("异常大的延迟样本（时钟不同步）不会把推算位置推偏", () => {
    const tracker = new SyncplayPingTracker();
    tracker.receiveServerTimestamp(100, 0, 100.1);
    const before = tracker.getForwardDelay();
    // 模拟两台设备时钟差 30 秒
    tracker.receiveServerTimestamp(100, 0, 130);
    expect(tracker.getForwardDelay()).toBe(before);
    expect(tracker.getRtt()).toBeCloseTo(0.1, 5);
    expect(tracker.getForwardDelay()).toBeLessThanOrEqual(0.5);
  });
});

describe("一起听房间权限", () => {
  it("房主状态消息可往返解析", () => {
    const encoded = encodeRoomControl({
      type: "state",
      host: "房主 1",
      admins: ["管理员A", "管理员B"],
      policy: "admin",
    });
    expect(encoded.length).toBeLessThanOrEqual(150);
    expect(decodeRoomControl(encoded)).toEqual({
      type: "state",
      host: "房主 1",
      admins: ["管理员A", "管理员B"],
      policy: "admin",
    });
  });

  it("长中文昵称的房主状态不超过 150 字符", () => {
    const encoded = encodeRoomControl({
      type: "state",
      host: "房主房主房主房主房主房主房主房主",
      admins: ["管理员管理员管理员管理员", "管理员管理员管理员管理员", "管理员管理员管理员管理员"],
      policy: "all",
    });
    expect(encoded.length).toBeLessThanOrEqual(150);
    expect(decodeRoomControl(encoded)?.type).toBe("state");
  });

  it("权限/移交指令可解析，普通聊天不受影响", () => {
    expect(decodeRoomControl(encodeRoomControl({ type: "policy", policy: "host" }))).toEqual({
      type: "policy",
      policy: "host",
    });
    expect(decodeRoomControl(encodeRoomControl({ type: "transfer", target: "小明" }))).toEqual({
      type: "transfer",
      target: "小明",
    });
    expect(decodeRoomControl("普通聊天")).toBeUndefined();
    expect(decodeRoomControl("[[BIU]]X")).toBeUndefined();
  });

  it("房主状态可携带播放模式、倍速与房主声明时间", () => {
    const encoded = encodeRoomControl({
      type: "state",
      host: "房主",
      admins: [],
      policy: "all",
      playMode: 3,
      rate: 1.25,
      claimAt: 1798000000123,
    });
    expect(decodeRoomControl(encoded)).toEqual({
      type: "state",
      host: "房主",
      admins: [],
      policy: "all",
      playMode: 3,
      rate: 1.25,
      claimAt: 1798000000123,
    });
  });

  it("非法的播放模式与倍速被忽略", () => {
    const decoded = decodeRoomControl("[[BIU]]S?h=房主&a=&p=all&m=9&r=5");
    expect(decoded?.type).toBe("state");
    expect(decoded).toMatchObject({ host: "房主", policy: "all" });
    expect(decoded && "playMode" in decoded ? decoded.playMode : undefined).toBeUndefined();
    expect(decoded && "rate" in decoded ? decoded.rate : undefined).toBeUndefined();
  });

  it("点歌权限按策略判断", () => {
    const state = { host: "房主", admins: ["管理员"], policy: "admin" as const };
    expect(canRequestSongs(state, "房主")).toBe(true);
    expect(canRequestSongs(state, "管理员")).toBe(true);
    expect(canRequestSongs(state, "房员")).toBe(false);
    expect(canRequestSongs({ ...state, policy: "all" }, "房员")).toBe(true);
    expect(canRequestSongs({ ...state, policy: "host" }, "管理员")).toBe(false);
  });

  it("房主和管理员可以控制播放", () => {
    const state = { host: "房主", admins: ["管理员"], policy: "all" as const };
    expect(canControlPlayback(state, "房主")).toBe(true);
    expect(canControlPlayback(state, "管理员")).toBe(true);
    expect(canControlPlayback(state, "房员")).toBe(false);
    expect(canControlPlayback({ host: undefined, admins: [], policy: "all" }, "任何人")).toBe(true);
  });

  it("房主冲突按成员顺序或昵称字典序确定性收敛", () => {
    expect(preferHostClaim("B", "A", ["A", "B"], true)).toBe(false);
    expect(preferHostClaim("A", "B", ["A", "B"], true)).toBe(true);
    expect(preferHostClaim("New", "A", ["A"], true)).toBe(false);
    expect(preferHostClaim("A", "New", ["A"], true)).toBe(true);
    expect(preferHostClaim("aaa", "zzz", [], false)).toBe(true);
    expect(preferHostClaim("zzz", "aaa", [], false)).toBe(false);
    expect(preferHostClaim("A", "A", ["A"], true)).toBe(false);
  });

  it("切歌与拖动进度只允许房主，管理员也不可", () => {
    const state = { host: "房主", admins: ["管理员"], policy: "all" as const };
    expect(canHostControl(state, "房主")).toBe(true);
    expect(canHostControl(state, "管理员")).toBe(false);
    expect(canHostControl(state, "房员")).toBe(false);
    expect(canHostControl({ host: undefined, admins: [], policy: "all" }, "任何人")).toBe(true);
  });
});

describe("一起听成员资料", () => {
  it("头像资料可编码与解析，普通曲目不视为控制条目", () => {
    const encoded = encodeRoomProfile({
      name: "小明",
      face: "https://i0.hdslb.com/bfs/face/abc.jpg@48w_48h_1c.avif",
    });
    expect(isRoomControlEntry(encoded)).toBe(true);
    expect(decodeRoomProfile(encoded)).toEqual({
      name: "小明",
      face: "https://i0.hdslb.com/bfs/face/abc.jpg@48w_48h_1c.avif",
    });
    expect(decodeRoomProfile("biu://mv/BV1?x=1")).toBeUndefined();
    expect(isRoomControlEntry("biu://mv/BV1?x=1")).toBe(false);
    expect(decodeRoomControl(encoded)).toBeUndefined();
  });

  it("头像资料仅保留 http(s) 头像地址，忽略非链接协议", () => {
    expect(decodeRoomProfile(encodeRoomProfile({ name: "甲", face: "http://i0.hdslb.com/a.jpg" }))?.face).toBe(
      "http://i0.hdslb.com/a.jpg",
    );
    expect(decodeRoomProfile(encodeRoomProfile({ name: "乙", face: "javascript:alert(1)" }))).toEqual({
      name: "乙",
      face: undefined,
    });
    expect(decodeRoomProfile(encodeRoomProfile({ name: "丙", face: "data:text/html,x" }))).toEqual({
      name: "丙",
      face: undefined,
    });
  });
});
