import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { filesize } from "filesize";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { StorageSettings } from "@/pages/settings/storage-settings";
import { useModalStore } from "@/store/modal";
import { StoreNameMap } from "@shared/store";

const mocks = vi.hoisted(() => {
  const electron = {
    getStore: vi.fn(async () => undefined),
    setStore: vi.fn(async () => {}),
    clearStore: vi.fn(async () => {}),
    getStorageInfo: vi.fn(),
    clearStorage: vi.fn(),
  };
  (globalThis as any).window.electron = electron;
  return { toast: vi.fn(), electron };
});

vi.mock("@heroui/react", () => ({
  Button: ({ children, startContent, onPress, isDisabled, isLoading }: any) => (
    <button type="button" disabled={Boolean(isDisabled || isLoading)} onClick={onPress}>
      {startContent}
      {children}
    </button>
  ),
  Checkbox: ({ children, isSelected, onValueChange, isDisabled }: any) => (
    <label>
      <input
        type="checkbox"
        checked={Boolean(isSelected)}
        disabled={Boolean(isDisabled)}
        onChange={event => onValueChange?.(event.target.checked)}
      />
      {children}
    </label>
  ),
  Modal: ({ isOpen, children }: any) => (isOpen ? <div role="dialog">{children}</div> : null),
  ModalContent: ({ children }: any) => <div>{typeof children === "function" ? children(() => {}) : children}</div>,
  ModalHeader: ({ children }: any) => <div>{children}</div>,
  ModalBody: ({ children }: any) => <div>{children}</div>,
  ModalFooter: ({ children }: any) => <div>{children}</div>,
  addToast: mocks.toast,
}));

const MB = 1024 * 1024;

const makeInfo = (items: AppStorageItemInfo[]): AppStorageInfo => ({
  totalBytes: items.reduce((sum, item) => sum + item.bytes, 0),
  items,
});

const emptyInfo = makeInfo([
  { id: "audio", bytes: 0 },
  { id: "cover", bytes: 0 },
  { id: "videoFrames", bytes: 0 },
  { id: "lyrics", bytes: 0 },
  { id: "furigana", bytes: 0 },
  { id: "login", bytes: 0 },
]);

const storageInfo = makeInfo([
  { id: "audio", bytes: 3 * MB },
  { id: "cover", bytes: 2 * MB },
  { id: "videoFrames", bytes: 0 },
  { id: "lyrics", bytes: 4096 },
  { id: "furigana", bytes: MB },
  { id: "login", bytes: 512 },
]);

let electronMock: typeof mocks.electron;
let container: HTMLDivElement;
let root: Root | null = null;

const buttonByText = (text: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>("button")).find(button =>
    button.textContent?.includes(text),
  )!;

const checkboxFor = (name: string) => {
  const label = Array.from(container.querySelectorAll("label")).find(element => element.textContent?.includes(name));
  return label!.querySelector<HTMLInputElement>("input")!;
};

const isMarkedDanger = (name: string) => {
  const label = Array.from(container.querySelectorAll("label")).find(element => element.textContent?.includes(name));
  const nameElement = Array.from(label!.querySelectorAll("div")).find(element => element.textContent === name);
  return Boolean(nameElement?.classList.contains("text-danger"));
};

const itemNamesInOrder = () =>
  Array.from(container.querySelectorAll("label")).map(
    label => label.querySelector(".min-w-0 > div")?.textContent ?? "",
  );

async function mountStorageSettings() {
  root = createRoot(container);
  await act(async () => {
    root!.render(<StorageSettings />);
  });
}

async function openManageModal() {
  await act(async () => {
    buttonByText("管理").click();
  });
}

