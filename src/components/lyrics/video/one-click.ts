import { addToast } from "@heroui/react";
import { omit } from "es-toolkit/object";
import { create } from "zustand";

import type { PlayData } from "@/store/play-list";

import {
  broadcastLyricsCacheRefresh,
  readLyricsCacheByKey,
  replaceLyrics,
  updateLyricsCacheByKey,
} from "@/common/utils/lyrics-cache";
import { usePlayProgress } from "@/store/play-progress";

import type { Verdict } from "./quality";
import type { VideoVerse } from "./segments";

import { parseLrcToLines, serializeLrcToText } from "../get-lyrics";
import { songLyricsCacheKey } from "../local-lyrics";
import { calibrateLyrics, calibrateSamples, sampleSpans, shiftAgain } from "./calibrate";
import { validVerses } from "./editor";
import {
  defaultRegion,
  extractVideoLyrics,
  fetchPicture,
  installModel,
  matchVideo,
  NoCaptions,
  releaseVideo,
  remoteNote,
  remoteProblem,
  type Preview,
  type RemoteReport,
} from "./media";
import { readUploadedCaptions } from "./uploaded";

interface Running {
  key: string;
  name: string;
  abort: AbortController;
  label: string;
  fraction: number;
  committing?: boolean;
  /** 已经读出的歌词，只供播放页提前显示。保存只发生在全部完成之后。 */
  draft?: VideoVerse[];
}

export interface Applied {
  method: "local" | "visual" | "caption";
  key: string;
  bvid?: string;
  text: string;
  translated?: string;
  verses: VideoVerse[];
  previous?: MusicLyrics;
  selectedRegion?: VideoLyricAnalysis["selectedRegion"];
  /** 采用时清掉的歌词偏移，撤销时放回。 */
  offset?: number;
  /** 歌词里有用户改过的字，这次只平移了时间。 */
  edited?: boolean;
}

interface VideoTask {
  pending?: Running;
  onManualChoice?: (key: string) => void;
  last?: Applied;
  /** 没有替换原歌词的结果，按歌曲留着，等用户校对后决定。 */
  held?: Record<string, Applied>;
  /** 正在「修改歌词」里改、还没有保存的歌。 */
  editing?: string;
  change?: { key: string; lyrics?: string; tLyrics?: string; offset?: number };
}

// 提取可能比剩余播放时间长。任务属于点击时的歌曲，不属于会被卸载的全屏组件。
export const useVideoTask = create<VideoTask>(() => ({}));

export function targetFor(item?: PlayData): VideoLyricTarget | undefined {
  if (item?.source === "local") return item.id ? { kind: "local", id: item.id } : undefined;
  if (!item?.bvid || !item.cid) return;
  return { kind: "online", bvid: item.bvid, cid: String(item.cid) };
}

export function cancelVideoTask() {
  const job = useVideoTask.getState().pending;
  if (!job || job.committing) return;
  job.abort.abort();
  useVideoTask.setState({ pending: undefined });
}

export function dropHeld(key: string) {
  const { held } = useVideoTask.getState();
  if (held?.[key]) useVideoTask.setState({ held: omit(held, [key]) });
}

// 包括用户在提取过程中再次明确选择了同一份歌词的情形。只改了几个字时，留着的提取结果仍然有用。
export function manualLyricsChosen(key: string, keepHeld = false) {
  const { pending, last, onManualChoice } = useVideoTask.getState();
  onManualChoice?.(key);
  if (pending?.key === key) cancelVideoTask();
  if (last?.key === key) useVideoTask.setState({ last: undefined });
  if (!keepHeld) dropHeld(key);
}

function detail(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "视频歌词提取失败";
}

