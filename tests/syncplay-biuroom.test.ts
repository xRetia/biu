// @vitest-environment node
import { expect, it, vi } from "vitest";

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
