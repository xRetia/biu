import { judge, type Verdict } from "./quality";
import { segmentLyrics, type SubtitleFrame, type VideoVerse } from "./segments";

export type SubtitleRegion = VideoLyricRegion;
export type Contrast = VideoLyricOptions["contrast"];
export type VideoSource = VideoLyricSource;
export type Recognition = Pick<
  VideoLyricOptions,
  "enhanced" | "simplify" | "autoRegion" | "vertical" | "remote" | "spans"
>;
/** 看图模型这次的使用情况。没有使用时为 undefined。 */
export type RemoteReport = VideoLyricAnalysis["remote"];
export const defaultRegion: SubtitleRegion = { x: 4, y: 68, width: 92, height: 30 };

export function findVideoDownload(tasks: MediaDownloadTask[], bvid?: string, cid?: string) {
  if (!bvid || !cid) return;
  return tasks.find(
    t =>
      t.outputFileType === "video" &&
      t.status === "completed" &&
      t.bvid === bvid &&
      String(t.cid) === String(cid) &&
      t.savePath &&
      /^(?:[a-z]:[\\/]|\/(?!\/)).+\.(mp4|mkv|webm|mov|m4v)$/i.test(t.savePath),
  );
}

function api() {
  const bridge = window.electron?.videoLyrics;
  if (!bridge) throw new Error("当前系统暂不支持从画面提取歌词，请使用视频字幕或导入文件");
  return bridge;
}

export function releaseVideo(source: VideoSource) {
  return window.electron?.videoLyrics?.release(source.id).catch(() => {});
}

export async function matchVideo(target: VideoLyricTarget, signal: AbortSignal) {
  signal.throwIfAborted();
  const source = await api().match(target);
  if (source && signal.aborted) await releaseVideo(source);
  signal.throwIfAborted();
  return source;
}

export async function openVideo(signal: AbortSignal, task?: MediaDownloadTask) {
  signal.throwIfAborted();
  if (task && !findVideoDownload([task], task.bvid, String(task.cid ?? ""))) throw new Error("请重新选择视频");
  const selected = await api().open(task ? { id: task.id, bvid: task.bvid!, cid: String(task.cid) } : undefined);
  // 文件选择器打开时可能发生切歌或关闭弹窗。
  if (signal.aborted && selected) releaseVideo(selected);
  signal.throwIfAborted();
  return selected;
}

let nextJob = 0;

