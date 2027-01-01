// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// 用内存中的 Durable Object 上下文测试两种部署共用的房间逻辑，不启动服务器。
vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown) {}
  },
}));

it("BiuRoom 新旧协议变速都先按旧速结算，暂停冻结，切曲保留倍速", async () => {
  // Worker 使用独立 tsconfig 和运行时类型，不把它们引入客户端的 DOM 类型环境。
  const modulePath = "../biuroom/src/room.ts";
  const { SyncRoom } = await import(modulePath);
  const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
  const room = new SyncRoom(
    {
      blockConcurrencyWhile: vi.fn(),
      storage: { put: vi.fn() },
      getWebSockets: () => [],
    },
    {},
  );
  const host = { username: "me" };
  Object.assign(room.state, { host: host.username, paused: false, playlist: ["A", "B"], playlistIndex: 0 });

  now.mockReturnValue(105_000);
  await room.handleBiuCommand({}, host, { action: "settings", rate: 0.5 });
  expect(room.getPosition()).toBe(5);
  now.mockReturnValue(115_000);
  expect(room.getPosition()).toBe(10);
  room.applyLegacySFields("[[BIU]]S?r=2", false, true);
  expect(room.getPosition()).toBe(10);
  now.mockReturnValue(118_000);
  expect(room.getPosition()).toBe(16);
  Object.assign(room.state, { position: 16, paused: true });
  now.mockReturnValue(125_000);
  await room.handleBiuCommand({}, host, { action: "settings", rate: 1.5 });
  now.mockReturnValue(127_000);
  expect(room.getPosition()).toBe(16);
  room.handlePlaylistIndex({}, host, { index: 1 });
  now.mockReturnValue(129_000);
  expect(room.getPosition()).toBe(3);
});

function createFakeRoomContext() {
  const sockets: any[] = [];
  const storage = {
    get: vi.fn(async () => undefined),
    put: vi.fn(async () => undefined),
    setAlarm: vi.fn(async () => undefined),
    deleteAlarm: vi.fn(async () => undefined),
  };
  const ctx = {
    blockConcurrencyWhile: vi.fn(),
    storage,
    getWebSockets: () => sockets,
    setWebSocketAutoResponse: vi.fn(),
    waitUntil: vi.fn(),
    acceptWebSocket: vi.fn(),
  };
  return { ctx, sockets, storage };
}

function createFakeSocket() {
  const sent: any[] = [];
  let attachment: any = null;
  let closed = false;
  let closeCode: number | null = null;
  const ws: any = {
    readyState: 1,
    sent,
    get closed() {
      return closed;
    },
    get closeCode() {
      return closeCode;
    },
    send(data: string) {
      sent.push(JSON.parse(data));
    },
    close(code?: number, reason?: string) {
      closed = true;
      closeCode = code ?? 1000;
      ws.readyState = 3;
      void reason;
    },
    terminate() {
      ws.close(1006, "");
    },
    serializeAttachment(value: unknown) {
      attachment = value === null || value === undefined ? null : JSON.parse(JSON.stringify(value));
    },
    deserializeAttachment() {
      return attachment === null ? null : JSON.parse(JSON.stringify(attachment));
    },
  };
  return ws;
}

describe("BiuRoom 房间生命周期与服务器分享链接", () => {
  async function createRoom() {
    const modulePath = "../biuroom/src/room.ts";
    const { SyncRoom } = await import(modulePath);
    const { ctx, sockets, storage } = createFakeRoomContext();
    const room: any = new SyncRoom(ctx, {});
    room.roomName = "room-1";
    room.state.publicOrigin = "wss://biumusic.xyz";
    return { room, sockets, storage };
  }

  function hello(overrides: Record<string, unknown> = {}) {
    return {
      username: "me",
      realversion: "1.7.5",
      room: { name: "room-1" },
      biu: { room: "room-1", create: true },
      ...overrides,
    };
  }

  it("未创建的房间拒绝「不创建式」加入并提示房间不存在", async () => {
    const { room, sockets } = await createRoom();
    const ws = createFakeSocket();
    sockets.push(ws);
    await room.handleHello(ws, hello({ biu: { room: "room-1", create: false } }));

    expect(ws.sent).toContainEqual({ Error: { message: "房间不存在" } });
    expect(ws.closed).toBe(true);
    expect(room.state.inviteToken).toBeNull();
  });

  it("创建房间下发服务器生成的分享链接，邀请凭证可加入，空房超时销毁后提示房间不存在", async () => {
    const { room, sockets } = await createRoom();
    const creatorWs = createFakeSocket();
    sockets.push(creatorWs);
    await room.handleHello(creatorWs, hello());

    const token = room.state.inviteToken as string;
    expect(token).toMatch(/^[0-9a-f]{32}$/);
    const auth = creatorWs.sent.find((message: any) => message?.Set?.biuRoom)?.Set.biuRoom;
    expect(auth.shareLink).toContain("https://www.biumusic.xyz/share.html?");
    expect(auth.shareLink).toContain(`invite=${token}`);
    expect(auth.shareDeepLink).toContain("biu://room?");
    expect(auth.shareDeepLink).toContain(`invite=${token}`);

    const guestWs = createFakeSocket();
    sockets.push(guestWs);
    await room.handleHello(
      guestWs,
      hello({ username: "guest", biu: { room: "room-1", create: false, invite: token } }),
    );
    expect(guestWs.closed).toBe(false);
    expect(room.members().map((member: any) => member.meta.username)).toEqual(["me", "guest"]);

    const badWs = createFakeSocket();
    sockets.push(badWs);
    await room.handleHello(
      badWs,
      hello({ username: "bad", biu: { room: "room-1", create: false, invite: "0000000000000000" } }),
    );
    expect(badWs.sent).toContainEqual({ Error: { message: "邀请链接已失效" } });

    await room.webSocketClose(creatorWs, 1000, "");
    await room.webSocketClose(guestWs, 1000, "");
    expect(room.state.emptySince).toEqual(expect.any(Number));

    room.state.emptySince = Date.now() - 31_000;
    await room.alarm();
    expect(room.state.inviteToken).toBeNull();
    expect(room.state.playlist).toEqual([]);

    const lateWs = createFakeSocket();
    sockets.push(lateWs);
    await room.handleHello(lateWs, hello({ username: "late", biu: { room: "room-1", create: false, invite: token } }));
    expect(lateWs.sent).toContainEqual({ Error: { message: "房间不存在" } });
  });
});