async function recognize(
  target: VideoLyricTarget,
  duration: number,
  signal: AbortSignal,
  progress: (label: string, fraction: number) => void,
  preview: Preview,
  before: MusicLyrics | undefined,
) {
  let source = await matchVideo(target, signal);
  const method: Applied["method"] = source ? "local" : "visual";
  if (!source) {
    if (target.kind !== "online") throw new Error("未找到匹配的本地视频");
    progress("检查原视频字幕", 0.01);
    const captions = await readUploadedCaptions(target, duration, signal).catch(() => undefined);
    signal.throwIfAborted();
    if (captions)
      return {
        ...captions,
        method: "caption" as const,
        expected: duration,
        enhanced: false,
        installed: false,
        hasVoice: false,
        selectedRegion: undefined,
        remote: undefined,
        verdict: "reliable" as Verdict,
        aligned: undefined,
      };
    progress("读取原视频画面", 0.03);
    source = await fetchPicture(target, signal, value => progress("读取原视频画面", 0.03 + value * 0.0027));
  }
  const input = source;
  const start = method === "visual" ? 0.3 : 0.01;
  try {
    const expected = source.audioDurationMs ?? duration;
    if (target.kind === "local" && (!Number.isFinite(expected) || expected <= 0)) {
      throw new Error("无法确认本地歌曲时长，可在「从视频提取歌词」中手动校对");
    }
    let enhanced = false;
    progress("准备识别模型", start);
    try {
      enhanced = await installModel(
        source,
        false,
        signal,
        value => progress("准备识别模型", start + value * 0.0008),
        true,
      );
    } catch {
      // 模型缺失、离线或目录不可写时仍可使用系统 OCR。
      signal.throwIfAborted();
    }
    // 已有歌词只是整体早晚时，抽三小段核对即可，不必读完整个视频。
    const spans = enhanced ? sampleSpans(before, expected) : undefined;
    if (spans) {
      progress("抽几句核对原歌词", start + 0.09);
      const sampled = await extractVideoLyrics(input, defaultRegion, "light", signal, () => {}, expected, {
        enhanced: true,
        autoRegion: true,
        spans,
      }).catch(() => undefined);
      signal.throwIfAborted();
      // 没有音轨，或者多数句子找不到起声时，只知道字幕何时出现。字幕通常略早于演唱，差得明显才能断定是歌词偏了。
      const heard = sampled?.verses.filter(row => !row.review).length ?? 0;
      const least = sampled?.hasVoice && heard * 2 > sampled.verses.length ? 300 : 1500;
      const aligned = sampled && calibrateSamples(before, sampled.verses, spans, sampled.duration, least);
      if (aligned)
        return {
          ...sampled,
          verses: aligned.verses,
          verdict: "reliable" as Verdict,
          aligned,
          enhanced,
          installed: true,
          expected,
          method,
        };
    }
    const read = (usePack: boolean) => {
      signal.throwIfAborted();
      const base = start + 0.09;
      progress(usePack ? "定位字幕区域" : "使用系统 OCR 定位字幕", base);
      return extractVideoLyrics(
        input,
        defaultRegion,
        "light",
        signal,
        (label, fraction) => progress(label, base + fraction * (0.98 - base)),
        expected,
        { enhanced: usePack, simplify: false, autoRegion: true, remote: usePack },
        preview,
      );
    };
    const readBySystem = async (installed: boolean, remote?: RemoteReport) => {
      try {
        const result = await read(false);
        return { ...result, remote, aligned: undefined, enhanced: false, installed, expected, method };
      } catch (reason) {
        signal.throwIfAborted();
        // 系统识别也没有结果时，同样要说明看图模型为什么没有用上。
        const missed = await missedRemote({ method, enhanced: false, installed, remote });
        if (!missed && !remote?.error) throw reason;
        throw new NoCaptions(detail(reason).replace(/。$/, "") + (missed && "。" + missed), remote);
      }
    };
    if (!enhanced) return await readBySystem(false);
    try {
      return { ...(await read(true)), aligned: undefined, enhanced, installed: true, expected, method };
    } catch (error) {
      signal.throwIfAborted();
      if (!/WinML|字幕模型|增强包|未识别到文字|没有连续出现的字幕/.test(detail(error))) throw error;
      const remote = error instanceof NoCaptions ? error.remote : undefined;
      return await readBySystem(true, remote);
    }
  } finally {
    await releaseVideo(source);
  }
}

/** 看图模型只认本机整理好的小图，退回系统识别时用不上。用户已经开启时要说清楚，免得以为调用过。 */
async function missedRemote({
  method,
  enhanced,
  installed,
  remote,
}: {
  method: Applied["method"];
  enhanced: boolean;
  installed: boolean;
  remote?: RemoteReport;
}) {
  if (method === "caption" || enhanced || remote?.total || remote?.error) return "";
  const settings = await window.electron?.videoLyrics?.api?.().catch(() => undefined);
  if (!settings?.enabled) return "";
  return (installed ? "这次改用了系统识别" : "中文增强包没有装好") + "，没有使用看图模型";
}

