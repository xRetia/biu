/** 外部歌单链接解析与手动输入解析 */

const NETEASE_HOSTS = new Set(["music.163.com", "interface.music.163.com", "y.music.163.com"]);

/** 解析网易云 / QQ 音乐 / 酷狗的歌单链接 */
export function parseExternalPlaylistLink(input: string): ExternalPlaylistLinkTarget | null {
  const value = input.trim();
  if (!value) return null;

  let url: URL;
  try {
    url = new URL(value.startsWith("//") ? `https:${value}` : value);
  } catch {
    return null;
  }

  // 网易云与 QQ 音乐的链接常把路径放在 hash 里（如 #/playlist?id=…），需从 hash 的 query 中取参数
  const hashQuery = url.hash.includes("?") ? url.hash.slice(url.hash.indexOf("?") + 1) : "";
  const hashParams = new URLSearchParams(hashQuery);

  if (NETEASE_HOSTS.has(url.hostname)) {
    const id = hashParams.get("id") ?? url.searchParams.get("id");
    if (id && /^\d+$/.test(id)) {
      return { source: "netease", id };
    }
    return null;
  }

  if (url.hostname === "y.qq.com" || url.hostname.endsWith(".y.qq.com")) {
    const playlistMatch = url.pathname.match(/\/n\/ryqq\/playlist\/([^/?#]+)/i);
    if (playlistMatch?.[1]) {
      return { source: "qqmusic", id: playlistMatch[1] };
    }
    const idParam = hashParams.get("id") ?? url.searchParams.get("id");
    if (idParam && /^\w+$/.test(idParam)) {
      return { source: "qqmusic", id: idParam };
    }
    return null;
  }

  if (url.hostname === "kugou.com" || url.hostname.endsWith(".kugou.com")) {
    // 网页版歌单（精选集）：.../yy/special/single/{id}.html
    const specialMatch = url.pathname.match(/\/yy\/special\/single\/(\d+)(?:\.html)?/i);
    if (specialMatch?.[1]) {
      return { source: "kugou", id: specialMatch[1] };
    }
    // 移动版歌单页：m.kugou.com/plist/list/{id}
    const mobileMatch = url.pathname.match(/\/plist\/list\/(\d+)/i);
    if (mobileMatch?.[1]) {
      return { source: "kugou", id: mobileMatch[1] };
    }
    // 收藏列表分享页：m.kugou.com/songlist/gcid_{id}/（酷狗电脑版/移动端分享出的收藏歌单链接）
    const songListMatch = url.pathname.match(/\/songlist\/(gcid_[0-9a-z]+)/i);
    if (songListMatch?.[1]) {
      return { source: "kugou", id: songListMatch[1] };
    }
    // 酷狗分享长链接：web.kugou.com?action=single&share_type=special&id={id}（注意只认 share_type=special，避免把单曲链接当歌单）
    if (url.searchParams.get("share_type") === "special") {
      const idParam = url.searchParams.get("id") ?? "";
      if (/^\d+$/.test(idParam)) {
        return { source: "kugou", id: idParam };
      }
    }
    return null;
  }

  return null;
}

/** 来源平台展示名 */
export function getExternalSourceLabel(source: ExternalPlaylistLinkTarget["source"] | "manual"): string {
  switch (source) {
    case "netease":
      return "网易云音乐";
    case "qqmusic":
      return "QQ 音乐";
    case "kugou":
      return "酷狗";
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
