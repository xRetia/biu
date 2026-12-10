import type { WebPlayerSubtitle } from "@/service/web-player";

/**
 * B 站字幕轨类型：
 * - manual：UP 主或观众上传的字幕，通常是准确歌词
 * - ai：B 站 AI 语音识别出的原语言字幕，唱歌部分经常听错
 * - ai-translated：在 AI 识别结果上再机翻的其他语言，不适合当歌词
 */
export type SubtitleTrackKind = "manual" | "ai" | "ai-translated";

export const SUBTITLE_TRACK_KIND_LABEL: Record<SubtitleTrackKind, string> = {
  manual: "UP 主上传",
  ai: "AI 识别",
  "ai-translated": "AI 翻译",
};

const KIND_ORDER: Record<SubtitleTrackKind, number> = { manual: 0, ai: 1, "ai-translated": 2 };

/** 字幕文件地址，缺失时返回空字符串 */
export function getSubtitleTrackUrl(track: WebPlayerSubtitle) {
  return track.subtitle_url || track.subtitle_url_v2 || "";
}

/**
 * 判断字幕轨类型。B 站 AI 字幕的 lan 以 `ai-` 开头（如 ai-zh、ai-en）、type 为 1；
 * 其中 ai_type 为 1 的是在识别结果上机翻出来的其他语言。
 */
export function getSubtitleTrackKind(track: WebPlayerSubtitle): SubtitleTrackKind {
  const isAi = track.type === 1 || Boolean(track.lan?.toLowerCase().startsWith("ai-"));
  if (!isAi) return "manual";

  return track.ai_type === 1 ? "ai-translated" : "ai";
}

/** 中文轨排在同类型其他语言前面 */
function isChineseTrack(track: WebPlayerSubtitle) {
  return /^(ai-)?zh/i.test(track.lan ?? "");
}

/**
 * 按「UP 主上传 → AI 识别 → AI 翻译」排序，同类型内中文优先，其余保持接口顺序；
 * 没有字幕地址的轨直接去掉。
 */
export function sortSubtitleTracks(tracks: WebPlayerSubtitle[] | undefined) {
  return (tracks ?? [])
    .filter(track => Boolean(getSubtitleTrackUrl(track)))
    .map((track, index) => ({ track, index }))
    .toSorted((a, b) => {
      const kindDiff = KIND_ORDER[getSubtitleTrackKind(a.track)] - KIND_ORDER[getSubtitleTrackKind(b.track)];
      if (kindDiff) return kindDiff;

      const zhDiff = Number(isChineseTrack(b.track)) - Number(isChineseTrack(a.track));
      if (zhDiff) return zhDiff;

      return a.index - b.index;
    })
    .map(item => item.track);
}

/**
 * 自动取歌词时使用的字幕轨：优先 UP 主上传，其次 AI 识别的原语言；
 * AI 机翻轨只是识别结果的二次翻译，不会被自动选用。
 */
export function pickAutoSubtitleTrack(tracks: WebPlayerSubtitle[] | undefined) {
  return sortSubtitleTracks(tracks).find(track => getSubtitleTrackKind(track) !== "ai-translated");
}
