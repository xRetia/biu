/** 外部歌单来源展示与手动输入解析 */

/** 来源平台展示名（"kugou" 为已下线导入来源，历史任务仍需展示） */
export function getExternalSourceLabel(source: ExternalPlaylist["source"] | "kugou"): string {
  switch (source) {
    case "netease":
      return "网易云音乐";
    case "qqmusic":
      return "QQ 音乐";
    case "kugou":
      return "酷狗";
    case "kuwo":
      return "酷我音乐";
    case "qishui":
      return "汽水音乐";
    case "migu":
      return "咪咕音乐";
    case "spotify":
      return "Spotify";
    case "applemusic":
      return "Apple Music";
    case "ytmusic":
      return "YouTube Music";
    case "manual":
      return "手动输入";
  }
}

const MANUAL_ITEM_SEPARATORS = [" - ", " — ", " · ", "｜", "-", "—", "·"];

/**
 * 解析手动粘贴的歌曲列表，每行格式为「歌名 - 歌手」（歌手可省略）。
 * 无分隔符的行整行视为歌名。
 */
export function parseManualPlaylistText(text: string): ExternalPlaylistItem[] {
  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const separator = MANUAL_ITEM_SEPARATORS.find(sep => line.includes(sep));
      if (!separator) {
        return { title: line, artist: "" };
      }
      const [rawTitle, ...rawArtistParts] = line.split(separator);
      const title = rawTitle.trim();
      const artist = rawArtistParts.join(separator).trim();
      return title ? { title, artist } : { title: line, artist: "" };
    });
}