/** 采用后的一句说明，先说需要用户留意的情况。 */
function summary(result: Awaited<ReturnType<typeof recognize>>, missed: string, aligned?: { delta: number }) {
  const { remote, method } = result;
  if (aligned) {
    const { delta } = aligned;
    if (!delta) return "原歌词与画面吻合，文字和时间都没有改";
    return "原歌词与画面吻合，时间已整体" + (delta > 0 ? "延后" : "提前") + Math.abs(delta) + " 毫秒";
  }
  if (remote?.error) {
    if (result.enhanced) return remoteNote(remote);
    return remote.name + "没有读出可用的字幕（" + remote.error + "），这次改用了系统识别，有些字可能不准";
  }
  if (missed) return missed + "，有些字可能不准";
  if (remote?.total && !remote.read) return remote.name + "没有读出可用的字，歌词仍由本机识别";
  if (result.verdict === "doubtful" || (method !== "caption" && !result.enhanced))
    return "有些字没有把握，可在搜索歌词的「修改歌词」里改";
  if (remote?.read) {
    const used = remote.tokens ? remote.tokens[0] + remote.tokens[1] : 0;
    return "字幕由" + remote.name + "照图读取" + (used ? "，用了 " + used + " token" : "");
  }
  if (method === "caption") return "已使用原视频上传的字幕";
  if (method === "visual") return "已按原视频画面的时间显示字幕，没有音轨可核对起唱时间";
  if (!result.hasVoice) return "缺少可靠音轨，已按字幕出现时间分行";
  return;
}

export async function extractCurrentLyrics(item: PlayData): Promise<Applied | undefined> {
  const target = targetFor(item);
  const key = songLyricsCacheKey(item);
  if (!target || !key || useVideoTask.getState().pending) return;
  const name = item.pageTitle || item.title;
  const bvid = target.kind === "online" ? target.bvid : undefined;
  const duration = (item.duration ?? 0) * 1000;
  const abort = new AbortController();
  const { signal } = abort;
  const progress = (label: string, fraction: number, committing = false) => {
    if (signal.aborted) return;
    const now = useVideoTask.getState().pending;
    const same = now?.abort === abort && now.label === label && now.committing === committing;
    // 界面只显示整数百分比，没有变化时不重绘。
    if (same && Math.round(now.fraction * 100) === Math.round(fraction * 100)) return;
    const draft = now?.draft;
    useVideoTask.setState({ pending: { key, name, abort, label, fraction, committing, draft } });
  };
  progress("查找本地视频", 0);
  try {
    const before = await readLyricsCacheByKey(key);
    signal.throwIfAborted();
    const preview: Preview = (draft, until, verdict) => {
      const { pending, editing } = useVideoTask.getState();
      if (signal.aborted || pending?.abort !== abort || verdict === "unreliable") return;
      if (before?.edited || editing === key) return;
      // 已有歌词时，等新歌词足够可靠并读到当前播放位置之后再换上。
      const behind = until < usePlayProgress.getState().currentTime * 1000;
      if (before?.lyrics && !pending.draft && (behind || draft.length < 4 || verdict !== "reliable")) return;
      useVideoTask.setState({ pending: { ...pending, draft } });
    };
    const result = await recognize(target, duration, signal, progress, preview, before);
    signal.throwIfAborted();
    const { selectedRegion, method } = result;
    const missed = await missedRemote(result);
    signal.throwIfAborted();
    const because = missed && "。" + missed;
    if (!validVerses(result.verses, result.duration) || (result.verses.length === 1 && result.duration > 30000)) {
      throw new NoCaptions("未识别到可靠的连续歌词，请在「从视频提取歌词」中手动框选" + because, result.remote);
    }
    if (result.verdict === "unreliable") {
      throw new NoCaptions(
        "画面里的字没能可靠识别，常见于手写或满屏特效字。可在「从视频提取歌词」中手动框选" + because,
        result.remote,
      );
    }
    // 同名本地视频可能是另一个剪辑；在线分 P 已按 BV 和 cid 精确匹配。
    if (target.kind === "local" && Math.abs(result.duration - result.expected) > 3000)
      throw new Error("同名视频和歌曲时长不符，请手动选择对应版本");
    const raw: VideoVerse[] = result.verses;
    const comparable = (result.hasVoice || method === "caption") && !raw.some(row => row.secondary);
    const aligned = result.aligned ?? (comparable ? calibrateLyrics(before, raw, result.duration) : undefined);
    let verses = aligned?.verses ?? result.verses;
    let text = aligned?.text ?? serializeLrcToText(verses);
    let translated =
      aligned?.translated ??
      (serializeLrcToText(raw.flatMap(row => (row.secondary ? [{ time: row.time, text: row.secondary }] : []))) ||
        undefined);
    // 系统文字识别不提供把握程度，同样不能直接替换已有歌词。
    const unsure = !aligned && (result.verdict === "doubtful" || (method !== "caption" && !result.enhanced));
    const edited = (aligned && before?.edited) || undefined;
    let offset: number | undefined;
    let kept: "editing" | "edited" | "unsure" | "fewer" | undefined;
    let previous: MusicLyrics | undefined;
    progress("保存歌词", 0.99);
    const saved = await replaceLyrics(key, bvid, old => {
      if (signal.aborted) return;
      if (old?.externalSource === "user" && (before?.externalSource !== "user" || old.lyrics !== before.lyrics)) return;
      // 以保存这一刻的缓存为准，提取期间可能刚刚搜到了歌词。
      // 只平移时间不会动到用户改过的字，其余情况都不能直接替换。
      const had = parseLrcToLines(old?.lyrics).length;
      // B 站字幕不在缓存里，正在改的也可能是它。
      if (!aligned && useVideoTask.getState().editing === key) kept = "editing";
      else if (had && !aligned) {
        if (old?.edited) kept = "edited";
        else if (unsure) kept = "unsure";
        else if (had >= 12 && verses.length * 2 < had) kept = "fewer";
      }
      if (kept) return;
      if (aligned && before && old?.lyrics && (old.lyrics !== before.lyrics || old.tLyrics !== before.tLyrics)) {
        const again = shiftAgain(old, before, aligned.delta, result.duration);
        if (again) ({ verses, text, translated } = again);
      }
      // 用户调过偏移，恰好补上了这次校正的误差。时间校正后偏移要归零，否则会补两次。
      if (aligned?.delta && old?.offset && Math.abs(old.offset + aligned.delta) <= 300) offset = old.offset;
      previous = old;
      // 写入已交给原生存储之后，不再接受取消。
      progress("保存歌词", 0.99, true);
      return { lyrics: text, tLyrics: translated, edited, ...(offset && { offset: 0 }) };
    });
    if (kept) {
      const waiting = { key, bvid, text, translated, verses, selectedRegion, method };
      useVideoTask.setState(state => ({ held: { ...state.held, [key]: waiting } }));
      addToast({
        title: {
          editing: "你正在修改这首歌词，没有替换",
          edited: "这首歌词你改过，没有替换",
          unsure: "有些字没有把握，先保留原歌词",
          fewer: "画面里只读出 " + verses.length + " 句，比原歌词少很多，先保留原歌词",
        }[kept],
        description: "识别结果已留下，可在「从视频提取歌词」中校对后采用" + (because || remoteProblem(result.remote)),
        color: "warning",
      });
      return;
    }
    if (!saved) {
      if (!signal.aborted) addToast({ title: "已保留你新选择的歌词", color: "default" });
      return;
    }
    const { last } = useVideoTask.getState();
    let cleared = offset;
    if (last?.key === key && previous?.lyrics === text && last.text === text && last.translated === translated) {
      previous = last.previous;
      cleared ??= last.offset;
    }
    const applied: Applied = {
      key,
      bvid,
      text,
      translated,
      verses,
      previous,
      selectedRegion,
      method,
      offset: cleared,
      edited,
    };
    dropHeld(key);
    useVideoTask.setState({
      last: applied,
      change: { key, lyrics: text, tLyrics: translated, offset: offset && 0 },
    });
    addToast({
      title: "已为「" + name + "」应用 " + verses.length + " 句歌词",
      description: summary(result, missed, aligned),
      color: "success",
    });
    return applied;
  } catch (error) {
    if (!signal.aborted) addToast({ title: "未替换原歌词", description: detail(error), color: "warning" });
  } finally {
    if (useVideoTask.getState().pending?.abort === abort) useVideoTask.setState({ pending: undefined });
  }
}

