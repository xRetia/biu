import { beforeEach, describe, expect, test, vi } from "vitest";

type HeartbeatResponse = { code: number; message: string; ttl: number };
type ApiMock = (data: Record<string, any>, params: Record<string, any>) => Promise<HeartbeatResponse>;

const mocks = vi.hoisted(() => ({
  clickWebH5: vi.fn<ApiMock>(async () => ({ code: 0, message: "0", ttl: 1 })),
  heartbeat: vi.fn<ApiMock>(async () => ({ code: 0, message: "0", ttl: 1 })),
  settings: { reportPlayHistory: true },
}));

vi.mock("@/service/click-interface-click-web-h5", () => ({ postClickInterfaceClickWebH5: mocks.clickWebH5 }));
vi.mock("@/service/click-interface-web-heartbeat", () => ({ postClickInterfaceWebHeartbeat: mocks.heartbeat }));
vi.mock("@/store/user", () => ({ useUser: { getState: () => ({ user: { mid: 123 } }) } }));
vi.mock("@/store/settings", () => ({ useSettings: { getState: () => mocks.settings } }));

import { beginPlayReport, endPlayReport, reportHeartbeat } from "@/common/utils/play-report";

const item = {
  id: "track-1",
  type: "mv" as const,
  aid: 100,
  bvid: "BV1test",
  cid: 200,
  duration: 240,
};

const lastHeartbeat = () => mocks.heartbeat.mock.calls.at(-1)! as [Record<string, any>, Record<string, any>];

beforeEach(() => {
  endPlayReport();
  mocks.clickWebH5.mockClear();
  mocks.heartbeat.mockClear();
  mocks.settings.reportPlayHistory = true;
});

describe("播放进度上报", () => {
  test("播放结束上报 played_time=-1 并标记完整时长", async () => {
    await beginPlayReport(item);
    await reportHeartbeat(item, 239.4, 239.4, 4);
    const [body, params] = lastHeartbeat();
    expect(body.played_time).toBe(-1);
    expect(body.play_type).toBe(4);
    expect(body.video_duration).toBe(240);
    expect(body.last_play_progress_time).toBe(240);
    expect(body.max_play_progress_time).toBe(240);
    expect(params.w_playedtime).toBe(-1);
    expect(params.w_video_duration).toBe(240);
  });

  test("结束上报立即清空会话也不会丢失", async () => {
    const pending = reportHeartbeat(item, 239.4, 239.4, 4);
    endPlayReport();
    await pending;
    const [body] = lastHeartbeat();
    expect(body.played_time).toBe(-1);
    expect(body.play_type).toBe(4);
  });

  test("拖动跳过的进度不计入真实播放时长", async () => {
    await beginPlayReport(item);
    await reportHeartbeat(item, 10, 239.4, 1);
    await reportHeartbeat(item, 12.4, 239.4, 0);
    await reportHeartbeat(item, 12.6, 239.4, 2);
    const [body, params] = lastHeartbeat();
    expect(body.play_type).toBe(2);
    expect(body.played_time).toBe(12);
    expect(body.realtime).toBe(2);
    expect(body.real_played_time).toBe(2);
    expect(params.w_realtime).toBe(2);
    expect(params.w_real_played_time).toBe(2);
  });

  test("暂停后再次播放上报继续播放", async () => {
    await beginPlayReport(item);
    await reportHeartbeat(item, 10, 239.4, 1);
    await reportHeartbeat(item, 12, 239.4, 2);
    await reportHeartbeat(item, 12, 239.4, 1);
    expect(lastHeartbeat()[0].play_type).toBe(3);
  });

  test("关闭上报后不再发送心跳", async () => {
    mocks.settings.reportPlayHistory = false;
    await beginPlayReport(item);
    await reportHeartbeat(item, 10, 239.4, 1);
    expect(mocks.heartbeat).not.toHaveBeenCalled();
  });
});
