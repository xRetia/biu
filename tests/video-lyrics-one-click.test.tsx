import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { PlayData } from "@/store/play-list";

import { saveSelectedLyrics, saveWordUpgrade } from "@/common/utils/lyrics-cache";
import { ensureLyricsTranslation, parseLrcToLines } from "@/components/lyrics/get-lyrics";
import { resolveLocalLyrics } from "@/components/lyrics/local-lyrics";
import { calibrateLyrics } from "@/components/lyrics/video/calibrate";
import {
  cancelVideoTask,
  extractCurrentLyrics,
  manualLyricsChosen,
  targetFor,
  undoVideoLyrics,
  useVideoTask,
} from "@/components/lyrics/video/one-click";
import QuickVideoButton from "@/components/lyrics/video/quick-button";
import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo } from "@/service/web-player";

const toast = vi.hoisted(() => vi.fn());
vi.mock("@heroui/react", () => ({
  addToast: toast,
  Button: ({ children, onPress, isDisabled }: PropsWithChildren<{ onPress: () => void; isDisabled?: boolean }>) => (
    <button type="button" disabled={isDisabled} onClick={onPress}>
      {children}
    </button>
  ),
}));
vi.mock("@/service/web-player", () => ({ getWebPlayerInfo: vi.fn() }));
vi.mock("@/service/ai-lyrics", () => ({ getLyric: vi.fn() }));

const match = vi.fn<VideoLyricAPI["match"]>(),
  picture = vi.fn<VideoLyricAPI["picture"]>(),
  extract = vi.fn<VideoLyricAPI["extract"]>(),
  install = vi.fn<VideoLyricAPI["install"]>(),
  release = vi.fn<VideoLyricAPI["release"]>(),
  cancel = vi.fn<VideoLyricAPI["cancel"]>(),
  picker = vi.fn(),
  send = vi.fn();
const song: PlayData = { id: "original", type: "mv", title: "测试", bvid: "BVfixture", cid: "1", duration: 5 };
const key = "BVfixture-1";
const clip = { id: "video", name: "video.mp4", url: "blob:test" };
const analysis: VideoLyricAnalysis = {
  frames: [
    { time: 0, lines: [], samples: 3 },
    { time: 750, lines: ["请在门口等候"], samples: 9 },
    { time: 3000, lines: ["马上就到"], samples: 8 },
  ],
  cues: [
    { time: 880, end: 2300, strength: 0.8 },
    { time: 3100, end: 4650, strength: 0.9 },
  ],
  ocrCalls: 2,
  duration: 5000,
  selectedRegion: { contrast: "dark", region: { x: 2, y: 8, width: 96, height: 16 } },
};
const text = "[00:00.880]请在门口等候\n[00:03.100]马上就到";
const original: MusicLyrics = {
  lyrics: "[00:00.100]旧歌词",
  tLyrics: "[00:00.100]old",
  offset: 50,
  fontSize: 18,
  externalSource: "user",
};

const frameLines = ["北门集合", "带好行李", "核对车次", "按序上车", "检查车票", "到站下车"];
const reference = frameLines.map((text, i) => ({ time: 2000 + i * 3000, text, review: false }));
const timed = frameLines
  .map((text, i) => {
    const stamp = String(1 + i * 3).padStart(2, "0");
    return "[00:" + stamp + ".000]<00:" + stamp + ".000>" + text + "。<00:" + stamp + ".800>";
  })
  .join("\n");

test("整首延迟固定时保留逐字时间、标点、译文和用户偏移；撤销后恢复原始字符串", async () => {
  const previous = { ...original, lyrics: timed, tLyrics: "[00:01.000]Meet here\n[00:04.000]Take your bags" };
  saved[key] = previous;
  extract.mockResolvedValueOnce({
    duration: 20000,
    ocrCalls: 6,
    frames: reference.map(v => ({ time: v.time, lines: [v.text], samples: 10 })),
    cues: reference.map(v => ({ time: v.time, end: v.time + 1750, strength: 0.9 })),
  });
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(parseLrcToLines(saved[key].lyrics)[0]).toMatchObject({
    time: 2000,
    text: "北门集合。",
    words: [{ start: 2000, end: 2800, text: "北门集合。" }],
  });
  expect(saved[key].tLyrics).toBe("[00:02.000]Meet here\n[00:05.000]Take your bags");
  expect(saved[key].offset).toBe(50);
  expect(useVideoTask.getState().change?.tLyrics).toEqual(saved[key].tLyrics);
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(previous);
});

test("延迟方向、帧抖动和翻译时间不一致", () => {
  const shifted = reference.map((line, i) => ({ ...line, time: line.time - 1500 + [0, 30, 100, -20, -10, 0][i] }));
  const result = calibrateLyrics({ lyrics: timed, tLyrics: "[00:02.000]not matched" }, shifted, 20000);
  expect(result?.delta).toBe(-500);
  expect(parseLrcToLines(result?.text)[1].words?.[0].start).toBe(3500);
  expect(result?.translated).toBeUndefined();
  const credit = frameLines.map((_, i) => "[00:" + String(1 + i * 3).padStart(2, "0") + ".000]line " + i);
  const tLyrics = ["[00:00.500]译：某人", ...credit].join("\n");
  expect(calibrateLyrics({ lyrics: timed, tLyrics }, shifted, 20000)?.translated).toContain("[00:00.000]译：某人");
});

