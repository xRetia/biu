/** 外部歌单来源平台 */
interface ExternalPlaylistSource {
  /** 平台标识 */
  id: "netease" | "qqmusic" | "kugou" | "manual";
  /** 平台展示名 */
  label: string;
}

/** 外部歌单解析结果（仅解析链接，未拉取内容） */
interface ExternalPlaylistLinkTarget {
  source: "netease" | "qqmusic" | "kugou";
  /** 平台内歌单 id */
  id: string;
}

/** 外部歌单中的一首歌 */
interface ExternalPlaylistItem {
  /** 歌名 */
  title: string;
  /** 翻译名/别名（网易云 tns、QQ 音乐 subtitle），用于跨语言搜索与匹配 */
  translatedTitle?: string;
  /** 歌手（多个用 " / " 连接） */
  artist: string;
  /** 时长（秒） */
  duration?: number;
  /** 原平台歌曲 ID：网易云歌曲 id、QQ 音乐 songmid、酷狗 hash（用于精确绑定原平台歌词） */
  sourceId?: string;
}

/** 外部歌单歌曲绑定到 B 站稿件后的原平台歌词信息（bvid → binding） */
interface ExternalPlaylistLyricBinding {
  /** 原平台 */
  source: "netease" | "qqmusic" | "kugou" | "manual";
  /** 原平台歌曲 ID（manual / 部分接口可能没有） */
  sourceId?: string;
  title: string;
  translatedTitle?: string;
  artist: string;
  duration?: number;
  /** 最近更新时间（毫秒）：持久化时用于裁剪过旧的绑定，避免 bindings 无限增长 */
  updatedAt?: number;
}

/** 外部歌单信息 */
interface ExternalPlaylist {
  source: "netease" | "qqmusic" | "kugou" | "manual";
  /** 平台内歌单 id */
  id: string;
  /** 歌单名称 */
  title: string;
  /** 歌单简介 */
  intro?: string;
  /** 歌单封面 */
  coverUrl?: string;
  /** 曲目数量（实际拉到的首数） */
  itemCount: number;
  /** 平台返回的歌单原始曲目总数（部分曲目下架/接口限制时可能与实际拉到的不同） */
  totalCount?: number;
  /** 来源页面只提供部分曲目预览（如酷狗收藏列表分享页只给前 10 首），并非曲目下架 */
  previewOnly?: boolean;
  /** 导入提示：说明被屏蔽曲目、重复去重等情况（数量对不上原因） */
  notice?: string;
  /** 曲目列表 */
  items: ExternalPlaylistItem[];
}

/** 拉取外部歌单请求参数 */
interface FetchExternalPlaylistParams {
  source: "netease" | "qqmusic" | "kugou";
  id: string;
}

/** 拉取外部歌单响应 */
interface FetchExternalPlaylistResponse {
  code: number;
  message?: string;
  data: ExternalPlaylist | null;
}

/** 网易云曲目（歌单详情 tracks 用 ar/dt，批量歌曲详情 songs 用 artists/duration，两套字段都声明） */
interface NeteasePlaylistTrack {
  id?: number;
  name?: string;
  /** 翻译名数组（playlist/detail 的 tracks 字段名，如日文歌的中文译名） */
  tns?: string[];
  /** 批量 song/detail 返回的翻译名数组 */
  transNames?: string[];
  /** 别名数组（playlist/detail 的 tracks 字段名） */
  alia?: string[];
  /** 别名数组（批量 song/detail 返回的字段名） */
  alias?: string[];
  dt?: number;
  duration?: number;
  ar?: Array<{ name?: string }>;
  artists?: Array<{ name?: string }>;
}

/** 网易云歌单详情接口响应 */
interface NeteasePlaylistDetailResponse {
  code?: number;
  playlist?: {
    id?: number;
    name?: string;
    description?: string;
    coverImgUrl?: string;
    trackCount?: number;
    trackIds?: Array<{ id?: number }>;
    tracks?: NeteasePlaylistTrack[];
  };
}

/** 网易云批量歌曲详情接口响应（api/song/detail?ids=[...]） */
interface NeteaseSongsDetailResponse {
  code?: number;
  message?: string;
  msg?: string;
  songs?: NeteasePlaylistTrack[];
}

/** QQ 音乐歌单详情接口响应 */
interface QQMusicPlaylistResponse {
  code?: number;
  subcode?: number;
  msg?: string;
  cdlist?: Array<{
    disstid?: string;
    dissname?: string;
    songnum?: number;
    songlist?: Array<{
      songname?: string;
      /** 副标题/翻译名 */
      subtitle?: string;
      interval?: number;
      /** QQ 音乐歌曲 mid（歌词接口使用） */
      songmid?: string;
      /** 部分接口返回歌曲数字 id */
      songid?: number;
      /** 部分接口使用 mid 字段 */
      mid?: string;
      singer?: Array<{ name?: string }>;
    }>;
  }>;
}

/** QQ 音乐歌单详情接口响应（musicu.fcg music.srfDissInfo.aiDissInfo，用于旧接口 privacy error 时兜底） */
interface QQMusicDissInfoResponse {
  req_0?: {
    code?: number;
    data?: {
      total_song_num?: number;
      hasmore?: number;
      dirinfo?: {
        title?: string;
        desc?: string;
        picurl?: string;
      };
      songlist?: Array<{
        name?: string;
        title?: string;
        /** 副标题/翻译名 */
        subtitle?: string;
        interval?: number;
        /** QQ 音乐歌曲 mid（歌词接口使用） */
        mid?: string;
        /** 部分接口返回 songmid */
        songmid?: string;
        /** 部分接口返回歌曲数字 id */
        songid?: number | string;
        singer?: Array<{ name?: string }>;
      }>;
    };
  };
}

/** 酷狗歌单列表接口响应 */
interface KugouPlaylistResponse {
  info?: {
    specialid?: number;
    specialname?: string;
    intro?: string;
    imgurl?: string;
  };
  list?: {
    list?: {
      total?: number;
      info?: Array<{
        filename?: string;
        duration?: number;
        /** 酷狗歌曲 hash（歌词接口使用） */
        hash?: string;
      }>;
    };
    pagesize?: number;
    page?: number;
  };
}

/** 酷狗云歌单（收藏列表）分页接口响应（gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt） */
interface KugouCollectionPageResponse {
  status?: number;
  error_code?: number;
  errmsg?: string;
  data?: {
    count?: number;
    begin_idx?: number;
    pagesize?: number;
    list_info?: {
      name?: string;
      listid?: number;
      list_create_userid?: number;
      global_collection_id?: string;
    };
    songs?: Array<{
      name?: string;
      timelen?: number;
      hash?: string;
    }>;
  };
}
