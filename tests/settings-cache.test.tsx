import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { filesize } from "filesize";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { CacheSettings } from "@/pages/settings/cache-settings";

const mocks = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock("@heroui/react", () => ({
  Button: ({ children, startContent, onPress, isDisabled, isLoading }: any) => (
    <button type="button" disabled={Boolean(isDisabled || isLoading)} onClick={onPress}>
      {startContent}
      {children}
    </button>
  ),
  addToast: mocks.toast,
}));

const emptyCache: AppCacheInfo = {
  totalBytes: 0,
  clearableBytes: 0,
  lyricsBytes: 0,
  furiganaBytes: 0,
  audioBytes: 0,
  coverBytes: 0,
};

const cacheWithData: AppCacheInfo = {
  totalBytes: 12 * 1024 * 1024,
  clearableBytes: 10 * 1024 * 1024,
  lyricsBytes: 4 * 1024 * 1024,
  furiganaBytes: 5 * 1024 * 1024,
  audioBytes: 3 * 1024 * 1024,
  coverBytes: 2 * 1024 * 1024,
};

let electronMock: {
  getAppCacheInfo: ReturnType<typeof vi.fn>;
  clearAppCache: ReturnType<typeof vi.fn>;
};
let container: HTMLDivElement;
let root: Root | null = null;

const buttonByText = (text: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button =>
    button.textContent?.includes(text),
  )!;

async function mountCacheSettings() {
  root = createRoot(container);
  await act(async () => {
    root!.render(<CacheSettings />);
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  electronMock = {
    getAppCacheInfo: vi.fn(async () => cacheWithData),
    clearAppCache: vi.fn(async () => ({
      info: emptyCache,
      freedBytes: cacheWithData.clearableBytes,
      errors: [],
    })),
  };
  (globalThis as any).window.electron = electronMock;

  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
  vi.unstubAllGlobals();
});

test("显示缓存占用与清理内容，清理后刷新占用并提示释放空间", async () => {
  await mountCacheSettings();

  expect(container.textContent).toContain("清理内容：自动歌词缓存、假名注音下载数据、播放音频缓存、本地音乐封面缓存");
  expect(container.textContent).toContain("不会清理 Cookie、登录状态、个人设置或下载文件");
  expect(container.textContent).toContain(`占用 ${filesize(cacheWithData.totalBytes)}`);

  const clearButton = buttonByText("清理缓存");
  await act(async () => {
    clearButton.click();
  });

  expect(electronMock.clearAppCache).toHaveBeenCalledTimes(1);
  expect(container.textContent).toContain(`占用 ${filesize(0)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "缓存已清理",
    description: `已释放 ${filesize(cacheWithData.clearableBytes)} 空间`,
    color: "success",
  });
  expect(clearButton.disabled).toBe(true);
});

test("清理失败时保留占用信息并提示错误", async () => {
  electronMock.clearAppCache.mockRejectedValueOnce(new Error("文件被占用"));
  await mountCacheSettings();

  const clearButton = buttonByText("清理缓存");
  await act(async () => {
    clearButton.click();
  });

  expect(container.textContent).toContain(`占用 ${filesize(cacheWithData.totalBytes)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "清理缓存失败",
    description: "文件被占用",
    color: "danger",
  });
  expect(clearButton.disabled).toBe(false);
});

test("部分缓存清理失败时展示警告与剩余占用", async () => {
  const partial = {
    info: { ...emptyCache, totalBytes: 1024 * 1024 },
    freedBytes: cacheWithData.clearableBytes - 1024 * 1024,
    errors: ["清理假名注音下载数据失败: 文件被占用"],
  };
  electronMock.clearAppCache.mockResolvedValueOnce(partial);
  await mountCacheSettings();

  const clearButton = buttonByText("清理缓存");
  await act(async () => {
    clearButton.click();
  });

  expect(container.textContent).toContain(`占用 ${filesize(partial.info.totalBytes)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "缓存已部分清理",
    description: `已释放 ${filesize(partial.freedBytes)} 空间；清理假名注音下载数据失败: 文件被占用`,
    color: "warning",
  });
});

test("只剩手动歌词与逐曲设置时禁用清理按钮", async () => {
  electronMock.getAppCacheInfo.mockResolvedValueOnce({
    ...emptyCache,
    totalBytes: 4096,
    clearableBytes: 0,
  });
  await mountCacheSettings();

  expect(container.textContent).toContain(`占用 ${filesize(4096)}`);
  expect(buttonByText("清理缓存").disabled).toBe(true);
});