test("改词、漏行、整段重复、渐进漂移和超出时长时都不套用固定偏移", () => {
  for (const verses of [
    reference.with(2, { ...reference[2], text: "换个车次" }),
    reference.slice(1),
    reference.map((v, i) => ({ ...v, time: v.time + i * 95 })),
    reference.with(4, { ...reference[4], time: reference[4].time + 850 }),
  ])
    expect(calibrateLyrics({ lyrics: timed }, verses, 20000)).toBeUndefined();
  const repeated = reference.map(v => ({ ...v, text: frameLines[0] }));
  const same = timed
    .split("\n")
    .map((v, i) => v.replace(frameLines[i], frameLines[0]))
    .join("\n");
  expect(calibrateLyrics({ lyrics: same }, repeated, 20000)).toBeUndefined();
  expect(calibrateLyrics({ lyrics: timed }, reference, 17200)).toBeUndefined();
});

test("提取后撤销完整恢复原版逐字时间、来源、已检查状态和译文", async () => {
  const prior: MusicLyrics = {
    ...original,
    lyrics: "[00:00.150]<00:00.150>站<00:00.320><00:00.320>台<00:00.800>",
    externalSource: "netease",
    externalBindingKey: "original",
    wordsChecked: true,
    wordsCheckedWith: "set-A",
  };
  saved[key] = prior;
  await extractCurrentLyrics(song);
  expect(saved[key].lyrics).toBe(text);
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(prior);
  expect(parseLrcToLines(saved[key].lyrics)[0].words?.[1]?.end).toBe(800);
});

test.each([true, false])("旧词升级返回后不能修改已选视频歌词或重置来源标记（有结果 %s）", async upgraded => {
  const before = { ...original, externalSource: "qqmusic" as const };
  saved[key] = before;
  await extractCurrentLyrics(song);
  const result = await saveWordUpgrade(key, before, "other", upgraded ? { lyrics: "later", tLyrics: "" } : undefined);
  expect(result.applied).toBe(false);
  expect(saved[key].lyrics).toBe(text);
  expect(saved[key].wordsChecked).toBeUndefined();
});

test("本地全屏已有普通行级缓存时也不按标题联网升级", async () => {
  saved["local-original"] = { lyrics: "[00:00.880]站台已开放" };
  const searchNeteaseSongs = vi.fn();
  vi.stubGlobal("electron", { ...window.electron, searchNeteaseSongs });
  const data = await resolveLocalLyrics({ id: "original", localOnly: true, title: "测试" });
  expect(data?.lyrics).toHaveLength(1);
  expect(searchNeteaseSongs).not.toHaveBeenCalled();
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
});
let saved: Record<string, MusicLyrics>;
const getLyricsCacheEntry = vi.fn<(key: string) => Promise<MusicLyrics | undefined>>();
const setLyricsCacheEntry = vi.fn<(key: string, value: MusicLyrics) => Promise<void>>();
let root: Root | undefined;
beforeEach(() => {
  useVideoTask.setState({}, true);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saved = { [key]: { ...original }, "BVfixture-2": { lyrics: "other" } };
  getLyricsCacheEntry.mockImplementation(async (entryKey: string) => structuredClone(saved[entryKey]));
  setLyricsCacheEntry.mockImplementation(async (entryKey, value) => {
    saved[entryKey] = value;
  });
  match.mockResolvedValue(clip);
  install.mockResolvedValue(true);
  extract.mockResolvedValue(analysis);
  release.mockResolvedValue(undefined);
  cancel.mockResolvedValue(undefined);
  vi.stubGlobal("electron", {
    getLyricsCacheEntry,
    setLyricsCacheEntry,
    videoLyrics: { match, picture, extract, release, install, cancel, open: picker },
  });
  vi.stubGlobal(
    "BroadcastChannel",
    class {
      constructor(private name: string) {}
      postMessage(value: unknown) {
        send(this.name, value);
      }
      close() {}
    },
  );
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = undefined;
  cancelVideoTask();
  useVideoTask.setState({}, true);
  vi.unstubAllGlobals();
});

function provideTracks(tracks: unknown[]) {
  vi.mocked(getWebPlayerInfo).mockResolvedValueOnce({ code: 0, data: { subtitle: { subtitles: tracks } } } as Awaited<
    ReturnType<typeof getWebPlayerInfo>
  >);
}

test("没有本地视频时优先采用上传的同一分 P 字幕，不请求媒体和增强包", async () => {
  match.mockResolvedValueOnce(null);
  provideTracks([{ subtitle_url: "//aisubtitle.hdslb.com/manual.json", lan: "zh-CN", type: 0 }]);
  vi.mocked(getLyric).mockResolvedValueOnce({
    body: [
      { from: 0.5, to: 1, content: "开门" },
      { from: 2.125, to: 3.2, content: "请进" },
    ],
  } as Awaited<ReturnType<typeof getLyric>>);
  const result = await extractCurrentLyrics(song);
  expect(getWebPlayerInfo).toHaveBeenCalledWith({ bvid: song.bvid, cid: 1 });
  expect(getLyric).toHaveBeenCalledWith("https://aisubtitle.hdslb.com/manual.json");
  expect(saved[key].lyrics).toBe("[00:00.500]开门\n[00:02.125]请进");
  expect(result?.method).toBe("caption");
  expect(result).toBe(useVideoTask.getState().last);
  expect(picture).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
  expect(extract).not.toHaveBeenCalled();
});