async function toggleCheckbox(name: string) {
  await act(async () => {
    checkboxFor(name).click();
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  electronMock = {
    getStore: vi.fn(async () => undefined),
    setStore: vi.fn(async () => {}),
    clearStore: vi.fn(async () => {}),
    getStorageInfo: vi.fn(async () => storageInfo),
    clearStorage: vi.fn(async () => ({
      info: emptyInfo,
      freedBytes: storageInfo.totalBytes,
      errors: [],
    })),
  };
  (globalThis as any).window.electron = electronMock;
  window.localStorage.clear();
  useModalStore.setState({ isConfirmModalOpen: false, confirmModalData: null });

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

test("显示整体占用与「管理」按钮，点开后默认只勾选音频与封面缓存", async () => {
  await mountStorageSettings();

  expect(container.textContent).toContain(`整体占用 ${filesize(storageInfo.totalBytes)}`);
  expect(buttonByText("管理").disabled).toBe(false);

  await openManageModal();

  expect(container.querySelector('[role="dialog"]')).not.toBeNull();
  expect(container.textContent).toContain("存储管理");
  expect(container.textContent).toContain("歌词缓存");
  expect(container.textContent).toContain("假名注音词典");
  expect(container.textContent).toContain("登录 Cookie 与账号状态");
  expect(container.textContent).toContain("搜索历史");
  expect(checkboxFor("播放音频缓存").checked).toBe(true);
  expect(checkboxFor("本地音乐封面缓存").checked).toBe(true);
  expect(checkboxFor("歌词缓存").checked).toBe(false);
  expect(checkboxFor("假名注音词典").checked).toBe(false);
  expect(checkboxFor("登录 Cookie 与账号状态").checked).toBe(false);
  expect(container.textContent).toContain(`已选 ${filesize(5 * MB)}`);

  expect(container.textContent).toContain("标红的数据清理后无法恢复");
  expect(isMarkedDanger("歌词缓存")).toBe(true);
  expect(isMarkedDanger("登录 Cookie 与账号状态")).toBe(true);
  expect(isMarkedDanger("外部歌单导入数据")).toBe(true);
  expect(isMarkedDanger("搜索历史")).toBe(true);
  expect(isMarkedDanger("播放音频缓存")).toBe(false);
  expect(isMarkedDanger("假名注音词典")).toBe(false);

  const names = itemNamesInOrder();
  expect(names).toEqual([
    "播放音频缓存",
    "本地音乐封面缓存",
    "视频歌词临时画面",
    "假名注音词典",
    "收藏夹与歌单缓存",
    "歌词缓存",
    "登录 Cookie 与账号状态",
    "外部歌单导入数据",
    "搜索历史",
  ]);
});

test("清理选中项默认只清理音频与封面缓存，清理后刷新占用并提示释放空间", async () => {
  const clearedInfo = makeInfo(
    storageInfo.items.map(item => (item.id === "audio" || item.id === "cover" ? { ...item, bytes: 0 } : item)),
  );
  electronMock.clearStorage.mockResolvedValueOnce({
    info: clearedInfo,
    freedBytes: 5 * MB,
    errors: [],
  });
  await mountStorageSettings();
  await openManageModal();

  await act(async () => {
    buttonByText("清理选中").click();
  });

  expect(electronMock.clearStorage).toHaveBeenCalledWith(["audio", "cover"]);
  expect(container.textContent).toContain(`整体占用 ${filesize(clearedInfo.totalBytes)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "清理完成",
    description: `已释放 ${filesize(5 * MB)} 空间`,
    color: "success",
  });
  expect(buttonByText("清理选中").disabled).toBe(true);
});

test("清理失败时保留占用信息并提示错误", async () => {
  electronMock.clearStorage.mockRejectedValueOnce(new Error("文件被占用"));
  await mountStorageSettings();
  await openManageModal();

  await act(async () => {
    buttonByText("清理选中").click();
  });

  expect(container.textContent).toContain(`整体占用 ${filesize(storageInfo.totalBytes)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "清理失败",
    description: "文件被占用",
    color: "danger",
  });
  expect(buttonByText("清理选中").disabled).toBe(false);
});

test("部分清理失败时展示警告与剩余占用", async () => {
  const partial = {
    info: makeInfo(storageInfo.items.map(item => (item.id === "audio" ? { ...item, bytes: 0 } : item))),
    freedBytes: 3 * MB,
    errors: ["清理本地音乐封面缓存失败: 文件被占用"],
  };
  electronMock.clearStorage.mockResolvedValueOnce(partial);
  await mountStorageSettings();
  await openManageModal();

  await act(async () => {
    buttonByText("清理选中").click();
  });

  expect(container.textContent).toContain(`整体占用 ${filesize(partial.info.totalBytes)}`);
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "存储已部分清理",
    description: `已释放 ${filesize(partial.freedBytes)} 空间；清理本地音乐封面缓存失败: 文件被占用`,
    color: "warning",
  });
});

test("没有可清理数据时禁用清理按钮", async () => {
  electronMock.getStorageInfo.mockResolvedValueOnce(emptyInfo);
  await mountStorageSettings();
  await openManageModal();

  expect(container.textContent).toContain(`整体占用 ${filesize(0)}`);
  expect(buttonByText("清理选中").disabled).toBe(true);
});

test("勾选登录 Cookie 与搜索历史会重置登录态并清理本地记录", async () => {
  const historyValue = JSON.stringify({
    state: { keyword: "hello", items: [{ value: "hello", time: 1 }] },
    version: 0,
  });
  window.localStorage.setItem("search-history", historyValue);
  const localBytes = ("search-history".length + historyValue.length) * 2;
  const clearedDiskInfo = makeInfo(
    storageInfo.items.map(item => (["audio", "cover", "login"].includes(item.id) ? { ...item, bytes: 0 } : item)),
  );
  electronMock.clearStorage.mockResolvedValueOnce({
    info: clearedDiskInfo,
    freedBytes: 5 * MB + 512,
    errors: [],
  });

  await mountStorageSettings();
  await openManageModal();
  await toggleCheckbox("登录 Cookie 与账号状态");
  await toggleCheckbox("搜索历史");

  await act(async () => {
    buttonByText("清理选中").click();
  });

  // 选中的内容包含无法恢复的数据，先弹二次确认，不直接清理
  expect(electronMock.clearStorage).not.toHaveBeenCalled();
  const confirmData = useModalStore.getState().confirmModalData;
  expect(useModalStore.getState().isConfirmModalOpen).toBe(true);
  expect(confirmData?.title).toBe("确认清理无法恢复的数据？");
  expect(confirmData?.type).toBe("danger");
  const confirmDescription = String(confirmData?.description ?? "");
  expect(confirmDescription).toContain("登录 Cookie 与账号状态");
  expect(confirmDescription).toContain("搜索历史");
  expect(window.localStorage.getItem("search-history")).toBe(historyValue);

  let confirmed = false;
  await act(async () => {
    confirmed = await confirmData!.onConfirm();
  });
  expect(confirmed).toBe(true);

  expect(electronMock.clearStorage).toHaveBeenCalledWith(["audio", "cover", "login"]);
  expect(electronMock.clearStore).toHaveBeenCalledWith(StoreNameMap.UserLoginInfo);
  expect(electronMock.clearStore).toHaveBeenCalledWith(StoreNameMap.BBPAccount);
  expect(electronMock.clearStore).toHaveBeenCalledWith(StoreNameMap.KugouAccount);
  expect(window.localStorage.getItem("search-history")).toBeNull();
  expect(mocks.toast).toHaveBeenCalledWith({
    title: "清理完成",
    description: `已释放 ${filesize(5 * MB + 512 + localBytes)} 空间`,
    color: "success",
  });
});

test("取消二次确认时不清理选中的无法恢复数据", async () => {
  await mountStorageSettings();
  await openManageModal();
  await toggleCheckbox("歌词缓存");

  await act(async () => {
    buttonByText("清理选中").click();
  });

  expect(electronMock.clearStorage).not.toHaveBeenCalled();
  expect(mocks.toast).not.toHaveBeenCalled();

  await act(async () => {
    useModalStore.getState().onConfirmModalOpenChange(false);
  });

  expect(electronMock.clearStorage).not.toHaveBeenCalled();
  expect(useModalStore.getState().isConfirmModalOpen).toBe(false);
  expect(buttonByText("清理选中").disabled).toBe(false);
});
