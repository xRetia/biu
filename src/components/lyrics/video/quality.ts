import type { SubtitleFrame, VideoVerse } from "./segments";

/**
 * reliable：可以直接替换歌词。
 * doubtful：大部分能看懂，但有不少没把握的字，或者句子少得不像整首。没有歌词时先用上，已有歌词时交给用户校对。
 * unreliable：画面上的字基本没读出来，任何情况下都不采用。
 */
export type Verdict = "reliable" | "doubtful" | "unreliable";

const LONG_VIDEO = 60000;
/** 很慢的歌也不会平均超过这么久才有一句。 */
const SPARSE = 9000;

export function judge(frames: SubtitleFrame[], verses: VideoVerse[], duration: number): Verdict {
  if (!verses.length) return "unreliable";
  const long = duration >= LONG_VIDEO;
  if (long && verses.length < 4) return "unreliable";
  const scores = frames.filter(f => f.lines.length && f.scores?.length).map(f => Math.min(...f.scores!));
  // 系统文字识别不提供把握程度，只能剔除明显的碎片。
  if (!scores.length) {
    const scraps = verses.filter(v => [...v.text.matchAll(/[\p{L}\p{N}]/gu)].length <= 1).length;
    return scraps * 3 > verses.length ? "unreliable" : "reliable";
  }
  const share = (least: number) => scores.filter(score => score >= least).length / scores.length;
  const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  const sparse = long && duration / verses.length > SPARSE;
  if (mean < 0.5 || (sparse && share(0.8) < 0.8)) return "unreliable";
  return share(0.5) >= 0.9 && mean >= 0.8 && !sparse ? "reliable" : "doubtful";
}