test.each(["absent", "translated", "untrusted", "unavailable"])(
  "字幕轨 %s 时只提取原视频画面，保存时间对应的双语行",
  async reason => {
    match.mockResolvedValueOnce(null);
    if (reason === "unavailable") vi.mocked(getWebPlayerInfo).mockRejectedValueOnce("offline");
    else
      provideTracks(
        reason === "translated"
          ? [{ type: 1, ai_type: 1, subtitle_url: "//aisubtitle.hdslb.com/other.json" }]
          : reason === "untrusted"
            ? [{ type: 0, subtitle_url: "https://not-hdslb.com/x.json" }]
            : [],
      );
    picture.mockResolvedValueOnce(clip);
    extract.mockResolvedValueOnce({
      duration: 5000,
      ocrCalls: 6,
      cues: [],
      frames: [
        { time: 500, lines: ["车站北门", "North gate"], samples: 6 },
        { time: 2000, lines: ["设有电梯", "Elevator here"], samples: 6 },
        { time: 3500, lines: ["欢迎乘坐", "Welcome"], samples: 6 },
      ],
    });
    const result = await extractCurrentLyrics(song);
    expect(result?.method).toBe("visual");
    expect(getLyric).not.toHaveBeenCalled();
    expect(picture).toHaveBeenCalledWith(song.bvid, song.cid, expect.any(Number), expect.any(Function));
    expect(saved[key].lyrics).toBe("[00:00.500]车站北门\n[00:02.000]设有电梯\n[00:03.500]欢迎乘坐");
    expect(saved[key].tLyrics).toBe("[00:00.500]North gate\n[00:02.000]Elevator here\n[00:03.500]Welcome");
    expect(release).toHaveBeenCalledWith(clip.id);
    expect(picker).not.toHaveBeenCalled();
  },
);

test("取消临时画面请求会通知原生层并清理迟到的预览，不写入旧歌", async () => {
  match.mockResolvedValueOnce(null);
  provideTracks([]);
  const wait = Promise.withResolvers<VideoLyricSource>();
  picture.mockReturnValueOnce(wait.promise);
  const task = extractCurrentLyrics(song);
  await vi.waitFor(() => expect(picture).toHaveBeenCalledOnce());
  cancelVideoTask();
  wait.resolve(clip);
  await task;
  expect(cancel).toHaveBeenCalledWith("online", picture.mock.calls[0][2]);
  expect(release).toHaveBeenCalledWith(clip.id);
  expect(install).not.toHaveBeenCalled();
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
});

test("无授权画面时保留现有歌词，不把其他来源匹配结果当视频字幕", async () => {
  match.mockResolvedValueOnce(null);
  provideTracks([]);
  picture.mockRejectedValueOnce("没有可用的画面");
  expect(await extractCurrentLyrics(song)).toBeUndefined();
  expect(saved[key]).toEqual(original);
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
  expect(picker).not.toHaveBeenCalled();
});

test.each(["成功", "取消", "失败"])("播放页只在提取期间显示进度和取消，%s 后收起", async outcome => {
  const div = document.createElement("div");
  root = createRoot(div);
  await act(async () => root!.render(<QuickVideoButton item={song} overlay />));
  expect(div.childElementCount).toBe(0);

  const wait = Promise.withResolvers<VideoLyricAnalysis>();
  extract.mockImplementationOnce((_, progress) => {
    progress({ audio: false, time: 2250 });
    return wait.promise;
  });
  let task!: ReturnType<typeof extractCurrentLyrics>;
  await act(async () => {
    task = extractCurrentLyrics(song);
    await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  });
  expect(div.querySelector('[role="status"]')?.textContent).toMatch(/识别画面字幕 \d+%/);
  expect(Array.from(div.querySelectorAll("button"), button => button.textContent)).toEqual(["取消提取"]);
  if (outcome === "取消") {
    act(() => div.querySelector("button")!.click());
    expect(div.childElementCount).toBe(0);
    expect(cancel).toHaveBeenCalledOnce();
  }
  await act(async () => {
    if (outcome === "失败") wait.reject(new Error("读取失败"));
    else wait.resolve(analysis);
    await task;
  });
  expect(div.childElementCount).toBe(0);
  if (outcome === "成功") {
    expect(saved[key].lyrics).toBe(text);
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "已为「测试」应用 2 句歌词" }));
    await act(async () => root!.render(<QuickVideoButton item={song} />));
    expect(Array.from(div.querySelectorAll("button"), button => button.textContent)).toEqual(["撤销提取", "提取歌词"]);
  } else {
    expect(saved[key]).toEqual(original);
    if (outcome === "失败") expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: "未替换原歌词" }));
  }
});

test("只点一次就完成匹配、增强包准备、自动选框、校时、保存和刷新，不调用选择器", async () => {
  const div = document.createElement("div");
  root = createRoot(div);
  await act(async () => root!.render(<QuickVideoButton item={song} />));
  expect(match).not.toHaveBeenCalled();
  expect(div.textContent).toBe("提取歌词");
  await act(async () => div.querySelector("button")!.click());
  expect(match).toHaveBeenCalledWith({ kind: "online", bvid: song.bvid, cid: "1" });
  expect(install).toHaveBeenCalledWith("video", expect.any(Number), false, expect.any(Function), true);
  expect(extract).toHaveBeenCalledWith(
    expect.objectContaining({ sourceId: "video", autoRegion: true, enhanced: true, simplify: false, remote: true }),
    expect.any(Function),
  );
  expect(picker).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledWith("video");
  expect(saved[key]).toMatchObject({ lyrics: text, fontSize: 18, offset: 50, externalSource: "user" });
  expect(saved[key].tLyrics).toBeUndefined();
  expect(saved["BVfixture-2"].lyrics).toBe("other");
  expect(send).toHaveBeenCalledTimes(2);
  expect(useVideoTask.getState().last?.selectedRegion).toEqual(analysis.selectedRegion);
  expect(div.textContent).toContain("撤销提取");
  saved[key].offset = 200;
  await act(async () => div.querySelector("button")!.click());
  expect(saved[key]).toEqual({ ...original, offset: 200 });
  expect(useVideoTask.getState().last).toBeUndefined();
});

