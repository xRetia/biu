import moment from "moment";
import { beforeEach, describe, expect, test, vi } from "vitest";

import { requestInterceptors, warmRefreshCookieCheck } from "@/service/request/request-interceptors";

const session = vi.hoisted(() => {
  let state: { nextCheckRefreshTime?: number } = {};
  return {
    setState: (patch: Partial<{ nextCheckRefreshTime?: number }>) => {
      state = { ...state, ...patch };
    },
    state: () => state,
    useToken: {
      getState: () => state,
      setState: (patch: Partial<{ nextCheckRefreshTime?: number }>) => {
        state = { ...state, ...patch };
      },
    },
  };
});

const cookieMock = vi.hoisted(() => ({ refreshCookie: vi.fn() }));

vi.mock("@/store/token", () => ({ useToken: session.useToken }));
vi.mock("@/common/utils/cookie", () => ({ refreshCookie: cookieMock.refreshCookie }));

const TWO_DAYS = 2 * 24 * 3600;

function expectNextCheckIsTwoDaysFromNow() {
  const now = moment().unix();
  const value = session.state().nextCheckRefreshTime ?? 0;
  expect(value).toBeGreaterThanOrEqual(now + TWO_DAYS - 5);
  expect(value).toBeLessThanOrEqual(now + TWO_DAYS + 5);
}

beforeEach(() => {
  session.setState({ nextCheckRefreshTime: undefined });
  cookieMock.refreshCookie.mockReset();
});

describe("启动预热刷新 Cookie 的收尾", () => {
  test("刷新完成且没有请求 await 时也会把下次检查推迟到 2 天后", async () => {
    const deferred = Promise.withResolvers<unknown>();
    cookieMock.refreshCookie.mockReturnValue(deferred.promise);
    const before = moment().unix();

    warmRefreshCookieCheck();

    expect(session.state().nextCheckRefreshTime).toBeGreaterThanOrEqual(before + 29);
    expect(session.state().nextCheckRefreshTime).toBeLessThanOrEqual(before + 31);

    deferred.resolve("ok");
    await vi.waitFor(expectNextCheckIsTwoDaysFromNow);

    warmRefreshCookieCheck();
    expect(cookieMock.refreshCookie).toHaveBeenCalledTimes(1);
  });

  test("刷新失败时不会产生未处理的 rejection，并同样推迟到 2 天后", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    cookieMock.refreshCookie.mockRejectedValue(new Error("network down"));

    warmRefreshCookieCheck();

    await vi.waitFor(expectNextCheckIsTwoDaysFromNow);
    expect(warn).toHaveBeenCalled();
  });

  test("刷新同步抛错也能正常收尾", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    cookieMock.refreshCookie.mockImplementation(() => {
      throw new Error("sync failure");
    });

    warmRefreshCookieCheck();

    await vi.waitFor(expectNextCheckIsTwoDaysFromNow);
  });

  test("请求拦截器会等待进行中的刷新完成后再放行", async () => {
    const deferred = Promise.withResolvers<unknown>();
    cookieMock.refreshCookie.mockReturnValue(deferred.promise);
    warmRefreshCookieCheck();
    let resolved = false;
    const config = { skipRefreshCheck: false } as any;

    const pending = requestInterceptors(config).then(result => {
      resolved = true;
      return result;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);

    deferred.resolve("ok");
    await expect(pending).resolves.toBe(config);
    expectNextCheckIsTwoDaysFromNow();
  });

  test("刷新失败时请求仍会继续发出", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    cookieMock.refreshCookie.mockRejectedValue(new Error("network down"));
    const config = { skipRefreshCheck: false } as any;

    await expect(requestInterceptors(config)).resolves.toBe(config);
    expect(cookieMock.refreshCookie).toHaveBeenCalledTimes(1);
    expectNextCheckIsTwoDaysFromNow();
  });

  test("下次检查时间未到时不会重复刷新", () => {
    session.setState({ nextCheckRefreshTime: moment().add(1, "hour").unix() });

    warmRefreshCookieCheck();

    expect(cookieMock.refreshCookie).not.toHaveBeenCalled();
  });
});
