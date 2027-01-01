import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { VideoVerse } from "@/components/lyrics/video/segments";
import type { PlayData } from "@/store/play-list";

import VideoLyricsTab from "@/components/lyrics-search-modal/video-lyrics-tab";
import { useVideoTask } from "@/components/lyrics/video/one-click";

const mocks = vi.hoisted(() => ({
  extract: vi.fn(),
  model: vi.fn(),
  install: vi.fn(),
  toast: vi.fn(),
  adopt: vi.fn(),
  export: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("@/components/lyrics/video/media", async original => ({
  ...(await original<typeof import("@/components/lyrics/video/media")>()),
  extractVideoLyrics: mocks.extract,
}));
vi.mock("react-image-crop", () => ({ default: ({ children }: PropsWithChildren) => children }));
vi.mock("@heroui/react", () => ({
  addToast: mocks.toast,
  Progress: () => null,
  Button: ({ children, isDisabled, onPress }: PropsWithChildren<{ isDisabled?: boolean; onPress: () => void }>) => (
    <button type="button" disabled={isDisabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
const song: PlayData = { id: "a", type: "mv", title: "本地测试", bvid: "BVfixture", cid: "10" };
const extracted: { verses: VideoVerse[]; hasVoice: boolean } = {
  verses: [
    { time: 1310, text: "今天有雨", review: false },
    { time: 2900, text: "带把伞", review: true },
  ],
  hasVoice: true,
};
let div: HTMLDivElement;
let root: Root;
const render = (v = song) =>
  act(async () => root.render(<VideoLyricsTab key={v.cid} target={v} onAdoptLyrics={mocks.adopt} />));
const button = (s: string) => Array.from(div.querySelectorAll("button")).find(b => b.textContent === s)!;
const click = (s: string) => act(async () => button(s).click());
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("electron", {
    videoLyrics: {
      open: async () => ({ name: "sample.mp4", id: "sample", url: "blob:sample" }),
      model: mocks.model.mockResolvedValue({ installed: false, name: "PP-OCR", size: 21309957 }),
      install: mocks.install.mockResolvedValue(true),
      cancel: async () => {},
      release: mocks.revoke.mockResolvedValue(undefined),
    },
    saveTextFile: mocks.export,
    getMediaDownloadTaskList: async () => [],
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  mocks.adopt.mockResolvedValue(true);
  mocks.export.mockResolvedValue("test.lrc");
  mocks.extract.mockResolvedValue(extracted);
  div = document.createElement("div");
  root = createRoot(div);
  await render();
  await click("选择本地视频");
  const video = div.querySelector("video")!;
  Object.defineProperties(video, { videoWidth: { value: 1280 }, duration: { value: 6 } });
  await act(async () => {
    video.dispatchEvent(new Event("loadedmetadata"));
  });
});
afterEach(() => {
  act(() => root.unmount());
  useVideoTask.setState({}, true);
  vi.unstubAllGlobals();
});

test.each([undefined, true])(
  "复听并确认时保留已校准的逐字歌词、译文和改过的标记（改过 %s），改动时间后不复用原标签",
  async edited => {
    const text = "[00:01.310]<00:01.310>今天有雨<00:02.200>\n[00:02.900]带把伞";
    const translated = "[00:01.310]Rain today";
    vi.stubGlobal("electron", {
      ...window.electron,
      videoLyrics: {
        ...window.electron.videoLyrics,
        match: async () => ({ id: "reopen", name: "fixture.mp4", url: "blob:reopen" }),
      },
    });
    await act(async () => {
      useVideoTask.setState({
        last: { key: "BVfixture-11", text, translated, verses: extracted.verses, method: "local", edited },
      });
    });
    await render({ ...song, cid: "11" });
    await click("校对上次提取");
    const video = div.querySelector("video")!;
    Object.defineProperties(video, { videoWidth: { value: 1280 }, duration: { value: 6 } });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
    });
    await click("导出 LRC");
    expect(mocks.export).toHaveBeenCalledWith("本地测试.lrc", text);
    await click("采用歌词");
    expect(mocks.adopt).toHaveBeenLastCalledWith(text, translated, !!edited);
    await click("+50 ms");
    await click("采用歌词");
    expect(mocks.adopt).toHaveBeenLastCalledWith("[00:01.360]今天有雨\n[00:02.900]带把伞", undefined, true);
    expect(mocks.extract).not.toHaveBeenCalled();
  },
);

test("重新校对竖排字幕时沿用竖排和选框，并说明字幕会发给哪一家", async () => {
  const electron = window.electron as unknown as { videoLyrics: object };
  const providers = [{ id: "qwen", name: "通义千问", models: [], site: "", model: "m", hasKey: true }];
  vi.stubGlobal("electron", {
    ...electron,
    videoLyrics: {
      ...electron.videoLyrics,
      model: async () => ({ installed: true, name: "PP-OCR", size: 1 }),
      match: async () => ({ id: "reopen", name: "fixture.mp4", url: "blob:reopen" }),
      api: async () => ({ enabled: true, provider: "qwen", baseUrl: "", providers }),
    },
  });
  const region = { x: 80, y: 2, width: 10, height: 96 };
  const selectedRegion = { region, contrast: "dark" as const, vertical: true };
  await act(async () => {
    useVideoTask.setState({
      last: { key: "BVfixture-11", text: "", verses: extracted.verses, method: "local", selectedRegion },
    });
  });
  await render({ ...song, cid: "11" });
  await click("校对上次提取");
  const video = div.querySelector("video")!;
  Object.defineProperties(video, { videoWidth: { value: 1280 }, duration: { value: 6 } });
  await act(async () => {
    video.dispatchEvent(new Event("loadedmetadata"));
  });
  await click("重新框选");
  expect(div.textContent).toContain("会发给通义千问");
  await click("开始提取");
  const [, used, contrast, , , , recognition] = mocks.extract.mock.calls[0];
  expect([used, contrast]).toEqual([region, "dark"]);
  expect(recognition).toMatchObject({ enhanced: true, vertical: true, remote: true });
});

test("导出不覆盖原歌词，用户采用才提交有时间戳的完整 LRC", async () => {
  await click("开始提取");
  expect(mocks.adopt).not.toHaveBeenCalled();
  await click("导出 LRC");
  const expected = "[00:01.310]今天有雨\n[00:02.900]带把伞";
  expect(mocks.export).toHaveBeenCalledWith("本地测试.lrc", expected);
  expect(mocks.adopt).not.toHaveBeenCalled();
  await click("采用歌词");
  // 没有改过的结果不算用户修改，以后重新提取可以直接替换。
  expect(mocks.adopt).toHaveBeenCalledWith(expected, undefined, false);
  expect(mocks.adopt).toHaveBeenCalledOnce();
});
test.each(["取消", "切换分 P"])("%s 中止任务，即使旧结果稍后到达也不展示或保存", async action => {
  const wait = Promise.withResolvers<typeof extracted>();
  mocks.extract.mockReturnValueOnce(wait.promise);
  await click("开始提取");
  const signal = mocks.extract.mock.calls[0][3] as AbortSignal;
  if (action === "取消") await click("取消");
  else {
    await render({ ...song, cid: "11" });
    expect(mocks.revoke).toHaveBeenCalledWith("sample");
  }
  expect(signal.aborted).toBe(true);
  await act(async () => wait.resolve(extracted));
  expect(div.querySelector('input[aria-label*="句歌词"]')).toBeNull();
  expect(mocks.adopt).not.toHaveBeenCalled();
});
test("解码或识别失败不影响原歌词，可以重试", async () => {
  mocks.extract.mockRejectedValueOnce(new Error("字幕区域过小"));
  await click("开始提取");
  expect(div.querySelector('[role="alert"]')).toHaveTextContent("字幕区域过小");
  await click("开始提取");
  expect(div.querySelector('[role="alert"]')).toBeNull();
  expect(button("采用歌词")).toBeEnabled();
  expect(mocks.adopt).not.toHaveBeenCalled();
});

test("增强包只在主动导入后使用，校验失败可修复或退回系统识别", async () => {
  expect(mocks.install).not.toHaveBeenCalled();
  expect(button("开始提取")).toBeEnabled();
  await click("中文增强");
  expect(button("开始提取")).toBeDisabled();
  mocks.model.mockResolvedValue({ installed: true, name: "PP-OCR", size: 21309957 });
  await click("离线导入");
  expect(mocks.install).toHaveBeenCalledWith("sample", expect.any(Number), true, expect.any(Function));
  expect(button("开始提取")).toBeEnabled();
  mocks.extract.mockRejectedValueOnce(new Error("中文增强包不完整或校验失败，请重新安装"));
  await click("开始提取");
  expect(mocks.extract.mock.calls[0][6]).toEqual({
    enhanced: true,
    simplify: false,
    vertical: false,
    remote: true,
  });
  expect(button("离线导入")).toBeEnabled();
  expect(button("开始提取")).toBeDisabled();
  await click("系统 OCR");
  await click("开始提取");
  expect(mocks.extract.mock.calls[1][6]).toEqual({
    enhanced: false,
    simplify: false,
    vertical: false,
    remote: false,
  });
  expect(button("采用歌词")).toBeEnabled();
});

test("校对期间预览出错，已经识别的歌词仍可调整和导出", async () => {
  await click("开始提取");
  await click("+50 ms");
  await act(async () => {
    div.querySelector("video")!.dispatchEvent(new Event("error"));
  });
  expect(button("播放预览")).toBeDisabled();
  expect(button("采用歌词")).toBeEnabled();
  await click("导出 LRC");
  expect(mocks.export.mock.calls[0][1]).toContain("[00:01.360]");
});

test("只跳转到待核对的时间，不自动清除标记或写入歌曲", async () => {
  await click("开始提取");
  await click("下一处待核对");
  expect(div.querySelector("video")!.currentTime).toBe(2.9);
  expect(div.textContent).toContain("第 2 句");
  await click("已核对");
  expect(button("下一处待核对")).toBeUndefined();
  expect(mocks.adopt).not.toHaveBeenCalled();
  await click("撤销上次调整");
  expect(button("下一处待核对")).toBeEnabled();
});

test("切走标签时暂停预览，切回同一曲目保留修改", async () => {
  await click("开始提取");
  await click("+50 ms");
  const video = div.querySelector("video")!;
  const paused = vi.mocked(video.pause);
  paused.mockClear();
  await act(async () =>
    root.render(<VideoLyricsTab key={song.cid} target={song} visible={false} onAdoptLyrics={mocks.adopt} />),
  );
  expect(paused).toHaveBeenCalledOnce();
  await render();
  expect(mocks.revoke).not.toHaveBeenCalled();
  expect(div.textContent).toContain("00:01.360");
});

test("准备试听被拒绝时不混播，主播放器恢复时停止预览", async () => {
  const prepare = vi.fn(() => false);
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  await act(async () => root.render(<VideoLyricsTab key={song.cid} target={song} onPreparePreview={prepare} />));
  await click("播放预览");
  expect(prepare).toHaveBeenCalledOnce();
  expect(play).not.toHaveBeenCalled();
  const pause = vi.mocked(div.querySelector("video")!.pause);
  pause.mockClear();
  await act(async () => root.render(<VideoLyricsTab key={song.cid} target={song} mainPlaying />));
  expect(pause).toHaveBeenCalledOnce();
});
