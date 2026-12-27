import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { CollectionType } from "@/common/constants/collection";
import Downloads from "@/pages/download-list";
import DownloadModal from "@/pages/video-collection/download-select-modal";

const mocks = vi.hoisted(() => ({
  params: { id: "42" },
  get: vi.fn(),
  favorites: vi.fn(),
  add: vi.fn(),
  confirm: vi.fn(),
  clear: vi.fn(),
  list: vi.fn(),
  close: vi.fn(),
}));

vi.mock("react-router", () => ({ useParams: vi.fn(() => mocks.params) }));
vi.mock("@/service/request", () => ({ apiRequest: { get: mocks.get } }));
vi.mock("@/common/utils/fav", () => ({ getAllFavMedia: mocks.favorites }));
vi.mock("@/store/settings", () => ({ useSettings: vi.fn(() => "downloads") }));
vi.mock("@/store/modal", () => ({ useModalStore: vi.fn(() => mocks.confirm) }));
vi.mock("@/components/image", () => ({ default: () => null }));
vi.mock("@/components/empty", () => ({ default: () => null }));
vi.mock("@/components/scroll-container", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@/pages/download-list/actions", () => ({ default: () => null }));
vi.mock("@/pages/download-list/progress", () => ({ default: () => null }));
vi.mock("@heroui/react", () => {
  const wrap = ({ children }: PropsWithChildren) => children;
  return {
    addToast: vi.fn(),
    Modal: ({ isOpen, children }: PropsWithChildren<{ isOpen: boolean }>) => (isOpen ? children : null),
    ModalHeader: wrap,
    ModalContent: wrap,
    ModalFooter: wrap,
    ModalBody: wrap,
    Checkbox: wrap,
    Chip: wrap,
    Spinner: () => null,
    Tab: () => null,
    Tabs: ({ onSelectionChange }: { onSelectionChange: (key: string) => void }) => (
      <button type="button" onClick={() => onSelectionChange("audio")}>
        音频
      </button>
    ),
    Button: ({ onPress, isDisabled, children }: PropsWithChildren<{ onPress: () => void; isDisabled?: boolean }>) => (
      <button type="button" disabled={isDisabled} onClick={onPress}>
        {children}
      </button>
    ),
  };
});

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  mocks.params.id = "42";
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", {
    addMediaDownloadTaskList: mocks.add,
    clearMediaDownloadTaskList: mocks.clear,
    getMediaDownloadTaskList: mocks.list,
    syncMediaDownloadTaskList: () => () => {},
  });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

const button = (label: string) => Array.from(container.querySelectorAll("button")).find(el => el.textContent === label);
const click = async (label: string) => {
  await act(async () => button(label)!.click());
};

const renderModal = async (
  type = CollectionType.VideoSeries,
  outputFileType: MediaDownloadOutputFileType = "audio",
  isOpen = true,
) => {
  const props = { type, outputFileType, seriesMid: 17, isOpen, onOpenChange: mocks.close };
  await act(async () => root.render(<DownloadModal {...props} />));
};

const page = (num: number, total: number, names: string[]) => ({
  code: 0,
  data: {
    page: { num, size: 2, total },
    archives: names.map(name => ({ title: name, bvid: `BV${name}`, pic: "cover" })),
  },
});

test.each(["audio", "video"] as const)("系列批量下载 %s 请求系列全部分页，不会误下同号合集", async output => {
  mocks.get.mockImplementation(async (url, { params }) => {
    if (url === "/x/space/fav/season/list") {
      return { code: 0, data: { medias: [{ title: "错误合集", bvid: "other", cover: "wrong" }] } };
    }
    return params.pn === 1 ? page(1, 3, ["a", "b"]) : page(2, 3, ["c"]);
  });
  await renderModal(CollectionType.VideoSeries, output);
  expect(mocks.get).toHaveBeenCalledTimes(2);
  for (const pn of [1, 2]) {
    expect(mocks.get).toHaveBeenNthCalledWith(pn, "/x/series/archives", {
      params: { series_id: 42, mid: 17, pn, ps: 30, sort: "desc" },
    });
  }
  await click("下载");
  expect(mocks.add).toHaveBeenCalledWith(
    ["a", "b", "c"].map(title => ({
      title,
      bvid: `BV${title}`,
      cover: "cover",
      outputFileType: output,
    })),
  );
});

test("系列后续页失败时不提供残缺列表，重试成功后才可提交", async () => {
  mocks.get.mockResolvedValueOnce(page(1, 3, ["a", "b"])).mockResolvedValueOnce({ code: -1 });
  await renderModal();
  expect(button("下载")?.disabled).toBe(true);
  expect(button("重试")).toBeDefined();
  mocks.get.mockResolvedValueOnce(page(1, 1, ["新内容"]));
  await click("重试");
  await click("下载");
  expect(mocks.add.mock.calls[0][0].map((item: MediaDownloadInfo) => item.title)).toEqual(["新内容"]);
});

