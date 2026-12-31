import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { extractListLyrics, useListLyrics } from "@/components/lyrics/video/from-list";
import ListLyricsResult from "@/components/lyrics/video/list-result";
import { manualLyricsChosen, useVideoTask, type Applied } from "@/components/lyrics/video/one-click";

const mocks = vi.hoisted(() => ({
  current: vi.fn(),
  view: vi.fn(),
  extract: vi.fn(),
  undo: vi.fn(),
  cancel: vi.fn(),
  toast: vi.fn(),
}));
vi.mock("@/store/play-list", () => ({ usePlayList: { getState: () => ({ getPlayItem: mocks.current }) } }));
vi.mock("@/service/web-interface-view", () => ({ getWebInterfaceView: mocks.view }));
vi.mock("@/service/ai-lyrics", () => ({ getLyric: vi.fn() }));
vi.mock("@/service/web-player", () => ({ getWebPlayerInfo: vi.fn() }));
vi.mock("@/components/lyrics/video/one-click", async original => {
  const api = await original<typeof import("@/components/lyrics/video/one-click")>();
  return {
    ...api,
    extractCurrentLyrics: mocks.extract,
    cancelVideoTask: mocks.cancel,
    undoVideoLyrics: mocks.undo,
  };
});
vi.mock("@heroui/react", () => {
  const block = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    addToast: mocks.toast,
    Button: ({ children, onPress, isDisabled }: PropsWithChildren<{ onPress: () => void; isDisabled?: boolean }>) => (
      <button type="button" onClick={onPress} disabled={isDisabled}>
        {children}
      </button>
    ),
    Modal: block,
    ModalHeader: block,
    ModalBody: block,
    ModalFooter: block,
    ModalContent: block,
    Progress: ({ label, value }: { label: string; value: number }) => (
      <div>
        {label} {value}%
      </div>
    ),
  };
});

const video = {
  bvid: "BVselected",
  title: "列表歌曲",
  duration: 360,
  pages: [
    { cid: 10, page: 1, duration: 120, part: "原唱" },
    { cid: 20, page: 2, duration: 240, part: "现场" },
  ],
};
const applied: Applied = {
  key: "BVselected-10",
  method: "caption",
  verses: [{ time: 1250, text: "春风", review: false }],
  text: "[00:01.250]<00:01.250>春风<00:02.000>\n[01:03.042]又一年",
};
const save = vi.fn();
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", { saveTextFile: save });
  host = document.createElement("div");
  root = createRoot(host);
  mocks.view.mockResolvedValue({ code: 0, data: video });
  mocks.extract.mockImplementation(async () => {
    useVideoTask.setState({ last: applied });
    return applied;
  });
  act(() => root.render(<ListLyricsResult />));
});

afterEach(() => {
  act(() => root.unmount());
  useListLyrics.setState({}, true);
  useVideoTask.setState({}, true);
  vi.unstubAllGlobals();
});

function button(label: string) {
  return Array.from(host.querySelectorAll("button")).find(el => el.textContent === label);
}

test("未在播放的多分 P 稿件用官方首 P 和该集时长，展示已保存的逐字歌词并原样导出", async () => {
  mocks.current.mockReturnValue({ type: "mv", bvid: "BVother", cid: "999" });
  await act(() => extractListLyrics(video.bvid));
  expect(mocks.view).toHaveBeenCalledWith({ bvid: video.bvid });
  expect(mocks.extract).toHaveBeenCalledWith(
    expect.objectContaining({ bvid: video.bvid, cid: "10", duration: 120, title: video.title }),
  );
  expect(host.textContent).toContain("P1 · 原唱");
  expect(host.textContent).toContain("原视频字幕");
  expect(host.textContent).toContain("00:01.250春风");
  expect(host.textContent).toContain("01:03.042又一年");
  expect(host.textContent).not.toContain("<00:");
  expect(button("采用歌词")).toBeUndefined();
  await act(async () => button("导出 LRC")!.click());
  expect(save).toHaveBeenCalledWith(expect.stringMatching(/\.lrc$/), applied.text);
  act(() => button("关闭")!.click());
  expect(host.textContent).toBe("");
});

