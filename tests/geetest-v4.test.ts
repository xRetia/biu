import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { geetestInterceptors } from "@/service/request/response-interceptors";

const mocks = vi.hoisted(() => ({ register: vi.fn(), validate: vi.fn(), retry: vi.fn(), toast: vi.fn() }));
vi.mock("@/service/gaia-vgate", () => ({
  postGaiaVGateRegister: mocks.register,
  postGaiaVGateValidate: mocks.validate,
}));
vi.mock("axios", async () => ({ ...(await vi.importActual<typeof import("axios")>("axios")), default: mocks.retry }));
vi.mock("@heroui/react", () => ({ addToast: mocks.toast }));

const v4Result = { lot_number: "lot", captcha_output: "output", pass_token: "pass", gen_time: "1700000000" };
const setCookie = vi.fn();
type Handlers = Record<"ready" | "success" | "error" | "close", () => void>;

/** 模拟第 4 代极验：窗口显示后执行 act，代替用户操作 */
const mockGeetest4 = (act: (on: Handlers) => void, result: typeof v4Result | false = v4Result) => {
  const on = {} as Handlers;
  const destroy = vi.fn();
  const init = vi.fn((_config: Geetest4InitOptions, callback: (captcha: Geetest4Captcha) => void) => {
    callback({
      onReady: cb => (on.ready = cb),
      onSuccess: cb => (on.success = cb),
      onError: cb => (on.error = cb),
      onClose: cb => (on.close = cb),
      showCaptcha: () => act(on),
      getValidate: () => result,
      destroy,
    });
    on.ready();
  });
  window.initGeetest4 = init;
  return { init, destroy };
};

const blocked = () =>
  ({
    data: { code: -352, message: "风控校验失败", data: { v_voucher: "voucher" } },
    config: { url: "/x/test", params: { mid: 1 } },
  }) as never;

beforeEach(() => {
  vi.stubGlobal("electron", { getCookie: vi.fn().mockResolvedValue("csrf"), setCookie });
  mocks.register.mockResolvedValue({
    code: 0,
    message: "OK",
    data: { type: "geetest4", token: "token", geetest: { gt: "captcha-id", challenge: "challenge" } },
  });
  mocks.validate.mockResolvedValue({ code: 0, message: "OK", data: { is_valid: 1, grisk_id: "risk" } });
  mocks.retry.mockResolvedValue({ data: { code: 0 } });
});

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  document.querySelectorAll("script").forEach(script => script.remove());
  Reflect.deleteProperty(window, "initGeetest4");
  Reflect.deleteProperty(window, "initGeetest");
});

test("B 站下发第 4 代极验时，用它的参数调起，通过后重试原请求", async () => {
  const { init, destroy } = mockGeetest4(on => on.success());

  await expect(geetestInterceptors(blocked())).resolves.toEqual({ data: { code: 0 } });

  expect(init.mock.calls[0][0]).toMatchObject({ captchaId: "captcha-id", product: "bind", protocol: "https://" });
  expect(mocks.validate).toHaveBeenCalledExactlyOnceWith({ token: "token", csrf: "csrf", ...v4Result });
  expect(mocks.retry).toHaveBeenCalledExactlyOnceWith({ url: "/x/test", params: { mid: 1, gaia_vtoken: "risk" } });
  expect(setCookie).toHaveBeenCalledWith("x-bili-gaia-vtoken", "risk");
  expect(destroy).toHaveBeenCalledOnce();
});

test.each([
  ["用户关闭窗口", (on: Handlers) => on.close(), v4Result],
  ["极验报错", (on: Handlers) => on.error(), v4Result],
  ["没有拿到结果", (on: Handlers) => on.success(), false as const],
])("%s时返回原响应，不提交也不重试", async (_name, act, result) => {
  mockGeetest4(act, result);
  const response = blocked();

  await expect(geetestInterceptors(response)).resolves.toBe(response);
  expect(mocks.validate).not.toHaveBeenCalled();
  expect(mocks.retry).not.toHaveBeenCalled();
});

test.each([
  ["校验码非 0", { code: 100001, message: "验证码校验失败", data: null }],
  ["未返回 grisk_id", { code: 0, message: "OK", data: { is_valid: 1, grisk_id: "" } }],
])("B 站不认可结果（%s）时提示登录并透传原始 -352 错误", async (_name, validateRes) => {
  mockGeetest4(on => on.success());
  mocks.validate.mockResolvedValue(validateRes);
  const response = blocked();

  await expect(geetestInterceptors(response)).rejects.toMatchObject({ code: -352, message: "风控校验失败" });
  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
    title: "验证未通过，未登录状态更易触发 B 站风控，建议登录 B 站账号后重试",
    color: "danger",
  });
  expect(mocks.retry).not.toHaveBeenCalled();
});

test("脚本从内容安全策略放行的地址加载，加载失败时提示用户", async () => {
  const response = blocked();
  const pending = geetestInterceptors(response);
  const script = await vi.waitFor(() => {
    const element = document.querySelector<HTMLScriptElement>("script[src*=geetest]");
    expect(element).not.toBeNull();
    return element!;
  });
  expect(script.src).toBe("https://static.geetest.com/v4/gt4.js");
  script.onerror?.(new Event("error"));

  await expect(pending).resolves.toBe(response);
  expect(mocks.toast).toHaveBeenCalledWith({ title: "Failed to load Geetest script", color: "danger" });
});

test("第 3 代极验的提交内容保持不变", async () => {
  mocks.register.mockResolvedValue({
    code: 0,
    message: "OK",
    data: { type: "geetest", token: "token", geetest: { gt: "gt", challenge: "challenge" } },
  });
  window.initGeetest = (_config, callback) => {
    const noop = () => captcha;
    const captcha = {
      onReady: noop,
      onError: noop,
      onClose: noop,
      onSuccess: (cb: () => void) => (queueMicrotask(cb), captcha),
      getValidate: () => ({ geetest_challenge: "c2", geetest_validate: "v", geetest_seccode: "s" }),
    } as unknown as Parameters<typeof callback>[0];
    callback(captcha);
  };

  await geetestInterceptors(blocked());

  expect(mocks.validate).toHaveBeenCalledExactlyOnceWith({
    token: "token",
    csrf: "csrf",
    challenge: "c2",
    validate: "v",
    seccode: "s",
  });
});
