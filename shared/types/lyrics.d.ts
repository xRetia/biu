interface SearchSongByNeteaseParams {
  s: string;
  type: number;
  limit: number;
  offset: number;
}

interface SearchSongByNeteaseResponse {
  result?: {
    songs?: NeteaseSong[];
    hasMore?: boolean;
    songCount?: number;
  };
  code?: number;
  trp?: {
    rules?: string[];
  };
}

interface NeteaseSong {
  id?: number;
  name?: string;
  alias?: string[];
  artists?: NeteaseArtist[];
  album?: NeteaseAlbum;
  duration?: number;
  fee?: number;
  rtype?: number;
  ftype?: number;
  copyrightId?: number;
  transNames?: string[];
  mvid?: number;
  mark?: number;
  status?: number;
}

interface NeteaseAlbum {
  id?: number;
  name?: string;
  publishTime?: number;
  size?: number;
  picId?: number;
  artist?: NeteaseArtist;
  copyrightId?: number;
  alia?: string[];
  mark?: number;
  status?: number;
  transNames?: string[];
}

interface NeteaseArtist {
  id?: number;
  name?: string;
  alias?: string[];
  img1v1Url?: string;
  picId?: number;
  musicSize?: number;
  albumSize?: number;
  img1v1?: number;
}

interface GetLyricsByNeteaseParams {
  id: number;
}

interface GetSongDetailByNeteaseParams {
  id: number;
}

interface NeteaseSongDetailAlbum {
  id?: number;
  name?: string;
  /** 专辑封面图 URL */
  picUrl?: string;
}

interface NeteaseSongDetail {
  id?: number;
  name?: string;
  album?: NeteaseSongDetailAlbum;
}

interface GetSongDetailByNeteaseResponse {
  songs?: NeteaseSongDetail[];
  code?: number;
}

interface GetLyricsByNeteaseResponse {
  sgc?: boolean;
  sfy?: boolean;
  qfy?: boolean;
  transUser?: NeteaseUser;
  lyricUser?: NeteaseUser;
  /** 歌词原文 */
  lrc?: NeteaseKlyric;
  klyric?: NeteaseKlyric;
  /** 翻译歌词 */
  tlyric?: NeteaseKlyric;
  /** 歌词发音，一些日语等歌曲会有 */
  romalrc?: NeteaseKlyric;
  /** 逐字歌词（YRC），带每个字的起止时间 */
  yrc?: NeteaseKlyric;
  code?: number;
}

interface NeteaseKlyric {
  version?: number;
  lyric?: string;
}

interface NeteaseUser {
  id?: number;
  status?: number;
  demand?: number;
  userid?: number;
  nickname?: string;
  uptime?: number;
}

interface SearchSongByQQMusicParams {
  keyword: string;
  limit?: number;
  page?: number;
}

interface QQMusicSong {
  album?: {
    id?: number;
    mid?: string;
    name?: string;
    title?: string;
  };
  id?: number;
  /** 时长（秒） */
  interval?: number;
  /** 歌曲 mid，用于获取歌词 */
  mid?: string;
  name?: string;
  singer?: Array<{ id?: number; mid?: string; name?: string; title?: string }>;
  title?: string;
}

interface SearchSongByQQMusicResponse {
  code?: number;
  data?: {
    song?: {
      list?: QQMusicSong[];
      totalnum?: number;
    };
  };
}

interface GetLyricsByQQMusicParams {
  mid: string;
}

interface GetLyricsByQQMusicResponse {
  code?: number;
  retcode?: number;
  /** 歌词原文（LRC 文本） */
  lyric?: string;
  /** 翻译歌词（LRC 文本） */
  trans?: string;
}

interface SearchSongByKugouParams {
  keyword: string;
  limit?: number;
  page?: number;
}

interface KugouSong {
  AlbumName?: string;
  /** 时长（秒） */
  Duration?: number;
  /** 歌曲 hash，用于获取歌词 */
  FileHash?: string;
  FileName?: string;
  SingerName?: string;
  SongName?: string;
}

interface SearchSongByKugouResponse {
  status?: number;
  data?: {
    lists?: KugouSong[];
    total?: number;
  };
}

interface GetLyricsByKugouParams {
  /** 歌曲时长（秒） */
  duration?: number;
  /** 歌曲 hash（酷狗搜索结果的 FileHash） */
  hash: string;
  /** 查询歌词用的关键词（歌名） */
  keyword: string;
  /** 是否额外尝试逐字 KRC（非官方接口，默认不请求） */
  allowKrc?: boolean;
  /** 歌名，用于在酷狗歌词候选里核对（按歌名搜索逐字歌词时传） */
  title?: string;
  /** 歌手，用于在酷狗歌词候选里核对 */
  artist?: string;
}

interface GetLyricsByKugouResponse {
  /** 逐字歌词（KRC 原文，已解密解压；仅在 allowKrc 时返回） */
  krc?: string;
  /** 歌词原文（LRC 文本） */
  lyric?: string;
}

interface LyricsPreference {
  fontSize: number;
  offsetMs: number;
  showTranslation: boolean;
}

interface LyricWord {
  /** 起始时间（毫秒，相对歌曲开头） */
  start: number;
  /** 结束时间（毫秒） */
  end: number;
  text: string;
}

interface LyricLine {
  time: number;
  text: string;
  /** 逐字时间；没有时为普通行级歌词 */
  words?: LyricWord[];
}

interface MusicLyrics {
  fontSize?: number;
  offset?: number;
  lyrics?: string;
  tLyrics?: string;
  /** 实际歌词来源；user 表示手动采用，不被自动结果覆盖 */
  externalSource?: ExternalPlaylistPlatform | "manual" | "bilibili" | "user";
  /** 用户逐句改过字，再次提取时不直接替换 */
  edited?: boolean;
  /** 取得该自动结果时的外部歌曲绑定身份 */
  externalBindingKey?: string;
  /** 是否已尝试为行级歌词后台升级逐字歌词（避免每次播放重复请求） */
  wordsChecked?: boolean;
  /** 上次升级尝试覆盖的来源集（设置变化后可重新尝试新增来源） */
  wordsCheckedWith?: string;
}
