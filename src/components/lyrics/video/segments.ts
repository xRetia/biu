import { alignRepeats } from "./repeats";
import { arrangeScreens } from "./screens";

/** 时间统一为相对于视频起点的毫秒。 */
export type SubtitleFrame = VideoLyricAnalysis["frames"][number];
export type VocalCue = VideoLyricAnalysis["cues"][number];

export interface VideoVerse {
  time: number;
  text: string;
  review: boolean;
  /** 同屏双语字幕的下行，始终与主行使用同一个起点。 */
  secondary?: string;
}

interface Track {
  start: number;
  end: number;
  /** 滚动双行时下行是预告，记录它成为第一行的时刻。 */
  promoted?: number;
  votes: Map<string, number>;
  subtitles?: Map<string, number>;
  stableSecondary?: string;
  samples: number;
  latest: string;
}

export function cleanCaption(text: string) {
  // OCR 内容和用户编辑均不能给同一行注入第二个时间戳。
  return (
    text
      .replace(/\[\d+:\d+(?:[.:]\d+)?\]|<\d+:\d+(?:[.:]\d+)?>/g, "")
      // 同一行里的空格是画面上的停顿，保留；汉字之间的换行只是排版。
      .replace(/(\p{Script=Han})\s*\n\s*(?=\p{Script=Han})/gu, "$1")
      .replace(/\s+/gu, " ")
      .replace(/^[♪♫♩\s]+|[♪♫♩\s]+$/gu, "")
      .trim()
  );
}

/** Windows 系统识别会在每个汉字之间插入空格，无法用来判断画面上的停顿。 */
function cleanSystemText(text: string) {
  return cleanCaption(text).replace(/([一-鿿]) +(?=[一-鿿])/gu, "$1");
}

export function textKey(text: string) {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** 只在相邻帧容许少量错字；同一画面的两行永远分别追踪。 */
function similarity(a: string, b: string) {
  if (a === b) return 3;
  if (a.startsWith(b) || b.startsWith(a)) return 2;
  // 运动背景的横线偶尔被当成首尾的字；中间的稳定文本仍属同一轨。
  if (Math.min(a.length, b.length) >= 4 && Math.abs(a.length - b.length) <= 2 && (a.includes(b) || b.includes(a)))
    return 1;
  // 遮挡有时会吞掉中间一个字。只比较很短的候选，限制编辑距离计算的开销。
  const min = Math.min(a.length, b.length);
  const max = Math.max(a.length, b.length);
  if (min < 4 || max > 80 || max - min > 2) return 0;
  const threshold = Math.min(3, Math.floor(max / 4));
  const cost = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = cost[0];
    cost[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = cost[j];
      cost[j] = Math.min(above + 1, cost[j - 1] + 1, diagonal + Number(a[i - 1] !== b[j - 1]));
      diagonal = above;
    }
  }
  return cost[b.length] <= threshold ? 1 : 0;
}

export function script(text: string) {
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "kana";
  if (/\p{Script=Hangul}/u.test(text)) return "hangul";
  if (/\p{Script=Han}/u.test(text)) return "han";
  if (/\p{Script=Latin}/u.test(text)) return "latin";
  return "";
}
/** 已确定是双语字幕后，这一屏的两行是否为原文和译文。日文歌里会有整句汉字或英文，译文的文字体系不变。 */
export function isPair(layout: string, upper: string, lower: string) {
  const [main, other] = layout.split("-");
  const [a, b] = [script(upper), script(lower)];
  return b === other && a !== "" && (a !== b || main === "kana");
}