test("选中的 BV 正在播放时直接取当前分 P，切歌不改变这次点击的目标", async () => {
  const current = { type: "mv", title: video.title, bvid: video.bvid, cid: "20", pageIndex: 2, pageTitle: "现场" };
  mocks.current.mockReturnValue(current);
  mocks.extract.mockResolvedValue({ ...applied, key: "BVselected-20", method: "visual" });
  await act(async () => {
    const task = extractListLyrics(video.bvid);
    current.cid = "30";
    await task;
  });
  expect(mocks.view).not.toHaveBeenCalled();
  expect(mocks.extract).toHaveBeenCalledWith(expect.objectContaining({ cid: "20" }));
  expect(host.textContent).toContain("P2 · 现场");
  expect(host.textContent).toContain("原视频画面识别");
  expect(button("撤销提取")).toBeUndefined();
});

test("同一稿件还没补齐 cid 时按官方 P1 提取，不使用整部总时长", async () => {
  mocks.current.mockReturnValue({ type: "mv", bvid: video.bvid, cid: "" });
  mocks.view.mockResolvedValueOnce({ code: 0, data: { ...video, pages: [...video.pages].reverse() } });
  await act(() => extractListLyrics(video.bvid));
  expect(mocks.extract).toHaveBeenCalledWith(expect.objectContaining({ cid: "10", duration: 120 }));
  expect(host.textContent).toContain("P1 · 原唱");
});

test("双语字幕按毫秒对齐，缺少译文不串行，导出只写原文", async () => {
  const bilingual = {
    ...applied,
    method: "visual" as const,
    translated: "[01:03.042]Another year\n[01:03.043]不对应任何歌词",
  };
  mocks.extract.mockResolvedValueOnce(bilingual);
  await act(() => extractListLyrics(video.bvid));
  const rows = host.querySelectorAll("li");
  expect(rows).toHaveLength(2);
  expect(rows[0].textContent).toBe("00:01.250春风");
  expect(Array.from(rows[1].querySelectorAll("p"), row => row.textContent)).toEqual(["又一年", "Another year"]);
  expect(host.textContent).not.toContain("不对应任何歌词");
  await act(async () => button("导出原文 LRC")!.click());
  expect(save).toHaveBeenCalledWith(expect.stringMatching(/\.lrc$/), applied.text);
});

test("只有正在预览的已保存版本可撤销，另一份同曲同文结果也不能误撤", async () => {
  await act(() => extractListLyrics(video.bvid));
  expect(button("撤销提取")).toBeDefined();
  act(() => useVideoTask.setState({ last: { ...applied } }));
  expect(button("撤销提取")).toBeUndefined();
  expect(mocks.undo).not.toHaveBeenCalled();
});

test("撤销失败保留预览，成功后关闭", async () => {
  await act(() => extractListLyrics(video.bvid));
  await act(async () => button("撤销提取")!.click());
  expect(mocks.undo).toHaveBeenCalledWith(applied.key);
  expect(button("撤销提取")).toBeDefined();
  mocks.undo.mockImplementationOnce(async () => useVideoTask.setState({ last: undefined }));
  await act(async () => button("撤销提取")!.click());
  expect(host.textContent).toBe("");
});

test("元数据等待中立即显示进度，重复点击只查一次，取消后的迟到响应无效", async () => {
  const wait = Promise.withResolvers<unknown>();
  mocks.view.mockReturnValueOnce(wait.promise);
  let task!: Promise<void>;
  act(() => {
    task = extractListLyrics(video.bvid);
  });
  expect(host.textContent).toContain("读取原视频信息");
  await act(() => extractListLyrics(video.bvid));
  expect(mocks.view).toHaveBeenCalledOnce();
  act(() => button("取消提取")!.click());
  wait.resolve({ code: 0, data: video });
  await act(() => task);
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(host.textContent).toBe("");
});

