import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import VideoApiSettings from "@/components/lyrics/video/api-settings";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@heroui/react", async () => {
  const actual = await vi.importActual<typeof import("@heroui/react")>("@heroui/react");
  return { ...actual, addToast: toast };
});

const settings = (patch: Partial<VideoLyricApiSettings> = {}): VideoLyricApiSettings => ({
  enabled: false,
  provider: "deepseek",
  baseUrl: "",
  providers: [
    { id: "deepseek", name: "DeepSeek", models: ["a"], site: "https://example.com/keys", model: "a", hasKey: false },
    { id: "custom", name: "自定义接口", models: [], site: "", model: "", hasKey: false },
  ],
  ...patch,
});
const api = vi.fn<NonNullable<VideoLyricAPI["api"]>>();
const saveApi = vi.fn<NonNullable<VideoLyricAPI["saveApi"]>>();
const testApi = vi.fn<NonNullable<VideoLyricAPI["testApi"]>>();
const forgetApi = vi.fn<NonNullable<VideoLyricAPI["forgetApi"]>>();
const openExternal = vi.fn();
let div: HTMLDivElement, root: Root;

const button = (name: string) => Array.from(div.querySelectorAll("button")).find(b => b.textContent?.includes(name))!;
const input = (label: string) => {
  const title = Array.from(div.querySelectorAll("label")).find(l => l.textContent?.startsWith(label));
  return div.querySelector<HTMLInputElement>("#" + CSS.escape(title?.htmlFor ?? ""))!;
};
async function type(label: string, value: string) {
  await act(async () => {
    const field = input(label);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const click = (name: string) => act(async () => button(name).click());

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  api.mockResolvedValue(settings());
  saveApi.mockImplementation(async update =>
    settings({
      enabled: update.enabled,
      provider: update.provider,
      baseUrl: update.baseUrl,
      providers: settings().providers.map(p =>
        p.id === update.provider ? { ...p, model: update.model, hasKey: true } : p,
      ),
    }),
  );
  testApi.mockResolvedValue();
  forgetApi.mockResolvedValue(settings());
  vi.stubGlobal("electron", { videoLyrics: { api, saveApi, testApi, forgetApi }, openExternal });
  div = document.createElement("div");
  document.body.append(div);
  root = createRoot(div);
});
afterEach(() => {
  act(() => root.unmount());
  div.remove();
  vi.unstubAllGlobals();
});
const open = () => act(async () => root.render(<VideoApiSettings />));

test("没填 Key 不能开启，保存后输入框清空，只显示已保存", async () => {
  await open();
  expect(button("保存并开启")).toBeDisabled();
  expect(input("API Key").type).toBe("password");
  await type("API Key", " my-key ");
  await click("保存并开启");
  expect(saveApi).toHaveBeenCalledWith({ enabled: true, provider: "deepseek", model: "a", baseUrl: "", key: "my-key" });
  expect(input("API Key").value).toBe("");
  expect(div.innerHTML).not.toContain("my-key");
  expect(input("API Key").placeholder).toContain("已保存");
  // 只改型号时不重发也不清掉 Key。
  await type("型号", "b");
  await click("保存并开启");
  expect(saveApi.mock.lastCall![0]).not.toHaveProperty("key");
  await click("删除 Key");
  expect(forgetApi).toHaveBeenCalledWith("deepseek");
  expect(saveApi).toHaveBeenCalledTimes(2);
  expect(button("删除 Key")).toBeUndefined();
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: "已改回本机识别" }));
});

test("换了接口地址要重新填 Key，只多一个斜杠不算", async () => {
  const providers = settings().providers.map(p => ({ ...p, model: "vl", hasKey: p.id === "custom" }));
  api.mockResolvedValue(settings({ provider: "custom", baseUrl: "https://one.example.com", providers }));
  await open();
  expect(input("API Key").placeholder).toContain("已保存");
  await type("接口地址", "https://ONE.example.com/v1/");
  expect(input("API Key").placeholder).toContain("已保存");
  // 主机名不分大小写，路径要分。
  await type("接口地址", "https://one.example.com/API");
  expect(input("API Key").placeholder).toContain("地址已更改");
  await type("接口地址", "https://two.example.com");
  expect(input("API Key").placeholder).toContain("地址已更改");
});

test("自定义接口可以不填 Key，但必须有地址和型号", async () => {
  api.mockResolvedValue(settings({ provider: "custom" }));
  await open();
  await type("型号", "qwen-vl");
  expect(button("保存并开启")).toBeDisabled();
  await type("接口地址", "http://localhost:11434");
  await click("保存并开启");
  expect(saveApi).toHaveBeenCalledWith({
    enabled: true,
    provider: "custom",
    model: "qwen-vl",
    baseUrl: "http://localhost:11434",
  });
});

test("测试连接只用填写的内容，不保存，失败时说明是哪一家、为什么", async () => {
  await open();
  await type("API Key", "k");
  testApi.mockRejectedValueOnce("API Key 无效或没有权限");
  await click("测试连接");
  expect(testApi).toHaveBeenCalledWith({ enabled: false, provider: "deepseek", model: "a", baseUrl: "", key: "k" });
  expect(saveApi).not.toHaveBeenCalled();
  expect(div.querySelector('[role="alert"]')).toHaveTextContent("API Key 无效或没有权限");
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "连接失败：DeepSeek a", description: "API Key 无效或没有权限" }),
  );
  // 填写的 Key 还在，改好后可以直接再试。
  expect(input("API Key").value).toBe("k");
  await click("测试连接");
  expect(div.querySelector('[role="alert"]')).toBeNull();
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: "填写的内容还没有保存" }));
});

test("只换了型号、没有填新 Key 时，测试成功后也提醒还没有保存", async () => {
  const providers = settings().providers.map(p => ({ ...p, hasKey: true }));
  api.mockResolvedValue(settings({ enabled: true, providers }));
  await open();
  await click("测试连接");
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: undefined }));
  await type("型号", "another");
  await click("测试连接");
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: "填写的内容还没有保存" }));
});

test("关掉开关时不保存表单里没确认的内容", async () => {
  const providers = settings().providers.map(p => ({ ...p, hasKey: p.id === "deepseek" }));
  api.mockResolvedValue(settings({ enabled: true, providers }));
  await open();
  await type("型号", "没确认的型号");
  await act(async () => div.querySelector<HTMLInputElement>('input[role="switch"]')!.click());
  expect(saveApi).toHaveBeenCalledWith({ enabled: false, provider: "deepseek", model: "a", baseUrl: "" });
  expect(input("型号").value).toBe("没确认的型号");
});