// 双语上下行会长时间按固定文字体系一起换屏。单次同屏或同语种滚动不能当作译文。
export function pairedLayout(frames: SubtitleFrame[]) {
  // 译文的文字体系固定，原文可能偶尔换成英文，因此按下面一行归类。
  const votes = new Map<string, { count: number; primary: Set<string>; secondary: Set<string>; main: string[] }>();
  let total = 0;
  for (const { lines, samples } of frames) {
    if (!lines.length) continue;
    total += samples;
    if (lines.length !== 2) continue;
    const a = script(lines[0]),
      b = script(lines[1]);
    if (!a || !b || a === b) continue;
    const vote = votes.get(b) ?? { count: 0, primary: new Set<string>(), secondary: new Set<string>(), main: [] };
    vote.count += samples;
    vote.primary.add(textKey(lines[0]));
    vote.secondary.add(textKey(lines[1]));
    vote.main.push(a);
    votes.set(b, vote);
  }
  for (const [other, { count, primary, secondary, main }] of votes) {
    if (count * 5 < total * 3 || primary.size < 3 || secondary.size < 3) continue;
    const times = (kind: string) => main.filter(item => item === kind).length;
    return main.reduce((best, kind) => (times(kind) > times(best) ? kind : best)) + "-" + other;
  }
}

function trackRows(frames: SubtitleFrame[], duration: number, cues: VocalCue[]) {
  const tracks: Track[] = [];
  const layout = pairedLayout(frames);
  let active: Track[] = [];
  let onset = 0;
  for (const [i, frame] of frames.entries()) {
    const end = frames[i + 1]?.time ?? duration;
    while (onset < cues.length && (cues[onset].time < frame.time - 250 || cues[onset].strength < 0.65)) onset++;
    const newPhrase = onset < cues.length && cues[onset].time <= frame.time + 600;
    active = active.filter(track => frame.time - track.end <= 260);
    const rows = frame.lines.map(cleanSystemText).filter(text => textKey(text));
    const sub = layout && rows.length === 2 && isPair(layout, rows[0], rows[1]) ? rows.pop() : undefined;
    const subKey = sub && textKey(sub);
    // 解码器可以把连续画面压成一条记录。未压缩时也要求新副行至少出现两帧。
    const stableSub = sub && (frame.samples >= 2 || cleanSystemText(frames[i + 1]?.lines[1] ?? "") === sub);
    for (const [row, text] of rows.entries()) {
      const signature = textKey(text);
      let score = 0,
        best: Track | undefined;
      for (const track of active) {
        if (track.end > frame.time) continue;
        const fit = similarity(track.latest, signature);
        if (sub && track.samples >= 2 && track.subtitles && !track.subtitles.has(sub)) {
          // 同一句逐字展开时，副行只增减标点不能把未显示完的前半句单独留下。
          if (fit < 3 && frame.samples >= 2 && subKey !== track.stableSecondary) continue;
          // 再次起唱时，主行可能相同而副行已换词。不能把两屏分别投票拼成一组。
          if (newPhrase && stableSub && subKey && track.stableSecondary && !similarity(track.stableSecondary, subKey))
            continue;
        }
        // 新起唱恰逢稳定文案改变时，保护只差一字的复唱，避免投票把新句当成错字。
        if (newPhrase && rows.length === 1 && ((track.samples >= 4 && fit < 3) || frame.time > track.end)) continue;
        if (fit > score) {
          best = track;
          score = fit;
        }
      }
      if (!best) {
        best = { start: frame.time, end, samples: 0, votes: new Map(), latest: signature };
        active.push(best);
        tracks.push(best);
      }
      if (row === 0) best.promoted ??= frame.time;
      best.latest = signature;
      best.end = end;
      best.samples += frame.samples;
      best.votes.set(text, (best.votes.get(text) ?? 0) + frame.samples);
      if (sub) {
        best.subtitles ??= new Map();
        best.subtitles.set(sub, (best.subtitles.get(sub) ?? 0) + frame.samples);
        if (stableSub) best.stableSecondary = subKey;
      }
    }
  }
  return (
    tracks
      .filter(t => t.samples > 1 && t.end > t.start)
      // 全程同一标识且还有其他字幕时排除水印，保留只有单句的短视频。
      .filter(
        t =>
          !(
            t.end - t.start >= 12000 &&
            t.end - t.start > duration * 0.85 &&
            tracks.some(other => other !== t && other.samples >= 3)
          ),
      )
      .map(t => {
        const votes = [...t.votes].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
        let [text, support] = votes[0];
        for (const [variant, count] of votes) {
          if (
            count >= 2 &&
            textKey(variant).startsWith(textKey(text)) &&
            textKey(variant).length > textKey(text).length
          ) {
            text = variant;
            support = count;
          }
        }
        const secondary = t.subtitles && [...t.subtitles].sort((a, b) => b[1] - a[1])[0];
        const review = support * 2 <= t.samples || (!!secondary && secondary[1] * 2 <= t.samples);
        return { text, secondary: secondary?.[0], start: t.promoted ?? t.start, end: t.end, review, support };
      })
      .sort((a, b) => a.start - b.start)
  );
}

