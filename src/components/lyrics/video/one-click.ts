import { addToast } from "@heroui/react";
import { create } from "zustand";

import type { PlayData } from "@/store/play-list";

import {
  broadcastLyricsCacheRefresh,
  readLyricsCacheByKey,
  saveSelectedLyrics,
  updateLyricsCacheByKey,
} from "@/common/utils/lyrics-cache";

import type { VideoVerse } from "./segments";

import { serializeLrcToText } from "../get-lyrics";
import { songLyricsCacheKey } from "../local-lyrics";
import { calibrateLyrics } from "./calibrate";
import { validVerses } from "./editor";
import { defaultRegion, extractVideoLyrics, installModel, matchVideo, releaseVideo, fetchPicture } from "./media";
import { readUploadedCaptions } from "./uploaded";

interface Running {
  key: string;
  name: string;
  abort: AbortController;
  label: string;
  fraction: number;
  committing?: boolean;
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
}

interface VideoTask {
  pending?: Running;
  onManualChoice?: (key: string) => void;
  last?: Applied;
  change?: { key: string; lyrics?: string; tLyrics?: string };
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

// 包括用户在提取过程中再次明确选择了同一份歌词的情形。
export function manualLyricsChosen(key: string) {
  const { pending, last, onManualChoice } = useVideoTask.getState();
  onManualChoice?.(key);
  if (pending?.key === key) cancelVideoTask();
  if (last?.key === key) useVideoTask.setState({ last: undefined });
}

function detail(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "视频歌词提取失败";
}

async function recognize(
  target: VideoLyricTarget,
  duration: number,
  signal: AbortSignal,
  progress: (label: string, fraction: number) => void,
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
        hasVoice: false,
        selectedRegion: undefined,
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
        { enhanced: usePack, simplify: usePack, autoRegion: true },
      );
    };
    try {
      return { ...(await read(enhanced)), enhanced, expected, method };
    } catch (error) {
      signal.throwIfAborted();
      if (!enhanced || !/WinML|字幕模型|增强包|未识别到文字|没有连续出现的字幕/.test(detail(error))) throw error;
      return { ...(await read(false)), enhanced: false, expected, method };
    }
  } finally {
    await releaseVideo(source);
  }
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
    if (!signal.aborted) useVideoTask.setState({ pending: { key, name, abort, label, fraction, committing } });
  };
  progress("查找本地视频", 0);
  try {
    const before = await readLyricsCacheByKey(key);
    signal.throwIfAborted();
    const result = await recognize(target, duration, signal, progress);
    signal.throwIfAborted();
    const { selectedRegion, method } = result;
    if (!validVerses(result.verses, result.duration) || (result.verses.length === 1 && result.duration > 30000)) {
      throw new Error("未识别到可靠的连续歌词，请在「从视频提取歌词」中手动框选");
    }
    // 同名本地视频可能是另一个剪辑；在线分 P 已按 BV 和 cid 精确匹配。
    if (target.kind === "local" && Math.abs(result.duration - result.expected) > 3000)
      throw new Error("同名视频和歌曲时长不符，请手动选择对应版本");
    const raw: VideoVerse[] = result.verses;
    const aligned =
      (result.hasVoice || method === "caption") && !raw.some(row => row.secondary)
        ? calibrateLyrics(before, raw, result.duration)
        : undefined;
    const verses = aligned?.verses ?? result.verses;
    const text = aligned?.text ?? serializeLrcToText(verses);
    const translated =
      aligned?.translated ??
      (serializeLrcToText(raw.flatMap(row => (row.secondary ? [{ time: row.time, text: row.secondary }] : []))) ||
        undefined);
    let previous: MusicLyrics | undefined;
    progress("保存歌词", 0.99);
    const saved = await saveSelectedLyrics(key, bvid, text, translated, old => {
      if (signal.aborted) return false;
      if (old?.externalSource === "user" && (before?.externalSource !== "user" || old.lyrics !== before.lyrics))
        return false;
      previous = old;
      // 写入已交给原生存储之后，不再接受取消。
      progress("保存歌词", 0.99, true);
      return true;
    });
    if (!saved) {
      if (!signal.aborted) addToast({ title: "已保留你新选择的歌词", color: "default" });
      return;
    }
    const last = useVideoTask.getState().last;
    if (last?.key === key && previous?.lyrics === text && last.text === text && last.translated === translated) {
      previous = last.previous;
    }
    const applied: Applied = { key, bvid, text, translated, verses, previous, selectedRegion, method };
    useVideoTask.setState({
      last: applied,
      change: { key, lyrics: text, tLyrics: translated },
    });
    addToast({
      title: "已为「" + name + "」应用 " + verses.length + " 句歌词",
      description: aligned?.delta
        ? "原歌词与画面吻合，时间已整体" + (aligned.delta > 0 ? "延后" : "提前") + Math.abs(aligned.delta) + " 毫秒"
        : method === "caption"
          ? "已使用原视频上传的字幕"
          : method === "visual"
            ? "已按原视频画面的时间显示字幕"
            : !result.hasVoice
              ? "缺少可靠音轨，已按字幕出现时间分行"
              : !result.enhanced
                ? "已使用 Windows 系统识别"
                : undefined,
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
  const { last, pending } = useVideoTask.getState();
  if (!last || last.key !== key || pending) return;
  const { previous } = last;
  try {
    let restored = false;
    await updateLyricsCacheByKey(key, current => {
      if (
        useVideoTask.getState().last !== last ||
        useVideoTask.getState().pending ||
        current?.externalSource !== "user" ||
        current.lyrics !== last.text
      )
        return current;
      restored = true;
      return {
        ...current,
        lyrics: previous?.lyrics ?? "",
        tLyrics: previous?.tLyrics,
        externalSource: previous?.externalSource,
        externalBindingKey: previous?.externalBindingKey,
      };
    });
    if (!restored) {
      if (useVideoTask.getState().last === last) useVideoTask.setState({ last: undefined });
      return;
    }
    broadcastLyricsCacheRefresh(last.bvid, last.bvid ? undefined : key);
    useVideoTask.setState({ last: undefined, change: { key, lyrics: previous?.lyrics, tLyrics: previous?.tLyrics } });
    addToast({ title: "已恢复提取前的歌词", color: "success" });
  } catch {
    addToast({ title: "无法恢复原歌词，请重试", color: "danger" });
  }
}
