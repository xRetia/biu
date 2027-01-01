import { beforeEach, describe, expect, test, vi } from "vitest";

import { resolveFavoriteTarget } from "@/common/utils/fav-target";
import { getWebInterfaceView } from "@/service/web-interface-view";

vi.mock("@/service/web-interface-view", () => ({
  getWebInterfaceView: vi.fn(),
}));

const mockView = vi.mocked(getWebInterfaceView);

describe("resolveFavoriteTarget", () => {
  beforeEach(() => {
    mockView.mockReset();
  });

  test("视频优先使用队列里的 aid", async () => {
    await expect(resolveFavoriteTarget({ type: "mv", aid: "123", bvid: "BV1" })).resolves.toEqual({
      rid: "123",
      type: 2,
    });
    expect(mockView).not.toHaveBeenCalled();
  });

  test("aid 缺失时按 bvid 反查", async () => {
    mockView.mockResolvedValue({ code: 0, data: { aid: 456 } } as never);
    await expect(resolveFavoriteTarget({ type: "mv", bvid: "BV1" })).resolves.toEqual({ rid: "456", type: 2 });
    expect(mockView).toHaveBeenCalledWith({ bvid: "BV1" }, { skipGeetest: true });
  });

  test("无法解析视频 aid 时抛错而不是静默打开空弹窗", async () => {
    mockView.mockResolvedValue({ code: -404, data: null } as never);
    await expect(resolveFavoriteTarget({ type: "mv", bvid: "BV1" })).rejects.toThrow();
    await expect(resolveFavoriteTarget({ type: "mv" })).rejects.toThrow();
  });

  test("音频使用 sid，本地歌曲直接拒绝", async () => {
    await expect(resolveFavoriteTarget({ type: "audio", sid: 789 })).resolves.toEqual({ rid: "789", type: 12 });
    await expect(resolveFavoriteTarget({ type: "audio", source: "local" })).rejects.toThrow("本地歌曲");
  });
});
