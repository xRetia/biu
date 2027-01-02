import {
  broadcastLyricsCacheRefresh,
  readLyricsCacheByKey,
  saveWordUpgrade,
  updateLyricsCacheByKey,
} from "@/common/utils/lyrics-cache";

import {
  getLyricsAuto,
  hasWordTiming,
  parseLrcToLines,
  serializeLrcToText,
  upgradeCachedLyricsToWordsWithStatus,
  wordUpgradeSourceKey,
} from "./get-lyrics";

/** 本地歌曲的歌词缓存 key：复用 MusicLyrics 缓存结构，id 是本地路径的稳定 md5 */
export function localLyricsCacheKey(id: string) {
  return `local-${id}`;
}

/**
 * 歌曲歌词缓存 key 的统一出口：本地条目用 `local-<id>`，在线条目用 `bvid-cid`。
 * 主窗口、迷你窗、桌面歌词与搜索弹窗的缓存读写都走这里，避免各写一套判断。
 */
export function songLyricsCacheKey(
  item?: { source?: "local" | "online"; id?: string; bvid?: string; cid?: string } | null,
) {
  if (!item) return "";
  if (item.source === "local") return item.id ? localLyricsCacheKey(item.id) : "";
  return item.bvid && item.cid ? `${item.bvid}-${item.cid}` : "";
}

/** file:// URL 转回本地路径（本页 toFileUrl 的逆操作，Windows 路径已统一为 / 分隔） */
export function fileUrlToPath(url?: string) {
  if (!url?.startsWith("file://")) return undefined;
  return url.slice("file://".length);
}

export interface LocalLyricsQuery {
  localOnly?: boolean;
  /** 本地条目稳定 id（路径 md5），作缓存 key */
  id: string;
  /** 音频绝对路径，用于查找同目录 .lrc */
  audioPath?: string;
  /** 歌曲标题（元数据标题或文件名） */
  title: string;
  /** 歌手（元数据），用于互联网搜索匹配 */
  artist?: string;
  /** 时长（秒），用于互联网搜索匹配 */
  duration?: number;
}

/**
 * 本地歌曲歌词解析链：
 * 1. LyricsCache（key `local-<id>`，三窗口共享）；
 * 2. 音频同目录的 .lrc 文件（命中后回写缓存）；
 * 3. 互联网搜索（网易云 / QQ 音乐 / 酷狗，复用在线歌曲的匹配打分链）。
 * 任何一级命中都写入缓存，保证主窗口/迷你窗/桌面歌词后续直接读缓存。
 */
export async function resolveLocalLyrics(
  query: LocalLyricsQuery,
): Promise<{ lyrics: LyricLine[]; tLyrics: LyricLine[] } | null> {
  if (!query.id || !query.title?.trim()) return null;

  const key = localLyricsCacheKey(query.id);

  const adopt = async (lyricsText: string, tLyricsText?: string) => {
    if (!lyricsText.trim()) return null;
    const lyrics = parseLrcToLines(lyricsText);
    if (!lyrics.length) return null;
    const tLyrics = parseLrcToLines(tLyricsText);
    try {
      const saved = await updateLyricsCacheByKey(key, previous =>
        previous?.externalSource === "user"
          ? previous
          : { ...previous, lyrics: lyricsText, tLyrics: tLyricsText || "" },
      );
      // 读取文件或联网期间可能已经手动选词。返回同一版本给发起请求的窗口。
      if (saved?.externalSource === "user") {
        const manual = parseLrcToLines(saved.lyrics);
        if (manual.length) return { lyrics: manual, tLyrics: parseLrcToLines(saved.tLyrics) };
      }
    } catch {
      // 缓存失败不阻塞展示
    }
    return { lyrics, tLyrics };
  };

  const cached = await readLyricsCacheByKey(key);
  if (cached?.lyrics) {
    let lyrics = parseLrcToLines(cached.lyrics);
    if (lyrics.length) {
      let tLyrics = parseLrcToLines(cached.tLyrics);
      if (
        !query.localOnly &&
        !hasWordTiming(lyrics) &&
        cached.externalSource !== "user" &&
        !(cached.wordsChecked && cached.wordsCheckedWith === wordUpgradeSourceKey())
      ) {
        try {
          const outcome = await upgradeCachedLyricsToWordsWithStatus(lyrics, tLyrics, {
            artist: query.artist,
            duration: query.duration,
            title: query.title,
          });
          // 超时/网络失败无法确认是否有逐字版本：不写 wordsChecked，下次加载继续重试
          if (!outcome.result && !outcome.conclusive) {
            return { lyrics, tLyrics };
          }
          const upgraded = outcome.result;
          const { entry, applied } = await saveWordUpgrade(
            key,
            cached,
            wordUpgradeSourceKey(),
            upgraded
              ? {
                  lyrics: serializeLrcToText(upgraded.lyrics),
                  tLyrics: serializeLrcToText(upgraded.tLyrics),
                }
              : undefined,
          );
          if (!applied) {
            // 等待期间其他窗口可能已采用、编辑或撤销了歌词。
            if (!entry?.lyrics) return null;
            return { lyrics: parseLrcToLines(entry.lyrics), tLyrics: parseLrcToLines(entry.tLyrics) };
          }
          if (upgraded) {
            lyrics = upgraded.lyrics;
            tLyrics = upgraded.tLyrics;
            broadcastLyricsCacheRefresh(undefined, key);
          }
        } catch {
          // 后台升级失败不影响当前歌词
        }
      }
      return { lyrics, tLyrics };
    }
  }

  if (query.audioPath) {
    const raw = await window.electron.readLocalLyric(query.audioPath, query.title).catch(() => null);
    if (raw) {
      const adopted = await adopt(raw);
      if (adopted) return adopted;
    }
  }

  if (query.localOnly) return null;
  const result = await getLyricsAuto({
    keyword: query.title,
    artist: query.artist,
    duration: query.duration,
  });
  if (result?.lyrics.length) {
    const adopted = await adopt(serializeLrcToText(result.lyrics), serializeLrcToText(result.tLyrics));
    if (adopted) return adopted;
    return result;
  }

  return null;
}
