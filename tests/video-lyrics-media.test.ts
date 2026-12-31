import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  defaultRegion,
  extractVideoLyrics,
  installModel,
  openVideo,
  previewRegion,
  releaseVideo,
} from "@/components/lyrics/video/media";
import { segmentLyrics } from "@/components/lyrics/video/segments";

const clip = { id: "chosen", name: "example.mp4", url: "blob:test" };
const extract = vi.fn<VideoLyricAPI["extract"]>();
const open = vi.fn<VideoLyricAPI["open"]>();
const cancel = vi.fn<VideoLyricAPI["cancel"]>();
const install = vi.fn<VideoLyricAPI["install"]>();
const release = vi.fn<VideoLyricAPI["release"]>();
const analysis: VideoLyricAnalysis = {
  frames: [
    { time: 0, lines: [], samples: 3 },
    { time: 750, lines: ["先开门", "再进屋"], samples: 8 },
    { time: 2750, lines: ["再进屋"], samples: 7 },
  ],
  cues: [
    { time: 1000, end: 2280, strength: 0.9 },
    { time: 2850, end: 4300, strength: 0.88 },
  ],
  duration: 4500,
  ocrCalls: 3,
};
beforeEach(() => {
  release.mockResolvedValue(undefined);
  cancel.mockResolvedValue(undefined);
  open.mockResolvedValue(clip);
  extract.mockResolvedValue(analysis);
  vi.stubGlobal("electron", { videoLyrics: { open, release, extract, cancel, install } });
});
afterEach(() => vi.unstubAllGlobals());

test("本地下载只传任务身份，原始路径不进入提取请求", async () => {
  const signal = new AbortController().signal;
  expect(
    await openVideo(signal, {
      id: "d",
      bvid: "BV_demo",
      cid: 2,
      status: "completed",
      outputFileType: "video",
      title: "test",
      savePath: "C:\\dir\\sample.mp4",
    }),
  ).toEqual(clip);
  expect(open).toHaveBeenCalledWith({ id: "d", bvid: "BV_demo", cid: "2" });
  await previewRegion(clip, defaultRegion, "light", signal, 1820);
  expect(extract).toHaveBeenCalledWith(
    { sourceId: clip.id, jobId: expect.any(Number), atMs: 1820, region: defaultRegion, contrast: "light" },
    expect.any(Function),
  );
  releaseVideo(clip);
  expect(release).toHaveBeenCalledWith(clip.id);
});

test("取消选择、切歌后才返回的文件对话框均不保留旧授权", async () => {
  open.mockResolvedValueOnce(null);
  expect(await openVideo(new AbortController().signal)).toBeNull();
  const controller = new AbortController();
  const result = openVideo(controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: "AbortError" });
  expect(release).toHaveBeenCalledWith(clip.id);
});

test("折叠连续相同帧后投票、滚动换行和时间不变", async () => {
  const full = analysis.frames.flatMap(f =>
    Array.from({ length: f.samples }, (_, i) => ({ ...f, samples: 1, time: f.time + 250 * i })),
  );
  const expected = segmentLyrics(full, analysis.cues, analysis.duration);
  const notify = vi.fn();
  extract.mockImplementationOnce(async (_, send) => {
    send({ audio: false, time: 2250 });
    send({ audio: true, time: 2250 });
    return analysis;
  });
  const result = await extractVideoLyrics(clip, defaultRegion, "original", new AbortController().signal, notify, 4500);
  expect(result.verses).toEqual(expected);
  expect(result.verses.map(v => [v.time, v.text])).toEqual([
    [1000, "先开门"],
    [2850, "再进屋"],
  ]);
  expect(notify).toHaveBeenNthCalledWith(1, "识别画面字幕", 0.425);
  expect(notify).toHaveBeenNthCalledWith(2, "分析发声和停顿", expect.closeTo(0.925));
  expect(cancel).not.toHaveBeenCalled();
});

test("取消仅终止对应任务，忽略迟到的进度、结果，不影响下一次试读", async () => {
  const wait = Promise.withResolvers<VideoLyricAnalysis>();
  extract.mockReturnValueOnce(wait.promise);
  const controller = new AbortController(),
    notify = vi.fn();
  const task = extractVideoLyrics(clip, defaultRegion, "light", controller.signal, notify, 4500);
  const [request, update] = extract.mock.calls[0];
  controller.abort();
  update({ time: 500, audio: false });
  wait.resolve(analysis);
  await expect(task).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledWith(clip.id, request.jobId);
  expect(notify).not.toHaveBeenCalled();
  await previewRegion(clip, defaultRegion, "dark", new AbortController().signal, 1000);
  expect(extract.mock.calls[1][0].jobId).toBeGreaterThan(request.jobId);
  expect(cancel).toHaveBeenCalledOnce();
});

test("无音轨时保留画面时间，过长视频在启动子进程前拒绝", async () => {
  extract.mockResolvedValueOnce({ ...analysis, cues: [] });
  const signal = new AbortController().signal;
  const result = await extractVideoLyrics(clip, defaultRegion, "dark", signal, vi.fn(), 4500);
  expect(result.hasVoice).toBe(false);
  expect(result.verses.map(v => v.time)).toEqual([750, 2750]);
  await expect(extractVideoLyrics(clip, defaultRegion, "dark", signal, vi.fn(), 1800001)).rejects.toThrow("30 分钟");
  expect(extract).toHaveBeenCalledOnce();
});

test("增强包安装可取消，迟到的进度不能覆盖下一个任务", async () => {
  const job = Promise.withResolvers<boolean>();
  install.mockReturnValueOnce(job.promise);
  const controller = new AbortController(),
    notify = vi.fn();
  const pending = installModel(clip, false, controller.signal, notify);
  const [source, id, offline, progress] = install.mock.calls[0];
  expect([source, offline]).toEqual([clip.id, false]);
  progress(10);
  controller.abort();
  progress(99);
  job.resolve(true);
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(cancel).toHaveBeenCalledWith(clip.id, id);
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(10);
  await previewRegion(clip, defaultRegion, "light", new AbortController().signal, 0, {
    enhanced: true,
    simplify: false,
  });
  expect(extract.mock.calls[0][0]).toMatchObject({ enhanced: true, simplify: false });
  expect(extract.mock.calls[0][0].jobId).toBeGreaterThan(id);
});
