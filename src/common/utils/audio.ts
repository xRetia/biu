import log from "electron-log/renderer";
import moment from "moment";

import { getAudioWebStreamUrl } from "@/service/audio-web-url";
import { getPlayerPlayurl, type DashAudio } from "@/service/player-playurl";
import { useUser } from "@/store/user";

import { audioQualitySort } from "../constants/audio";
import { VideoFnval } from "../constants/video";
import { getUrlParams } from "./url";

export type AudioSource = {
  audioUrl: string;
  isLossless: boolean;
  isDolby?: boolean;
  audioCodecs?: string;
  audioBandwidth?: number;
};

type PlaybackUrls = Omit<AudioSource, "audioUrl"> & {
  audioUrl?: string;
  fallbackSources?: AudioSource[];
  videoUrl?: string;
  videoResolution?: string;
};

// 仅做格式探测，不设置 src。无法探测时交由实际播放判断。
const probe = typeof Audio === "undefined" ? undefined : new Audio();

export function isAudioSourceSupported({ isDolby, isLossless, audioCodecs }: Partial<AudioSource>) {
  if (!probe?.canPlayType) return true;
  const codec = audioCodecs?.toLowerCase() || (isDolby ? "ec-3" : isLossless ? "flac" : "");
  if (!codec) return true;
  const canPlay = (name: string) => Boolean(probe.canPlayType(`audio/mp4; codecs="${name}"`));
  return canPlay(codec) || (codec === "flac" && canPlay("fLaC"));
}

function isMediaUrl(value?: string): value is string {
  if (!value || !/^https?:\/\//i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.username && !url.password;
}

/** 每档只尝试主地址和一个不同的备用地址，避免故障时长时间遍历 CDN。 */
function mediaUrls(urls: string[]) {
  const valid = new Set<string>();
  for (const raw of urls) {
    if (typeof raw !== "string") continue;
    const url = raw.startsWith("//") ? `https:${raw}` : raw;
    if (isMediaUrl(url)) valid.add(url);
    if (valid.size === 2) break;
  }
  return [...valid];
}

function dashUrls(track: Pick<DashAudio, "baseUrl" | "base_url" | "backupUrl" | "backup_url">) {
  return mediaUrls([track.baseUrl, track.base_url, ...(track.backupUrl ?? []), ...(track.backup_url ?? [])]);
}

function trackSources(track?: DashAudio, kind?: "flac" | "dolby"): AudioSource[] {
  if (!track) return [];
  const info = {
    isLossless: kind === "flac",
    isDolby: kind === "dolby",
    audioCodecs: track.codecs?.toLowerCase(),
    audioBandwidth: track.bandwidth,
  };
  if (!isAudioSourceSupported(info)) return [];
  return dashUrls(track).map(audioUrl => ({ ...info, audioUrl }));
}

function playbackUrls(sources: AudioSource[]): PlaybackUrls {
  const seen = new Set<string>();
  const [primary, ...fallbackSources] = sources.filter(({ audioUrl }) => {
    if (seen.has(audioUrl)) return false;
    seen.add(audioUrl);
    return true;
  });
  return primary ? { ...primary, fallbackSources } : { isLossless: false };
}

function sortAudio(audio: DashAudio[]) {
  return audio.toSorted((a, b) => {
    if (a.bandwidth !== b.bandwidth) {
      return b.bandwidth - a.bandwidth;
    }

    const indexA = audioQualitySort.indexOf(a.id);
    const indexB = audioQualitySort.indexOf(b.id);
    if (indexA === -1) return 1;
    if (indexB === -1) return -1;
    return indexB - indexA;
  });
}

function selectAudioByQuality(audioList: DashAudio[], quality: AudioQuality) {
  const tiers = sortAudio(audioList)
    .map(track => trackSources(track))
    .filter(sources => sources.length);
  if (!tiers.length) return [];
  // 按偏好起步，只向下回退。B 站常规音频有高、中、低三档，限制异常响应的尝试次数。
  const start = quality === "low" ? tiers.length - 1 : quality === "medium" ? Math.floor((tiers.length - 1) / 2) : 0;
  return tiers.slice(start, start + 3).flat();
}

export async function getDashUrl(
  bvid: string,
  cid: string | number,
  audioQuality: AudioQuality = "auto",
): Promise<PlaybackUrls> {
  try {
    const getUrlInfoRes = await getPlayerPlayurl({
      bvid,
      cid,
      fnval: VideoFnval.AllDash,
    });

    const dash = getUrlInfoRes?.data?.dash;
    const video = dash?.video?.[0];
    const sources: AudioSource[] = [];

    if (audioQuality === "auto" || audioQuality === "lossless") {
      sources.push(...trackSources(dash?.flac?.audio, "flac"), ...trackSources(dash?.dolby?.audio?.[0], "dolby"));
    }
    sources.push(...selectAudioByQuality(dash?.audio ?? [], audioQuality));

    return {
      ...playbackUrls(sources),
      videoUrl: video && dashUrls(video)[0],
      videoResolution: video && `${video.width}x${video.height}`,
    };
  } catch {
    log.error("[Get video play url error]", { bvid, cid });
    return {
      isLossless: false,
    };
  }
}

/**
 * 登录情况下获取音乐播放链接
 */
export const getAudioUrl = async (sid: number | string): Promise<PlaybackUrls> => {
  const res = await getAudioWebStreamUrl({
    songid: sid,
    quality: useUser.getState().user?.vipStatus ? 3 : 2,
    privilege: 2,
    mid: useUser.getState().user?.mid || 0,
    platform: "web",
  });

  const isFlac = res?.data?.type === 3;

  return playbackUrls(
    mediaUrls(res?.data?.cdns ?? []).map(audioUrl => ({
      audioUrl,
      audioCodecs: isFlac ? "flac" : "",
      isLossless: isFlac,
    })),
  );
};

/** URL是否有效 */
export const isUrlValid = (url?: string): url is string => {
  return isMediaUrl(url) && moment().isBefore(moment.unix(Number(getUrlParams(url).deadline)));
};