test("自动切换分 P 或卸载页面后完成原曲，不能串写，更不能开始第二次识别", async () => {
  const pending = Promise.withResolvers<VideoLyricAnalysis>();
  extract.mockReturnValueOnce(pending.promise);
  const item = { ...song };
  const first = extractCurrentLyrics(item);
  await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  item.cid = "2";
  await extractCurrentLyrics(item);
  pending.resolve(analysis);
  await first;
  expect(match).toHaveBeenCalledOnce();
  expect(saved[key].lyrics).toBe(text);
  expect(saved["BVfixture-2"].lyrics).toBe("other");
  expect(useVideoTask.getState().change?.key).toBe(key);
});

test.each(["match", "prepare", "extract", "cache"])("在 %s 阶段取消，迟到结果不保存且释放授权", async stage => {
  const wait = Promise.withResolvers<void>();
  if (stage === "match")
    match.mockImplementationOnce(async () => {
      await wait.promise;
      return clip;
    });
  if (stage === "prepare")
    install.mockImplementationOnce(async () => {
      await wait.promise;
      return true;
    });
  if (stage === "extract")
    extract.mockImplementationOnce(async () => {
      await wait.promise;
      return analysis;
    });
  if (stage === "cache")
    getLyricsCacheEntry.mockResolvedValueOnce(structuredClone(saved[key])).mockImplementationOnce(async () => {
      await wait.promise;
      return structuredClone(saved[key]);
    });
  const running = extractCurrentLyrics(song);
  await vi.waitFor(() =>
    stage === "cache"
      ? expect(getLyricsCacheEntry).toHaveBeenCalledTimes(2)
      : expect({ match, prepare: install, extract }[stage]!).toHaveBeenCalledOnce(),
  );
  cancelVideoTask();
  wait.resolve();
  await running;
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledWith(clip.id);
  expect(saved[key]).toEqual(original);
  expect(cancel).toHaveBeenCalledTimes(stage === "prepare" || stage === "extract" ? 1 : 0);
});

test.each(["same", "new", "outside"])("提取期间优先保留用户刚选择的歌词 %s", async kind => {
  const wait = Promise.withResolvers<VideoLyricAnalysis>();
  extract.mockReturnValueOnce(wait.promise);
  const running = extractCurrentLyrics(song);
  await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  const wanted = kind === "same" ? original.lyrics! : "[00:02.000]新选的";
  await saveSelectedLyrics(key, song.bvid, wanted);
  if (kind !== "outside") manualLyricsChosen(key);
  wait.resolve(analysis);
  await running;
  expect(saved[key].lyrics).toBe(wanted);
  expect(setLyricsCacheEntry).toHaveBeenCalledOnce();
  expect(useVideoTask.getState().last).toBeUndefined();
});

test.each([true, false])("提取时仅译文变化，手动选词优先且自动补译不取消提取（手选 %s）", async manual => {
  const wait = Promise.withResolvers<VideoLyricAnalysis>();
  extract.mockReturnValueOnce(wait.promise);
  saved[key] = { ...original, tLyrics: undefined };
  const running = extractCurrentLyrics(song);
  await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  const translation = "[00:00.100]New translation";
  if (manual) {
    await saveSelectedLyrics(key, song.bvid, original.lyrics!, translation);
    manualLyricsChosen(key);
  } else {
    saved[key].tLyrics = translation;
  }
  wait.resolve(analysis);
  await running;
  expect(saved[key].lyrics).toBe(manual ? original.lyrics : text);
  if (!manual) await undoVideoLyrics(key);
  expect(saved[key].tLyrics).toBe(translation);
});

test.each([true, false])("连续提取正文相同时，只有译文相同才合并撤销（译文相同 %s）", async sameTranslation => {
  const bilingual = (first: string): VideoLyricAnalysis => ({
    ...analysis,
    frames: [
      { time: 0, lines: ["入口在左侧", first], samples: 6 },
      { time: 1500, lines: ["请排队", "Please line up"], samples: 7 },
      { time: 3250, lines: ["扶好栏杆", "Hold the rail"], samples: 7 },
    ],
    cues: [],
  });
  const first = "Entrance on the left";
  extract.mockResolvedValueOnce(bilingual(first)).mockResolvedValueOnce(bilingual(sameTranslation ? first : "Go left"));
  await extractCurrentLyrics(song);
  const firstVersion = saved[key];
  expect(firstVersion.tLyrics).toContain(first);
  await extractCurrentLyrics(song);
  expect(saved[key].lyrics).toBe(firstVersion.lyrics);
  expect(saved[key].tLyrics).toContain(sameTranslation ? first : "Go left");
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(sameTranslation ? original : firstVersion);
});

test("连续点击提取后撤销能恢复最初的版本，后续手动选择不受旧撤销影响", async () => {
  await extractCurrentLyrics(song);
  await extractCurrentLyrics(song);
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(original);
  await extractCurrentLyrics(song);
  saved[key].lyrics = "another selection";
  await undoVideoLyrics(key);
  expect(saved[key].lyrics).toBe("another selection");
});

test.each(["offline", "winml"])("增强不可用时自动重试系统识别，已有歌词等校对后再换 %s", async reason => {
  for (const existing of [false, true]) {
    release.mockClear();
    saved[key] = existing ? { ...original } : { lyrics: "", offset: 50 };
    if (reason === "offline") install.mockRejectedValueOnce("离线");
    else extract.mockRejectedValueOnce("系统 WinML 无法加载字幕模型");
    await extractCurrentLyrics(song);
    expect(extract.mock.calls.at(-1)![0]).toMatchObject({ enhanced: false, simplify: false, autoRegion: true });
    expect(saved[key].lyrics).toBe(existing ? original.lyrics : text);
    expect(useVideoTask.getState().held?.[key]?.text).toBe(existing ? text : undefined);
    expect(release).toHaveBeenCalledOnce();
  }
});

