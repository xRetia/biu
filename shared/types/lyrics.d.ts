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
}

interface GetLyricsByKugouResponse {
  /** 歌词原文（LRC 文本） */
  lyric?: string;
}

interface LyricsPreference {
  fontSize: number;
  offsetMs: number;
  showTranslation: boolean;
}

interface LyricLine {
  time: number;
  text: string;
}

interface MusicLyrics {
  fontSize?: number;
  offset?: number;
  lyrics?: string;
  tLyrics?: string;
  /** 实际歌词来源；user 表示手动采用，不被自动结果覆盖 */
  externalSource?: "netease" | "qqmusic" | "kugou" | "manual" | "bilibili" | "user";
  /** 取得该自动结果时的外部歌曲绑定身份 */
  externalBindingKey?: string;
}
