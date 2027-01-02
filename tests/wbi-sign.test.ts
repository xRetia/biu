import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const getUserInfoMock = vi.fn();

vi.mock("@/service/user-info", () => ({
  getUserInfo: (...args: unknown[]) => getUserInfoMock(...args),
}));

function navBody(imgKey: string, subKey: string) {
  return {
    code: 0,
    data: {
      wbi_img: {
        img_url: `https://i0.hdslb.com/bfs/wbi/${imgKey}.png`,
        sub_url: `https://i0.hdslb.com/bfs/wbi/${subKey}.png`,
      },
    },
  };
}

// vi.resetModules() 之后必须动态导入，保证被测模块与 useUser 属于同一批新模块实例
async function loadModules() {
  const [wbiSign, { useUser }] = await Promise.all([import("@/service/request/wbi-sign"), import("@/store/user")]);
  return { encodeParamsWbi: wbiSign.encodeParamsWbi, useUser };
}

beforeEach(() => {
  // user store 的 persist 会经 window.electron 同步加密 store，测试环境补桩
  (window as unknown as { electron: Record<string, unknown> }).electron = {
    ...((window as unknown as { electron?: Record<string, unknown> }).electron ?? {}),
    setStore: vi.fn().mockResolvedValue(undefined),
    clearStore: vi.fn().mockResolvedValue(undefined),
  };
  getUserInfoMock.mockReset();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-02T08:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetModules();
});

describe("WBI 签名键缓存", () => {
  test("未登录时同一轮换周期内只拉取一次 nav", async () => {
    getUserInfoMock.mockResolvedValue(navBody("img-key-1", "sub-key-1"));
    const { encodeParamsWbi } = await loadModules();

    await encodeParamsWbi({ a: 1 });
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await encodeParamsWbi({ b: 2 });

    expect(getUserInfoMock).toHaveBeenCalledTimes(1);
  });

  test("超过 12 小时后重新拉取签名键", async () => {
    getUserInfoMock.mockResolvedValue(navBody("img-key-1", "sub-key-1"));
    const { encodeParamsWbi } = await loadModules();

    await encodeParamsWbi({ a: 1 });
    await vi.advanceTimersByTimeAsync(13 * 60 * 60 * 1000);
    await encodeParamsWbi({ b: 2 });

    expect(getUserInfoMock).toHaveBeenCalledTimes(2);
  });

  test("拉取失败的空键不缓存，下一次请求会重试", async () => {
    getUserInfoMock.mockRejectedValueOnce(new Error("network"));
    const { encodeParamsWbi } = await loadModules();

    const failed = await encodeParamsWbi({ a: 1 });
    expect(failed).not.toHaveProperty("w_rid");

    getUserInfoMock.mockResolvedValue(navBody("img-key-2", "sub-key-2"));
    await encodeParamsWbi({ b: 2 });

    expect(getUserInfoMock).toHaveBeenCalledTimes(2);
  });

  test("登录态直接使用用户信息里的 wbi_img", async () => {
    const { encodeParamsWbi, useUser } = await loadModules();
    useUser.setState({
      user: {
        wbi_img: {
          img_url: "https://i0.hdslb.com/bfs/wbi/user-img-key.png",
          sub_url: "https://i0.hdslb.com/bfs/wbi/user-sub-key.png",
        },
      } as never,
    });

    await encodeParamsWbi({ a: 1 });

    expect(getUserInfoMock).not.toHaveBeenCalled();
  });
});