test("提取期间刚搜到的歌词同样不会被没有把握的结果覆盖", async () => {
  delete saved[key];
  extract.mockImplementationOnce(async () => {
    saved[key] = { lyrics: "[00:01.000]刚搜到的歌词", externalSource: "netease" };
    return longSong(i => (i % 4 ? 0.9 : 0.3));
  });
  await extractCurrentLyrics(longItem);
  expect(saved[key].lyrics).toBe("[00:01.000]刚搜到的歌词");
  expect(useVideoTask.getState().held?.[key]?.verses).toHaveLength(40);
});

test.each(["missing", "empty", "invalid", "failed", "local-mismatch", "watermark"])(
  "%s 不覆盖歌词也不广播",
  async condition => {
    if (condition === "missing") match.mockRejectedValueOnce("没有下载");
    if (condition === "empty") extract.mockResolvedValue({ ...analysis, frames: [] });
    if (condition === "invalid") extract.mockRejectedValue("解码中断");
    if (condition === "failed") setLyricsCacheEntry.mockRejectedValueOnce(new Error("failed"));
    if (condition === "watermark")
      extract.mockResolvedValue({
        ...analysis,
        duration: 65000,
        frames: [{ time: 0, lines: ["背景文字"], samples: 260 }],
      });
    await extractCurrentLyrics(condition === "local-mismatch" ? { ...song, source: "local", duration: 55 } : song);
    expect(saved[key]).toEqual(original);
    expect(send).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ color: "warning" }));
    expect(useVideoTask.getState().pending).toBeUndefined();
    expect(picker).not.toHaveBeenCalled();
    if (condition === "missing") expect(install).not.toHaveBeenCalled();
    else expect(release).toHaveBeenCalledOnce();
  },
);

test("无音轨时保留画面起点，本地曲目只传稳定 ID，不传本地路径", async () => {
  expect(targetFor({ ...song, cid: undefined })).toBeUndefined();
  extract.mockResolvedValueOnce({ ...analysis, cues: [] });
  await extractCurrentLyrics({ ...song, source: "local", audioUrl: "file://local/sample.wav" });
  expect(match).toHaveBeenCalledWith({ kind: "local", id: "original" });
  expect(saved["local-original"].lyrics).toBe("[00:00.750]请在门口等候\n[00:03.000]马上就到");
  expect(send).toHaveBeenCalledWith(
    "desktop-lyrics-sync-channel",
    expect.objectContaining({ localKey: "local-original" }),
  );
});

test("队列没有时长时使用本地音频元数据，不明确或剪辑不符不能自动换词", async () => {
  const local = { ...song, source: "local" as const, duration: undefined };
  await extractCurrentLyrics(local);
  expect(extract).not.toHaveBeenCalled();
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
  match.mockResolvedValueOnce({ ...clip, audioDurationMs: 65000 });
  await extractCurrentLyrics(local);
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
  match.mockResolvedValueOnce({ ...clip, audioDurationMs: 5000 });
  await extractCurrentLyrics(local);
  expect(saved["local-original"].lyrics).toBe(text);
});

test("本地全屏打开时不会用标题发起外部搜索，已写入的歌词可直接复用", async () => {
  const search = vi.fn(),
    readLocalLyric = vi.fn().mockResolvedValue(null);
  vi.stubGlobal("electron", { ...window.electron, readLocalLyric, searchNeteaseSongs: search });
  const q = { id: "original", localOnly: true, title: "测试", audioPath: "fixture.wav" };
  expect(await resolveLocalLyrics(q)).toBeNull();
  expect(search).not.toHaveBeenCalled();
  await extractCurrentLyrics({ ...song, source: "local" });
  const again = await resolveLocalLyrics(q);
  expect(again?.lyrics).toEqual(parseLrcToLines(text));
  expect(extract).toHaveBeenCalledOnce();
  expect(readLocalLyric).toHaveBeenCalledOnce();
});

test("撤销回空缓存后，迟到的机翻不能把提取结果重新写回或再次广播", async () => {
  delete saved[key];
  const translated = Promise.withResolvers<string[]>();
  const translateLyrics = vi.fn().mockReturnValue(translated.promise);
  vi.stubGlobal("electron", { ...window.electron, translateLyrics });
  extract.mockResolvedValueOnce({
    ...analysis,
    frames: [
      { time: 750, lines: ["Sample notice"], samples: 9 },
      { time: 3000, lines: ["Next stop"], samples: 8 },
    ],
  });
  await extractCurrentLyrics(song);
  const lines = parseLrcToLines(saved[key].lyrics);
  const attempt = ensureLyricsTranslation(key, lines);
  await vi.waitFor(() => expect(translateLyrics).toHaveBeenCalledOnce());
  await undoVideoLyrics(key);
  const broadcasts = send.mock.calls.length;
  translated.resolve(["测试通知", "下一站"]);
  expect(await attempt).toEqual([]);
  expect(saved[key].lyrics).toBeFalsy();
  expect(saved[key].tLyrics).toBeFalsy();
  expect(send).toHaveBeenCalledTimes(broadcasts);
  expect(await ensureLyricsTranslation(key, lines)).toEqual([]);
  expect(translateLyrics).toHaveBeenCalledOnce();
});

test("原文已经改变时不因时间戳相同而套用上一个版本的译文", async () => {
  saved[key] = { lyrics: "[00:00.100]New notice", tLyrics: "[00:00.100]新通知" };
  expect(await ensureLyricsTranslation(key, [{ time: 100, text: "Earlier notice" }])).toEqual([]);
});

