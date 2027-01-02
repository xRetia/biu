import { act } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import SearchVideo from "@/pages/search/video-list";

const mocks = vi.hoisted(() => ({
  search: vi.fn(),
  toast: vi.fn(),
  settings: (selector: (state: { displayMode: string }) => unknown) => selector({ displayMode: "list" }),
}));
vi.mock("@/service/web-interface-search-type", () => ({ getWebInterfaceWbiSearchType: mocks.search }));
vi.mock("@heroui/react", () => ({ addToast: mocks.toast, Spinner: () => null }));
vi.mock("@/components/empty", () => ({ default: () => null }));
vi.mock("@/pages/search/video-list/search-header", () => ({ default: () => null }));
vi.mock("@/pages/search/video-list/list", () => ({ default: () => null }));
vi.mock("@/pages/search/video-list/grid-list", () => ({ default: () => null }));
vi.mock("@/store/modal", () => ({ useModalStore: { getState: () => ({}) } }));
vi.mock("@/store/play-list", () => ({ usePlayList: { getState: () => ({}) } }));
vi.mock("@/store/settings", () => ({ useSettings: mocks.settings }));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
});

afterEach(() => {
  document.body.innerHTML = "";
});

test.each([
  ["拦截器透传的 -352 错误", Object.assign(new Error("风控校验失败"), { code: -352 })],
  ["HTTP 412 携带的 -352 响应", { response: { data: { code: -352, message: "风控校验失败" } } }],
])("搜索页遇到%s时提示建议登录", async (_name, error) => {
  mocks.search.mockRejectedValue(error);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => root.render(<SearchVideo keyword="test" getScrollElement={() => null} />));

  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({
    title: "搜索触发 B 站风控，未登录状态更易触发，建议登录 B 站账号后重试",
    color: "danger",
  });
  await act(async () => root.unmount());
});

test("其它搜索失败仍提示加载失败", async () => {
  mocks.search.mockRejectedValue(new Error("network error"));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);

  await act(async () => root.render(<SearchVideo keyword="test" getScrollElement={() => null} />));

  expect(mocks.toast).toHaveBeenCalledExactlyOnceWith({ title: "加载失败", color: "danger" });
  await act(async () => root.unmount());
});