export function joinWords(left: string, right: string, gap = "") {
  if (/\b[a-z]\.$/i.test(left) && /^[a-z]\./i.test(right)) return left + right;
  const wordBoundary = /[a-z0-9]$/i.test(left) && /^[a-z0-9]/i.test(right);
  const afterPunctuation = /[a-z0-9][.,!?;:]+$/i.test(left) && /^[a-z]/i.test(right);
  return left + (wordBoundary || afterPunctuation ? " " : gap) + right;
}

interface Span extends VideoVerse {
  end: number;
}

// 淡入、遮挡时最初几帧可能各自错了不同的字，没能形成稳定轨道。
// 只有多帧和独立起声都指向同一句时才回溯时间，不把残缺的字拿来投票。
function fadedStart(frames: SubtitleFrame[], cues: VocalCue[], row: { text: string; start: number }, after: number) {
  const stable = textKey(row.text);
  if (stable.length < 6 || stable.length > 80 || row.start - after < 500) return;
  const earliest = Math.max(after, row.start - 1500);
  const cue = cues.findLast(c => c.strength >= 0.65 && c.time >= earliest && c.time <= row.start - 480);
  if (!cue) return;
  let matches = 0;
  for (const frame of frames) {
    if (frame.time >= row.start) break;
    if (frame.time < after || Math.abs(frame.time - cue.time) > 550 || frame.lines.length !== 1) continue;
    const sample = textKey(frame.lines[0]);
    if (sample.length !== stable.length) continue;
    let same = 0;
    for (let i = 0; i < stable.length; i++) if (sample[i] === stable[i]) same++;
    if (same >= stable.length * 0.6 && ++matches >= 2) return cue;
  }
}

function nearestStart(cues: VocalCue[], start: number, end: number, after: number) {
  let result: VocalCue | undefined;
  let best = -Infinity;
  for (const cue of cues) {
    if (cue.time >= end) break;
    if (cue.time <= after || cue.time < start - 480) continue;
    const delta = cue.time - start;
    if (cue.strength < 0.35 || Math.abs(delta) > (cue.strength >= 0.65 ? 850 : 300)) continue;
    const rank = cue.strength * 900 - Math.abs(delta);
    if (rank > best) {
      result = cue;
      best = rank;
    }
  }
  return result;
}

function groupVoices(cues: VocalCue[]) {
  const phrases: VocalCue[] = [];
  for (const cue of cues) {
    const prev = phrases.at(-1);
    if (prev && cue.strength < 0.65 && cue.time - prev.end <= 160) prev.end = cue.end;
    else phrases.push({ ...cue });
  }
  return phrases;
}