/** 四分钟的歌，每句的把握程度由 score 决定。 */
function longSong(score: (i: number) => number, count = 40, every = 5000): VideoLyricAnalysis {
  const frames = Array.from({ length: count }, (_, i) => [
    { time: 1000 + i * every, lines: ["第" + i + "站到了"], samples: 8, scores: [score(i)] },
    { time: 3000 + i * every, lines: [], samples: 4 },
  ]).flat();
  return { frames, cues: [], bands: [], duration: 240000, ocrCalls: count, exact: true };
}
const longItem = { ...song, duration: 240 };

test("画面上的字基本没读出来时，任何情况下都不替换歌词并说明原因", async () => {
  for (const previous of [original, undefined]) {
    if (previous) saved[key] = { ...previous };
    else delete saved[key];
    extract.mockResolvedValueOnce(longSong(i => (i % 2 ? 0.9 : 0.2), 8, 28000));
    await extractCurrentLyrics(longItem);
    expect(saved[key]).toEqual(previous);
    expect(toast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "未替换原歌词", description: expect.stringContaining("没能可靠识别") }),
    );
  }
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
});

test("不少字没把握时保留已有歌词并留下结果供校对，没有歌词时先用上", async () => {
  const unsure = longSong(i => (i % 4 ? 0.9 : 0.3));
  extract.mockResolvedValue(unsure);
  await extractCurrentLyrics(longItem);
  expect(saved[key]).toEqual(original);
  expect(useVideoTask.getState().held?.[key]?.verses).toHaveLength(40);
  expect(useVideoTask.getState().last).toBeUndefined();
  manualLyricsChosen(key);
  expect(useVideoTask.getState().held?.[key]).toBeUndefined();

  delete saved[key];
  await extractCurrentLyrics(longItem);
  expect(parseLrcToLines(saved[key].lyrics)).toHaveLength(40);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ description: expect.stringContaining("「修改歌词」") }),
  );
});

test("改过字的歌词不会被提取结果替换，识别途中也不提前换掉，新结果留给用户决定", async () => {
  const mine = { ...original, edited: true };
  saved[key] = mine;
  extract.mockImplementationOnce(async (_, notify) => {
    for (let i = 0; i < 6; i++)
      notify({
        audio: false,
        time: i * 1000,
        draft: { start: i * 1000, end: i * 1000 + 900, lines: ["第" + i + "句"], scores: [0.99] },
      });
    expect(useVideoTask.getState().pending?.draft).toBeUndefined();
    return longSong(() => 0.99);
  });
  expect(await extractCurrentLyrics(longItem)).toBeUndefined();
  expect(saved[key]).toEqual(mine);
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
  expect(useVideoTask.getState().held?.[key]?.verses).toHaveLength(40);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "这首歌词你改过，没有替换" }));
  // 用户查看后决定采用，或者在搜索里另选一份，就不再算改过的歌词。
  await saveSelectedLyrics(key, song.bvid, text);
  expect(saved[key].edited).toBeUndefined();
  extract.mockResolvedValueOnce(longSong(() => 0.99));
  await extractCurrentLyrics(longItem);
  expect(parseLrcToLines(saved[key].lyrics)).toHaveLength(40);
});

test("正在修改、还没保存的歌词既不被提取替换，也不被撤销换掉", async () => {
  await extractCurrentLyrics(song);
  const applied = structuredClone(saved[key]);
  useVideoTask.setState({ editing: key });
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(applied);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "还有没保存的修改" }));

  extract.mockResolvedValueOnce(longSong(() => 0.99));
  await extractCurrentLyrics(longItem);
  expect(saved[key]).toEqual(applied);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "你正在修改这首歌词，没有替换" }));
  // 保存修改后仍可查看这次的结果；别的歌再留下结果也不会挤掉它。
  manualLyricsChosen(key, true);
  saved["BVother-9"] = { lyrics: text, externalSource: "user", edited: true };
  extract.mockResolvedValueOnce(longSong(() => 0.99));
  await extractCurrentLyrics({ ...longItem, bvid: "BVother", cid: "9" });
  expect(Object.keys(useVideoTask.getState().held ?? {})).toEqual([key, "BVother-9"]);
});

test("正在修改的 B 站字幕没有缓存，提取结果同样不替换", async () => {
  delete saved[key];
  useVideoTask.setState({ editing: key });
  extract.mockResolvedValueOnce(longSong(() => 0.99));
  expect(await extractCurrentLyrics(longItem)).toBeUndefined();
  expect(saved[key]?.lyrics).toBeUndefined();
  expect(useVideoTask.getState().held?.[key]?.verses).toHaveLength(40);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "你正在修改这首歌词，没有替换" }));
});

test.each([
  [-1000, 0],
  [50, 50],
])("校正时间后，专门补这次误差的偏移 %s 归零，撤销时放回；其他偏移不动", async (offset, after) => {
  const mine = { ...original, lyrics: timed, tLyrics: undefined, offset };
  saved[key] = mine;
  extract.mockResolvedValueOnce({
    duration: 20000,
    ocrCalls: 6,
    frames: reference.map(v => ({ time: v.time, lines: [v.text], samples: 10 })),
    cues: reference.map(v => ({ time: v.time, end: v.time + 1750, strength: 0.9 })),
  });
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(parseLrcToLines(saved[key].lyrics)[0].time).toBe(2000);
  expect(saved[key].offset).toBe(after);
  expect(useVideoTask.getState().change?.offset).toBe(after ? undefined : 0);
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(mine);
});

