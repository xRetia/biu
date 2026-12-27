import { extractCoreTitle } from "@/components/lyrics/lyric-match";

import { formatUrlProtocol } from "./url";

const DURATION_MATCH_DIFF = 3;
const DURATION_LOOSE_DIFF = 10;
const MIN_NAME_SIMILARITY = 0.5;

/** 已确认匹配失败、本轮会话内不再重复搜索的本地条目 id */
const failedCoverIds = new Set<string>();

/** 归一化：去空格/全半角括号差异，转小写 */
function normalizeName(name?: string) {
  return (name || "").replace(/[()（）[\]【】\s]/g, "").toLowerCase();
}

/** Sørensen–Dice 二元组相似度，0~1；任一为空返回 0 */
export function nameSimilarity(a: string, b: string) {
  const sa = normalizeName(a);
  const sb = normalizeName(b);
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  if (sa.length < 2 || sb.length < 2) return sa === sb ? 1 : 0;

  const bigrams = new Map<string, number>();
  for (let i = 0; i < sa.length - 1; i++) {
    const gram = sa.slice(i, i + 2);
    bigrams.set(gram, (bigrams.get(gram) || 0) + 1);
  }
  let hits = 0;
  for (let i = 0; i < sb.length - 1; i++) {
    const gram = sb.slice(i, i + 2);
    const count = bigrams.get(gram) || 0;
    if (count > 0) {
      bigrams.set(gram, count - 1);
      hits++;
    }
  }
  return (2 * hits) / (sa.length - 1 + sb.length - 1);
}

/**
 * 从网易云搜索结果里挑出封面匹配候选：
 * 核心歌名相似度达标的前提下，优先时长最接近的（±3s 内算命中，±10s 内放宽）。
 */
export function pickNeteaseCoverCandidate(
  songs: NeteaseSong[],
  hints: { title: string; duration?: number },
): NeteaseSong | null {
  const coreTitle = extractCoreTitle(hints.title);
  const scored = songs
    .filter(song => song.id)
    .map(song => {
      const similarity = Math.max(
        nameSimilarity(coreTitle, song.name || ""),
        nameSimilarity(hints.title, song.name || ""),
      );
      const durationDiff =
        hints.duration && song.duration ? Math.abs(song.duration / 1000 - hints.duration) : undefined;
      return { song, similarity, durationDiff };
    })
    .filter(item => item.similarity >= MIN_NAME_SIMILARITY);

  if (!scored.length) return null;

  const strict = scored.filter(item => item.durationDiff !== undefined && item.durationDiff <= DURATION_MATCH_DIFF);
  const loose = scored.filter(item => item.durationDiff !== undefined && item.durationDiff <= DURATION_LOOSE_DIFF);
  const pool = strict.length ? strict : loose.length ? loose : scored.filter(item => item.durationDiff === undefined);
  const finalPool = pool.length ? pool : scored;

  return finalPool.sort(
    (a, b) =>
      b.similarity - a.similarity ||
      (a.durationDiff ?? Number.POSITIVE_INFINITY) - (b.durationDiff ?? Number.POSITIVE_INFINITY),
  )[0].song;
}

export interface LocalCoverItem {
  id: string;
  title: string;
  duration?: number;
  cover?: string;
  ownerName?: string;
  source?: "local" | "online";
}

/**
 * 本地条目封面兜底：没有内嵌/同目录封面时，按「标题 + 歌手 + 时长」在网易云搜
 * 匹配歌曲，取专辑封面回调给调用方写回播放列表（由 store 侧注入写入，避免循环依赖）。
 * 失败结果按条目 id 记忆，本轮会话内不重复搜索。
 */
export async function ensureLocalCover(item: LocalCoverItem, setCover?: (id: string, cover: string) => void) {
  if (item.source !== "local" || !item.id || !item.title?.trim()) return;
  if (item.cover || failedCoverIds.has(item.id)) return;

  failedCoverIds.add(item.id);

  try {
    const query = item.ownerName ? `${item.title} ${item.ownerName}` : item.title;
    const res = await window.electron.searchNeteaseSongs({ s: query, type: 1, limit: 10, offset: 0 });
    const picked = pickNeteaseCoverCandidate(res?.result?.songs || [], {
      title: item.title,
      duration: item.duration,
    });
    if (!picked?.id) return;

    const detail = await window.electron.getNeteaseSongDetail({ id: picked.id });
    const picUrl = formatUrlProtocol(detail?.songs?.[0]?.album?.picUrl);
    if (!picUrl) return;

    setCover?.(item.id, picUrl);
  } catch {
    // 封面兜底失败静默：列表项继续用占位图标
  }
}