/** 画面给出文字和近似时间；发声信息只校正已有候选，不凭音频补写任何字。 */
export function segmentLyrics(
  frames: SubtitleFrame[],
  rawCues: VocalCue[],
  duration: number,
  bands: number[] = [],
  exact = false,
): VideoVerse[] {
  if (exact) return arrangeScreens(frames, rawCues, duration);
  const cues = groupVoices(rawCues);
  const tracks = trackRows(frames, duration, cues);
  const rows: typeof tracks = [];
  for (const track of tracks) {
    const prev = rows.at(-1);
    // 同一行中间的一次短暂遮挡不应制造第二次开唱；有独立的下一次起声则保留。
    if (
      prev &&
      track.start >= prev.end &&
      track.start - prev.end <= 800 &&
      (textKey(prev.text) === textKey(track.text) ||
        (Math.min(prev.support, track.support) <= 5 && similarity(textKey(prev.text), textKey(track.text)) === 1)) &&
      !cues.some(cue => cue.strength >= 0.65 && Math.abs(cue.time - track.start) < 500)
    ) {
      if (track.support > prev.support) {
        prev.text = track.text;
        prev.secondary = track.secondary ?? prev.secondary;
      } else prev.secondary ??= track.secondary;
      prev.support += track.support;
      prev.review = true;
      prev.end = track.end;
      continue;
    }
    rows.push(track);
  }
  const spans: Span[] = [];
  for (const [i, row] of rows.entries()) {
    const prev = spans.at(-1);
    const next = rows[i + 1];
    const simultaneous = prev && row.start < prev.end - 260;
    const bound = next && next.start > row.start ? Math.min(row.end, next.start) : row.end;
    let voice: VocalCue | undefined;
    if (prev && simultaneous) {
      // 同屏两句共用画面时间：寻找前一句之后的新起音。没有分界证据就按折行处理。
      voice = cues.find(
        cue =>
          cue.time > prev.time + 450 && cue.time >= row.start - 100 && cue.time < bound - 100 && cue.strength >= 0.65,
      );
      if (!voice) {
        prev.text = joinWords(prev.text, row.text);
        prev.end = Math.max(prev.end, row.end);
        prev.review = true;
        continue;
      }
    } else {
      voice = nearestStart(cues, row.start, bound, prev?.time ?? -1);
      if (!voice || voice.strength < 0.65) {
        const earlier = fadedStart(frames, cues, row, prev?.end ?? 0);
        if (earlier) {
          voice = earlier;
          row.review = true;
        }
      }
      // 画面切换处已有发声，不能跳到半秒以后的另一个重音。保守沿用画面时间。
      if (
        voice &&
        voice.time - row.start > 450 &&
        rawCues.some(c => c.time <= row.start + 150 && c.end >= row.start - 100 && c.strength < 0.65)
      ) {
        voice = { ...voice, time: row.start, strength: 0 };
      }
    }
    const time = voice?.time ?? row.start;
    if (
      prev &&
      !simultaneous &&
      !prev.secondary &&
      !row.secondary &&
      row.start - prev.end <= 260 &&
      textKey(prev.text) !== textKey(row.text) &&
      !/[。！？!?；;]$/.test(prev.text) &&
      prev.text.length + row.text.length <= 30
    ) {
      // 只有声音跨过切屏点且没有独立起音时才拼接，避免把两个短句强行合成一行。
      const continuous = cues.some(
        cue => cue.time < row.start - 150 && cue.end > row.start + 100 && cue.end - cue.time < 8000,
      );
      const shortScreen = Math.min(prev.end - prev.time, row.end - row.start) <= 2200;
      if (
        continuous &&
        !voice &&
        shortScreen &&
        row.end - prev.time <= 6000 &&
        (Math.min(prev.text.length, row.text.length) <= 8 || prev.end - prev.time < 1400)
      ) {
        prev.text = joinWords(prev.text, row.text);
        prev.end = row.end;
        prev.review = true;
        continue;
      }
    }
    if (prev && time <= prev.time) continue;
    spans.push({ ...row, time, review: row.review || !voice || voice.strength < 0.65 });
  }
  if (rawCues.length && bands.length)
    alignRepeats(
      spans,
      spans.map(row => textKey(row.text)),
      bands,
    );
  return spans.map(({ time, text, review, secondary }) => ({
    time: Math.round(time),
    text,
    review,
    ...(secondary ? { secondary } : {}),
  }));
}
