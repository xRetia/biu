/** 外部歌单来源展示与手动输入解析 */

const PLAYLIST_OUT_PLATFORMS = new Set<ExternalPlaylistPlatform>([
  "netease",
  "qqmusic",
  "kugou",
  "kuwo",
  "qishui",
  "migu",
  "spotify",
  "applemusic",
  "ytmusic",
]);

const asTrimmedString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const parsePlaylistOutTrack = (value: unknown): ExternalPlaylistItem | null => {
  const track = asRecord(value);
  if (!track) return null;
  const title = asTrimmedString(track.title);
  if (!title) return null;

  let artist = asTrimmedString(track.artist);
  if (!artist && Array.isArray(track.artists)) {
    artist = track.artists.map(asTrimmedString).filter(Boolean).join(" / ");
  }

  const durationMs = typeof track.durationMs === "number" && track.durationMs > 0 ? track.durationMs : undefined;
  const durationSeconds = typeof track.duration === "number" && track.duration > 0 ? track.duration : undefined;
  const duration =
    durationMs !== undefined
      ? Math.round(durationMs / 1000)
      : durationSeconds !== undefined
        ? Math.round(durationSeconds)
        : undefined;

  const rawId = track.id;
  const sourceId = rawId !== undefined && rawId !== null && String(rawId).trim() ? String(rawId).trim() : undefined;

  return { title, artist, duration, sourceId };
};

/** 解析 PlaylistOut Canonical JSON 导出文件（兼容旧版 artists / duration 字段），转换为内部 ExternalPlaylist */
export function parsePlaylistOutJson(text: string): ExternalPlaylist {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("JSON 文件解析失败，请检查文件内容");
  }

  const data = asRecord(raw);
  if (!data) {
    throw new Error("JSON 格式不正确，需要 PlaylistOut 导出的歌单 JSON");
  }

  if (!Array.isArray(data.tracks)) {
    throw new Error("JSON 中缺少曲目列表（tracks）");
  }

  const items = data.tracks.map(parsePlaylistOutTrack).filter((item): item is ExternalPlaylistItem => item !== null);
  if (!items.length) {
    throw new Error("JSON 中没有可导入的歌曲");
  }

  const platform = asTrimmedString(data.platform);
  const source: ExternalPlaylist["source"] = PLAYLIST_OUT_PLATFORMS.has(platform as ExternalPlaylistPlatform)
    ? (platform as ExternalPlaylistPlatform)
    : "manual";

  const retrieval = asRecord(data.retrieval);
  const retrievalMessage = asTrimmedString(retrieval?.message);
  const isPartial = data.isPartial === true;
  const creator = asTrimmedString(data.creator);
  const description = asTrimmedString(data.description);
  const coverUrl = asTrimmedString(data.coverUrl);
  const trackCount = typeof data.trackCount === "number" && data.trackCount > 0 ? data.trackCount : undefined;
  const rawId = data.id;

  return {
    source,
    id: rawId !== undefined && rawId !== null ? String(rawId) : "",
    title: asTrimmedString(data.name) || "未命名歌单",
    intro: creator ? `创建者：${creator}` : description || undefined,
    coverUrl: coverUrl || undefined,
    itemCount: items.length,
    totalCount: trackCount ?? items.length,
    previewOnly: retrieval?.mode === "preview",
    notice: retrievalMessage || (isPartial ? "该歌单为部分导出，可能缺少部分曲目" : undefined),
    items,
  };
}

/** 来源平台展示名 */
export function getExternalSourceLabel(source: ExternalPlaylist["source"]): string {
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