/** 只传公开的稿件与分 P 标识，后端自行选择允许读取的独立画面轨。 */
export async function fetchPicture(
  target: Extract<VideoLyricTarget, { kind: "online" }>,
  signal: AbortSignal,
  notify: (percent: number) => void,
) {
  signal.throwIfAborted();
  const bridge = api();
  const jobId = ++nextJob;
  const cancel = () => void bridge.cancel("online", jobId).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const picture = await bridge.picture(target.bvid, target.cid, jobId, p => {
      if (!signal.aborted) notify(p);
    });
    if (signal.aborted) await releaseVideo(picture);
    signal.throwIfAborted();
    return picture;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function withJob<T>(
  source: VideoSource,
  signal: AbortSignal,
  work: (bridge: VideoLyricAPI, jobId: number) => Promise<T>,
) {
  signal.throwIfAborted();
  const bridge = api();
  const jobId = ++nextJob;
  const cancel = () => void bridge.cancel(source.id, jobId).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const result = await work(bridge, jobId);
    signal.throwIfAborted();
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function installModel(
  source: VideoSource,
  offline: boolean,
  signal: AbortSignal,
  notify: (value: number) => void,
  automatic = false,
) {
  return withJob(source, signal, (bridge, jobId) => {
    const progress = (percent: number) => {
      if (!signal.aborted) notify(percent);
    };
    return automatic
      ? bridge.install(source.id, jobId, false, progress, true)
      : bridge.install(source.id, jobId, offline, progress);
  });
}

function analyze(
  source: VideoSource,
  region: SubtitleRegion,
  contrast: Contrast,
  signal: AbortSignal,
  notify: (v: VideoLyricProgress) => void,
  atMs?: number,
  recognition: Recognition = {},
) {
  return withJob(source, signal, (bridge, jobId) =>
    bridge.extract({ ...recognition, sourceId: source.id, jobId, region, contrast, atMs }, update => {
      if (!signal.aborted) notify(update);
    }),
  );
}

export async function previewRegion(
  source: VideoSource,
  region: SubtitleRegion,
  contrast: Contrast,
  signal: AbortSignal,
  atMs: number,
  recognition?: Recognition,
) {
  const result = await analyze(source, region, contrast, signal, () => {}, Math.max(0, Math.floor(atMs)), recognition);
  return result.frames[0]?.lines ?? [];
}

export type Preview = (verses: VideoVerse[], until: number, verdict: Verdict) => void;

/** 整页歌词重绘比较费处理器，途中的歌词不必每认出一句就刷新一次。 */
const REFRESH = 1000;

/** 识别途中先行显示的歌词。按最终结果同样的规则分行，但不保存。 */
function collectDrafts(notify: Preview) {
  const frames: SubtitleFrame[] = [];
  let shown = -Infinity;
  return (draft: NonNullable<VideoLyricProgress["draft"]>) => {
    // 同一屏字幕中途被打断后会合并重发。
    while (frames.length && frames[frames.length - 1].time >= draft.start) frames.pop();
    frames.push({ time: draft.start, lines: draft.lines, scores: draft.scores, samples: 2 });
    frames.push({ time: draft.end, lines: [], samples: 2 });
    if (performance.now() - shown < REFRESH) return;
    shown = performance.now();
    // 没有把握的画面不显示，但仍要计入整体是否可靠。
    const clear = frames.filter(f => !f.lines.length || Math.min(...f.scores!) >= 0.5);
    const verses = segmentLyrics(clear, [], draft.end + 1, [], true);
    notify(verses, draft.end, judge(frames, verses, 0));
  };
}

/** 画面里没有可用的字幕。看图模型也出过错时一并带上，界面才能说明真正的原因。 */
export class NoCaptions extends Error {
  constructor(
    message: string,
    readonly remote?: RemoteReport,
  ) {
    super(message + remoteProblem(remote));
  }
}

/** 接在另一句说明之后。没有出错时为空。 */
export function remoteProblem(remote: RemoteReport) {
  return remote?.error ? "。" + remote.name + "：" + remote.error : "";
}

/** 采用了增强识别的结果，但看图模型没有全部完成时的说明。 */
export function remoteNote(remote: NonNullable<RemoteReport>) {
  if (remote.finished) return remote.name + "：" + remote.error;
  return remote.name + (remote.read ? "没有读完" : "调用失败") + "（" + remote.error + "），其余字幕由本机识别";
}

export async function extractVideoLyrics(
  source: VideoSource,
  region: SubtitleRegion,
  contrast: Contrast,
  signal: AbortSignal,
  progress: (label: string, fraction: number) => void,
  duration: number,
  recognition?: Recognition,
  preview?: Preview,
) {
  if (duration > 1800000) throw new Error("请选择 30 分钟以内的歌曲视频");
  const drafts = preview && collectDrafts(preview);
  const {
    frames,
    cues,
    bands,
    exact,
    remote,
    selectedRegion,
    duration: actual,
  } = await analyze(
    source,
    region,
    contrast,
    signal,
    ({ audio, time, draft, remote: sent }) => {
      if (sent) {
        progress("看图模型读取字幕", 0.8 + (0.1 * sent[0]) / Math.max(1, sent[1]));
        return;
      }
      const n = duration > 0 ? Math.max(0, Math.min(1, time / duration)) : 0;
      if (draft) drafts?.(draft);
      else progress(audio ? "分析发声和停顿" : "识别画面字幕", audio ? 0.9 + 0.1 * n : 0.8 * n);
    },
    undefined,
    recognition,
  );
  if (!frames.some(f => f.lines.length)) throw new NoCaptions("未识别到文字，请调整字幕框或文字颜色后重试", remote);
  const verses = segmentLyrics(frames, cues, actual, bands, exact);
  if (!verses.length) throw new NoCaptions("没有连续出现的字幕，请缩小识别区域或更换文字颜色", remote);
  return {
    verses,
    hasVoice: cues.length > 0,
    duration: actual,
    selectedRegion,
    remote,
    verdict: judge(frames, verses, actual),
  };
}