test.each([true, false])("等候元数据时手动选词只保护对应分 P（选中目标 %s）", async samePart => {
  const wait = Promise.withResolvers<unknown>();
  mocks.view.mockReturnValueOnce(wait.promise);
  let task!: Promise<void>;
  act(() => {
    task = extractListLyrics(video.bvid);
  });
  act(() => button("后台继续")!.click());
  act(() => {
    if (samePart) manualLyricsChosen(applied.key);
    manualLyricsChosen("BVselected-20");
    manualLyricsChosen("BVother-10");
  });
  wait.resolve({ code: 0, data: video });
  await act(() => task);
  expect(mocks.extract).toHaveBeenCalledTimes(samePart ? 0 : 1);
  expect(useListLyrics.getState().request).toBeUndefined();

  // 新的显式提取不受上一次等待期间的手选影响。
  await act(() => extractListLyrics(video.bvid));
  expect(mocks.extract).toHaveBeenCalledTimes(samePart ? 1 : 2);
});

test("取消后立即重试，旧元数据响应不能解除新请求的手选保护", async () => {
  const first = Promise.withResolvers<unknown>();
  const second = Promise.withResolvers<unknown>();
  mocks.view.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  let oldTask!: Promise<void>;
  let newTask!: Promise<void>;
  act(() => {
    oldTask = extractListLyrics(video.bvid);
  });
  act(() => button("取消提取")!.click());
  expect(useVideoTask.getState().onManualChoice).toBeUndefined();
  act(() => {
    newTask = extractListLyrics(video.bvid);
  });
  first.resolve({ code: 0, data: video });
  await act(() => oldTask);
  act(() => manualLyricsChosen(applied.key));
  second.resolve({ code: 0, data: video });
  await act(() => newTask);
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(useVideoTask.getState().onManualChoice).toBeUndefined();
  expect(host.textContent).toBe("");
});

test.each(["取消提取", "后台继续"])("提取中同步进度，%s 后不自动重开窗口", async action => {
  const wait = Promise.withResolvers<Applied>();
  mocks.extract.mockImplementationOnce(() => {
    useVideoTask.setState({
      pending: {
        key: applied.key,
        name: video.title,
        label: "读取字幕轨",
        fraction: 0.65,
        abort: new AbortController(),
      },
    });
    return wait.promise;
  });
  let task!: Promise<void>;
  await act(async () => {
    task = extractListLyrics(video.bvid);
  });
  expect(host.textContent).toContain("读取字幕轨 65%");
  act(() => button(action)!.click());
  expect(mocks.cancel).toHaveBeenCalledTimes(action === "取消提取" ? 1 : 0);
  wait.resolve(applied);
  await act(() => task);
  expect(host.textContent).toBe("");
});

test("后台继续后重开同一首歌只恢复进度，写入期间不可取消", async () => {
  const wait = Promise.withResolvers<Applied>();
  mocks.extract.mockImplementationOnce(() => {
    useVideoTask.setState({
      pending: {
        key: applied.key,
        name: video.title,
        label: "保存歌词",
        fraction: 0.99,
        committing: true,
        abort: new AbortController(),
      },
    });
    return wait.promise;
  });
  let task!: Promise<void>;
  await act(async () => {
    task = extractListLyrics(video.bvid);
  });
  act(() => button("后台继续")!.click());
  expect(host.textContent).toBe("");
  await act(() => extractListLyrics(video.bvid));
  expect(host.textContent).toContain("保存歌词");
  expect(button("取消提取")!.disabled).toBe(true);
  expect(mocks.extract).toHaveBeenCalledOnce();
  wait.resolve(applied);
  await act(() => task);
  expect(host.textContent).toContain("春风");
});

test.each([
  { ...video, bvid: "BVother" },
  { ...video, pages: [], cid: 0 },
  { ...video, pages: [video.pages[1]] },
])("拒绝非目标稿件或无效 cid", async data => {
  mocks.view.mockResolvedValueOnce({ code: 0, data });
  await act(() => extractListLyrics(video.bvid));
  expect(mocks.extract).not.toHaveBeenCalled();
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(host.textContent).toBe("");
});
