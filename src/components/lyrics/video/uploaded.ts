import { getLyric } from "@/service/ai-lyrics";
import { getWebPlayerInfo } from "@/service/web-player";

import { biliSubtitleBodyToLines, getBiliMusicRatio } from "../get-lyrics";
import { getSubtitleTrackKind, getSubtitleTrackUrl, sortSubtitleTracks } from "../subtitle-tracks";
import { validVerses } from "./editor";
import { cleanCaption } from "./segments";

/** 一键提取只接受同一分 P 的人工字幕。不要拿同名搜索结果或 AI 翻译替代画面。 */
export async function readUploadedCaptions(
  target: Extract<VideoLyricTarget, { kind: "online" }>,
  duration: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const cid = Number(target.cid);
  if (!Number.isSafeInteger(cid) || cid <= 0 || !target.bvid) return;
  const info = await getWebPlayerInfo({ bvid: target.bvid, cid });
  signal.throwIfAborted();
  if (info?.code !== 0) return;
  const tracks = sortSubtitleTracks(info.data?.subtitle?.subtitles);
  for (const track of tracks.filter(t => getSubtitleTrackKind(t) === "manual").slice(0, 3)) {
    signal.throwIfAborted();
    try {
      const url = new URL(getSubtitleTrackUrl(track), "https://www.bilibili.com/");
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.port ||
        !/\.(?:hdslb\.com|bilibili\.com)$/.test(url.hostname)
      )
        continue;
      const { body } = await getLyric(url.href);
      signal.throwIfAborted();
      if (!body?.length || body.length > 8000 || getBiliMusicRatio(body) > 0.4) continue;
      const verses = biliSubtitleBodyToLines(body).map(line => ({
        ...line,
        text: cleanCaption(line.text),
        review: false,
      }));
      const end = duration > 0 ? duration : (verses.at(-1)?.time ?? 0) + 1000;
      if (verses.length >= 2 && validVerses(verses, end)) return { verses, duration: end };
    } catch {
      signal.throwIfAborted();
    }
  }
}