const shiftedFilm = {
  duration: 20000,
  ocrCalls: 6,
  frames: reference.map(v => ({ time: v.time, lines: [v.text], samples: 10 })),
  cues: reference.map(v => ({ time: v.time, end: v.time + 1750, strength: 0.9 })),
};

test("提取期间才调的偏移同样归零，连续提取两次后撤销仍能放回", async () => {
  const mine = { ...original, lyrics: timed, tLyrics: undefined, offset: 0 };
  saved[key] = mine;
  extract.mockImplementationOnce(async () => {
    saved[key].offset = -900;
    return shiftedFilm;
  });
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(saved[key].offset).toBe(0);
  extract.mockResolvedValueOnce(shiftedFilm);
  await extractCurrentLyrics({ ...song, duration: 20 });
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual({ ...mine, offset: -900 });
});

test("提取期间补上的逐字时间和译文不会被只平移时间的旧版本覆盖", async () => {
  saved[key] = { ...original, lyrics: timed.replace(/<[^>]*>/g, ""), tLyrics: undefined, externalSource: "qqmusic" };
  extract.mockImplementationOnce(async () => {
    Object.assign(saved[key], { lyrics: timed, tLyrics: "[00:01.000]North gate" });
    return shiftedFilm;
  });
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(parseLrcToLines(saved[key].lyrics)[0]).toMatchObject({ time: 2000, words: expect.any(Array) });
  expect(saved[key].tLyrics).toBe("[00:02.000]North gate");
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ description: "原歌词与画面吻合，时间已整体延后1000 毫秒" }),
  );
});

test("画面里只有寥寥几句时，不替换完整的歌词", async () => {
  const full = Array.from(
    { length: 30 },
    (_, i) => "[00:" + String(i + 1).padStart(2, "0") + ".000]原来的第" + i + "句",
  );
  saved[key] = { ...original, lyrics: full.join("\n"), externalSource: "qqmusic" };
  extract.mockResolvedValueOnce(shiftedFilm);
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(saved[key].lyrics).toBe(full.join("\n"));
  expect(useVideoTask.getState().held?.[key].verses).toHaveLength(6);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "画面里只读出 6 句，比原歌词少很多，先保留原歌词" }),
  );
});

test("改过字的歌词只需整体平移时间时，保留改过的字和标记，撤销后标记也还在", async () => {
  const mine = { ...original, lyrics: timed, tLyrics: undefined, edited: true };
  saved[key] = mine;
  extract.mockResolvedValueOnce({
    duration: 20000,
    ocrCalls: 6,
    frames: reference.map(v => ({ time: v.time, lines: [v.text], samples: 10 })),
    cues: reference.map(v => ({ time: v.time, end: v.time + 1750, strength: 0.9 })),
  });
  await extractCurrentLyrics({ ...song, duration: 20 });
  expect(saved[key].edited).toBe(true);
  expect(parseLrcToLines(saved[key].lyrics)[0]).toMatchObject({ time: 2000, text: "北门集合。" });
  await undoVideoLyrics(key);
  expect(saved[key]).toEqual(mine);
});

test("边识别边显示的歌词不写缓存，取消后立即撤下", async () => {
  delete saved[key];
  const wait = Promise.withResolvers<VideoLyricAnalysis>();
  let notify!: (progress: VideoLyricProgress) => void;
  extract.mockImplementationOnce((_, send) => {
    notify = send;
    return wait.promise;
  });
  const running = extractCurrentLyrics(longItem);
  await vi.waitFor(() => expect(extract).toHaveBeenCalledOnce());
  const clock = vi.spyOn(performance, "now").mockReturnValue(5000);
  notify({ audio: false, time: 1000, draft: { start: 1000, end: 2000, lines: ["先开门"], scores: [0.95] } });
  // 一秒内只刷新一次，跳过的句子随下一次一起出现。
  clock.mockReturnValue(5400);
  notify({ audio: false, time: 2000, draft: { start: 2000, end: 3000, lines: ["脱下鞋"], scores: [0.95] } });
  expect(useVideoTask.getState().pending?.draft).toHaveLength(1);
  clock.mockReturnValue(6100);
  notify({ audio: false, time: 3000, draft: { start: 3000, end: 5000, lines: ["再进屋"], scores: [0.95] } });
  clock.mockRestore();
  expect(useVideoTask.getState().pending?.draft?.map(v => [v.time, v.text])).toEqual([
    [1000, "先开门"],
    [2000, "脱下鞋"],
    [3000, "再进屋"],
  ]);
  // 后续进度不能把已经显示的歌词冲掉。
  notify({ audio: false, time: 9000 });
  expect(useVideoTask.getState().pending?.draft).toHaveLength(3);
  cancelVideoTask();
  notify({ audio: false, time: 5000, draft: { start: 5000, end: 7000, lines: ["关好窗"], scores: [0.95] } });
  expect(useVideoTask.getState().pending).toBeUndefined();
  wait.resolve(longSong(() => 0.95));
  await running;
  expect(setLyricsCacheEntry).not.toHaveBeenCalled();
});

test("看图模型调用失败时照常采用本机结果，并说明原因", async () => {
  extract.mockResolvedValueOnce({
    ...longSong(() => 0.95),
    remote: { name: "DeepSeek", read: 0, total: 40, error: "账户余额不足" },
  });
  await extractCurrentLyrics(longItem);
  expect(parseLrcToLines(saved[key].lyrics)).toHaveLength(40);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ description: "DeepSeek调用失败（账户余额不足），其余字幕由本机识别" }),
  );
});

