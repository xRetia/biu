import { beforeEach, describe, expect, test, vi } from "vitest";

import type { MatchResultItem } from "@/service/external-playlist-match";

const mocks = vi.hoisted(() => ({
  postFavFolderBatchDeal: vi.fn(),
  postFavFolderDeal: vi.fn(),
  postFavFolderAdd: vi.fn(),
}));

vi.mock("@/service/fav-folder-deal", () => ({
  postFavFolderBatchDeal: mocks.postFavFolderBatchDeal,
  postFavFolderDeal: mocks.postFavFolderDeal,
}));

vi.mock("@/service/fav-folder-add", () => ({
  postFavFolderAdd: mocks.postFavFolderAdd,
}));

import { addExternalFavItems } from "@/service/external-playlist-fav";

const makeMatch = (aid: number): MatchResultItem => ({
  song: { title: `歌${aid}`, artist: "歌手", duration: 200 },
  score: 1,
  matched: true,
  source: "bili-search",
  searchFailed: false,
  bvid: `BV${aid}`,
  aid,
  biliTitle: `歌${aid}`,
  biliAuthor: "UP",
});

describe("外部歌单后台收藏写入安全边界", () => {
  beforeEach(() => {
    mocks.postFavFolderBatchDeal.mockReset();
    mocks.postFavFolderDeal.mockReset();
    mocks.postFavFolderAdd.mockReset();
  });

  test("批量接口遇到 v_voucher 风控时不回退逐条、不弹极验，剩余全部标记失败并返回 blocked", async () => {
    mocks.postFavFolderBatchDeal.mockResolvedValueOnce({ code: 0, data: { v_voucher: "voucher-1" } });
    const items = Array.from({ length: 60 }, (_, i) => makeMatch(i + 1));
    const failed: number[] = [];

    const result = await addExternalFavItems(123, items, undefined, { onFailed: item => failed.push(item.aid) });

    expect(result.blocked).toBe(true);
    expect(result.successCount).toBe(0);
    expect(result.failedCount).toBe(60);
    expect(failed).toHaveLength(60);
    expect(mocks.postFavFolderDeal).not.toHaveBeenCalled();
    expect(mocks.postFavFolderBatchDeal).toHaveBeenCalledTimes(1);
  });

  test("HTTP 412 业务错误抛错时停止写入，不持续重试或换接口", async () => {
    mocks.postFavFolderBatchDeal.mockRejectedValueOnce({
      message: "Request failed with status code 412",
      response: { status: 412 },
    });
    const items = [makeMatch(1), makeMatch(2)];

    const result = await addExternalFavItems(123, items);

    expect(result).toEqual({ successCount: 0, failedCount: 2, blocked: true });
    expect(mocks.postFavFolderDeal).not.toHaveBeenCalled();
    expect(mocks.postFavFolderBatchDeal).toHaveBeenCalledTimes(1);
  });

  test("批量接口明确不受支持（HTTP 404）时才回退逐条 deal，且逐条传 skipGeetest", async () => {
    mocks.postFavFolderBatchDeal.mockRejectedValueOnce({
      message: "Request failed with status code 404",
      response: { status: 404 },
    });
    mocks.postFavFolderDeal.mockResolvedValue({ code: 0, message: "0" });
    const items = [makeMatch(1), makeMatch(2)];

    const result = await addExternalFavItems(123, items);

    expect(result).toEqual({ successCount: 2, failedCount: 0 });
    expect(mocks.postFavFolderDeal).toHaveBeenCalledTimes(2);
    expect(mocks.postFavFolderDeal.mock.calls[0][1]).toEqual({ skipGeetest: true });
  });

  test("逐条 deal 中途遇到 -352 验证要求时立即停止剩余条目并如实报告", async () => {
    mocks.postFavFolderBatchDeal.mockRejectedValueOnce({ response: { status: 405 } });
    mocks.postFavFolderDeal
      .mockResolvedValueOnce({ code: 0, message: "0" })
      .mockResolvedValueOnce({ code: -352, message: "风控", data: { v_voucher: "v2" } });
    const items = [makeMatch(1), makeMatch(2), makeMatch(3), makeMatch(4)];

    const result = await addExternalFavItems(123, items);

    expect(result).toEqual({ successCount: 1, failedCount: 3, blocked: true });
    expect(mocks.postFavFolderDeal).toHaveBeenCalledTimes(2);
  });

  test("权限/风控业务码（-403）不换接口重试", async () => {
    mocks.postFavFolderBatchDeal.mockResolvedValueOnce({ code: -403, message: "权限不足" });
    const result = await addExternalFavItems(123, [makeMatch(1), makeMatch(2)]);

    expect(result).toEqual({ successCount: 0, failedCount: 2, blocked: true });
    expect(mocks.postFavFolderDeal).not.toHaveBeenCalled();
  });

  test("shouldStop 命中时中途停止，不把未尝试项标记失败", async () => {
    let stop = false;
    mocks.postFavFolderBatchDeal.mockImplementation(async () => {
      stop = true;
      return { code: 0, message: "0" };
    });
    const items = Array.from({ length: 60 }, (_, i) => makeMatch(i + 1));
    const failed: number[] = [];

    const result = await addExternalFavItems(123, items, undefined, {
      shouldStop: () => stop,
      onFailed: item => failed.push(item.aid),
    });

    expect(result).toEqual({ successCount: 50, failedCount: 0, stopped: true });
    expect(failed).toEqual([]);
    expect(mocks.postFavFolderBatchDeal).toHaveBeenCalledTimes(1);
  });
});