test.each([page(2, 3, []), page(1, 3, ["a", "b"]), page(2, 3, ["b"])])(
  "系列提前返回空页、页码重复或视频重复时停止加载并允许重试 %#",
  async response => {
    mocks.get.mockResolvedValueOnce(page(1, 3, ["a", "b"])).mockResolvedValueOnce(response);
    await renderModal();
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(button("下载")?.disabled).toBe(true);
    expect(button("重试")).toBeDefined();
  },
);

test("翻页时系列总数改变，不能把不同版本的分页拼成一个下载列表", async () => {
  mocks.get.mockResolvedValueOnce(page(1, 4, ["a", "b"])).mockResolvedValueOnce(page(2, 3, ["d"]));
  await renderModal();
  expect(button("下载")?.disabled).toBe(true);
  expect(button("重试")).toBeDefined();
  expect(mocks.add).not.toHaveBeenCalled();
});

test("关窗并切换系列后，迟到的旧页不再翻页或覆盖列表", async () => {
  let resolveOld!: (value: ReturnType<typeof page>) => void;
  mocks.get.mockReturnValueOnce(
    new Promise(resolve => {
      resolveOld = resolve;
    }),
  );
  await renderModal();
  expect(button("下载")?.disabled).toBe(true);
  await renderModal(CollectionType.VideoSeries, "audio", false);
  mocks.params.id = "43";
  mocks.get.mockResolvedValueOnce(page(1, 1, ["新内容"]));
  await renderModal();
  await act(async () => resolveOld(page(1, 3, ["旧内容", "另一条"])));
  expect(mocks.get).toHaveBeenCalledTimes(2);
  await click("下载");
  expect(mocks.add.mock.calls[0][0].map((item: MediaDownloadInfo) => item.title)).toEqual(["新内容"]);
});

test("合集与收藏夹继续各走原接口，下载视频排除纯音频", async () => {
  mocks.get.mockResolvedValueOnce({ code: 0, data: { medias: [{ title: "合集", bvid: "first" }] } });
  await renderModal(CollectionType.VideoCollections);
  expect(mocks.get).toHaveBeenCalledWith("/x/space/fav/season/list", { params: { season_id: 42 }, useWbi: true });
  expect(container.textContent).toContain("合集");
  mocks.favorites.mockResolvedValueOnce([
    { type: "mv", bvid: "second", title: "视频" },
    { type: "audio", sid: 5, title: "音乐" },
  ]);
  await renderModal(CollectionType.Favorite, "video");
  expect(mocks.favorites).toHaveBeenCalledWith({ id: "42" });
  await click("下载");
  expect(mocks.add).toHaveBeenCalledWith([{ outputFileType: "video", bvid: "second", title: "视频" }]);
});

const tasks = [
  { id: "a", status: "completed", outputFileType: "audio" },
  { id: "v", status: "completed", outputFileType: "video" },
  { id: "p", status: "downloadPaused", outputFileType: "audio" },
  { id: "d", status: "downloading", outputFileType: "video" },
  { id: "f", status: "failed", outputFileType: "audio" },
];

test("音频标签只提交可见已完成 ID，确认前不执行清理", async () => {
  mocks.list.mockResolvedValue(tasks);
  await act(async () => root.render(<Downloads />));
  await click("音频");
  expect(button("清空全部任务")).toBeUndefined();
  await click("清空已完成记录");
  expect(mocks.clear).not.toHaveBeenCalled();
  mocks.clear.mockResolvedValue(1);
  await mocks.confirm.mock.calls[0][0].onConfirm();
  expect(mocks.clear).toHaveBeenCalledWith({ mode: "completed", scope: "audio", ids: ["a"] });
});

test("当前类别只有暂停和失败任务时不显示任何清空按钮", async () => {
  mocks.list.mockResolvedValue(tasks.filter(task => task.id !== "a"));
  await act(async () => root.render(<Downloads />));
  await click("音频");
  expect(button("清空已完成记录")).toBeUndefined();
  expect(button("清空全部任务")).toBeUndefined();
});

test("清空全部任务明确列出未完成数量，并携带确认时的状态快照", async () => {
  mocks.list.mockResolvedValue(tasks);
  await act(async () => root.render(<Downloads />));
  await click("清空全部任务");
  const confirmation = mocks.confirm.mock.calls[0][0];
  expect(confirmation.description).toContain("5 条记录");
  expect(confirmation.description).toContain("3 个未完成任务");
  expect(mocks.clear).not.toHaveBeenCalled();
  mocks.clear.mockResolvedValue(5);
  await confirmation.onConfirm();
  expect(mocks.clear).toHaveBeenCalledWith({
    mode: "all",
    statuses: Object.fromEntries(tasks.map(item => [item.id, item.status])),
  });
});