test("没有替换原歌词时，也说明看图模型为什么没用上", async () => {
  const remote = { name: "DeepSeek", read: 0, total: 40, error: "API Key 无效或没有权限" };
  // 增强识别没有结果，退回系统识别后仍要带上原因。
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), frames: [], remote });
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), exact: undefined });
  await extractCurrentLyrics(longItem);
  const reason = { description: expect.stringContaining("API Key 无效或没有权限") };
  expect(extract).toHaveBeenCalledTimes(2);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining(reason));
  // 字都没有把握时不采用，同样带上原因。
  extract.mockResolvedValueOnce({ ...longSong(() => 0.1), remote });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining(reason));
});

test.each([
  ["账户余额不足", "DeepSeek：账户余额不足"],
  [undefined, "这次改用了系统识别，没有使用看图模型"],
])("系统识别也没有找到字幕时，仍说明看图模型为什么没用上（%s）", async (error, reason) => {
  const remote = { name: "DeepSeek", read: 0, total: error ? 9 : 0, error };
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), frames: [], remote });
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), frames: [] });
  vi.stubGlobal("electron", {
    ...window.electron,
    videoLyrics: { ...window.electron.videoLyrics, api: async () => ({ enabled: true }) },
  });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      title: "未替换原歌词",
      description: "未识别到文字，请调整字幕框或文字颜色后重试。" + reason,
    }),
  );
});

test("增强包装不上又没能可靠识别时，说明没有使用看图模型", async () => {
  install.mockRejectedValueOnce(new Error("离线"));
  extract.mockResolvedValueOnce({ ...longSong(() => 0.1) });
  vi.stubGlobal("electron", {
    ...window.electron,
    videoLyrics: { ...window.electron.videoLyrics, api: async () => ({ enabled: true }) },
  });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({
      title: "未替换原歌词",
      description: expect.stringContaining("中文增强包没有装好，没有使用看图模型"),
    }),
  );
});

test("每句都读到了、只是没能再次核对时，不说没有读完", async () => {
  const error = "个别有分歧的字没能再次核对，等待回复超时";
  // 有一张看不清，没有采用。
  const remote = { name: "DeepSeek", read: 39, total: 40, finished: true, error };
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), remote });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: "DeepSeek：" + error }));
});

test("看图模型只读到空白、改用系统识别时，不说其余字幕由本机识别", async () => {
  saved[key] = { ...saved[key], lyrics: "" };
  const remote = { name: "DeepSeek", read: 10, total: 25, error: "网络连接失败" };
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), frames: [], remote });
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), exact: undefined });
  await extractCurrentLyrics(longItem);
  const description = "DeepSeek没有读出可用的字幕（网络连接失败），这次改用了系统识别，有些字可能不准";
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description }));
});

test("看图模型的答复一句也没用上时，不说字幕由它读取", async () => {
  const remote = { name: "DeepSeek", read: 0, total: 40, finished: true, tokens: [12000, 100] as [number, number] };
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), remote });
  await extractCurrentLyrics(longItem);
  const description = "DeepSeek没有读出可用的字，歌词仍由本机识别";
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description }));
});

test.each([
  [false, "中文增强包没有装好，没有使用看图模型"],
  [true, "这次改用了系统识别，没有使用看图模型"],
])("一张图也没有发送时说明没有使用看图模型（增强包可用 %s）", async (installed, reason) => {
  if (!installed) install.mockRejectedValueOnce(new Error("离线"));
  // 增强识别没有找到字幕，看图模型也就没有图可看。
  else {
    const remote = { name: "DeepSeek", read: 0, total: 0 };
    extract.mockResolvedValueOnce({ ...longSong(() => 0.95), frames: [], remote });
  }
  vi.stubGlobal("electron", {
    ...window.electron,
    videoLyrics: { ...window.electron.videoLyrics, api: async () => ({ enabled: true }) },
  });
  extract.mockResolvedValueOnce({ ...longSong(() => 0.95), exact: undefined });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: expect.stringContaining(reason) }));
});

test("看图模型读完后告诉用户用了多少 token", async () => {
  extract.mockResolvedValueOnce({
    ...longSong(() => 0.95),
    remote: { name: "DeepSeek", read: 40, total: 40, tokens: [12000, 900] },
  });
  await extractCurrentLyrics(longItem);
  expect(toast).toHaveBeenLastCalledWith(
    expect.objectContaining({ description: "字幕由DeepSeek照图读取，用了 12900 token" }),
  );
});

test.each([true, false])("已有歌词只是整体偏早时抽样即可，对不上才读完整个视频（吻合 %s）", async matching => {
  const full = longSong(() => 0.95);
  const stamp = (ms: number) => "[0" + Math.floor(ms / 60000) + ":" + ((ms % 60000) / 1000).toFixed(3).padStart(6, "0");
  const lines = Array.from({ length: 40 }, (_, i) => stamp(i * 5000 - (i ? 1000 : 0)) + "]第" + i + "站到了。");
  saved[key] = { ...original, lyrics: lines.join("\n"), tLyrics: undefined };
  extract.mockImplementation(async options => {
    if (!options.spans) return full;
    const frames = full.frames.filter(f => options.spans!.some(([from, to]) => f.time >= from && f.time < to));
    return { ...full, frames: matching ? frames : frames.map(f => ({ ...f, lines: f.lines.map(() => "另一首歌") })) };
  });
  await extractCurrentLyrics(longItem);
  expect(extract).toHaveBeenCalledTimes(matching ? 1 : 2);
  expect(extract.mock.calls[0][0].spans).toHaveLength(3);
  expect(extract.mock.calls[0][0].remote).toBeUndefined();
  const result = parseLrcToLines(saved[key].lyrics);
  expect(result).toHaveLength(40);
  expect(result[20]).toMatchObject({ time: 101000, text: matching ? "第20站到了。" : "第20站到了" });
});