export async function undoVideoLyrics(key: string) {
  const { last, pending, editing } = useVideoTask.getState();
  if (!last || last.key !== key || pending) return;
  if (editing === key) {
    addToast({
      title: "还有没保存的修改",
      description: "先在「修改歌词」里放弃修改，才能撤销提取。保存后就不能再撤销",
      color: "warning",
    });
    return;
  }
  const { previous } = last;
  try {
    let restored = false;
    let offset: number | undefined;
    await updateLyricsCacheByKey(key, current => {
      if (
        useVideoTask.getState().last !== last ||
        useVideoTask.getState().pending ||
        current?.externalSource !== "user" ||
        current.lyrics !== last.text
      )
        return current;
      restored = true;
      // 采用之后用户又调过偏移时，以用户后来的设置为准。
      offset = current.offset ? undefined : last.offset;
      return {
        ...current,
        ...(offset && { offset }),
        lyrics: previous?.lyrics ?? "",
        tLyrics: previous?.tLyrics,
        externalSource: previous?.externalSource,
        edited: previous?.edited,
        externalBindingKey: previous?.externalBindingKey,
      };
    });
    if (!restored) {
      if (useVideoTask.getState().last === last) useVideoTask.setState({ last: undefined });
      return;
    }
    broadcastLyricsCacheRefresh(last.bvid, last.bvid ? undefined : key);
    useVideoTask.setState({
      last: undefined,
      change: { key, lyrics: previous?.lyrics, tLyrics: previous?.tLyrics, offset },
    });
    addToast({ title: "已恢复提取前的歌词", color: "success" });
  } catch {
    addToast({ title: "无法恢复原歌词，请重试", color: "danger" });
  }
}
