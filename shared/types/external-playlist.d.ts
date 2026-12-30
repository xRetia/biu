/** 外部歌单来源平台 */
type ExternalPlaylistPlatform =
  | "netease"
  | "qqmusic"
  | "kugou"
  | "kuwo"
  | "qishui"
  | "migu"
  | "spotify"
  | "applemusic"
  | "ytmusic";

/** 外部歌单中的一首歌 */
interface ExternalPlaylistItem {
  /** 歌名 */
  title: string;
  /** 翻译名/别名（如 Apple Music 的原始名称） */
  translatedTitle?: string;
  /** 歌手（多个用 " / " 连接） */
  artist: string;
  /** 时长（秒） */
  duration?: number;
  /** 原平台歌曲 ID（PlaylistOut 返回的曲目 id，用于精确绑定原平台歌词） */
  sourceId?: string;
}

/** 外部歌单歌曲绑定到 B 站稿件后的原平台歌词信息（bvid → binding） */
interface ExternalPlaylistLyricBinding {
  /** 原平台 */
  source: ExternalPlaylistPlatform | "manual";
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
  source: ExternalPlaylistPlatform | "manual";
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
  /** 来源页面只提供部分曲目预览（如酷狗未登录仅前 10 首），并非曲目下架 */
  previewOnly?: boolean;
  /** 导入提示：说明被屏蔽曲目、重复去重等情况（数量对不上原因） */
  notice?: string;
  /** 曲目列表 */
  items: ExternalPlaylistItem[];
}

/** PlaylistOut 返回的曲目（/api/v1/resolve 的 result.tracks 项） */
interface PlaylistOutTrack {
  title?: string;
  artist?: string;
  album?: string;
  id?: string;
  durationMs?: number;
  isAvailable?: boolean;
  status?: string;
}

/** PlaylistOut 歌单完整性描述（full / partial / preview） */
interface PlaylistOutRetrieval {
  mode?: "full" | "partial" | "preview";
  reason?: string;
  message?: string;
  expectedCount?: number;
  retrievedCount?: number;
  skippedCount?: number;
}

/** PlaylistOut 单歌单结果 */
interface PlaylistOutPlaylistResult {
  platform?: string;
  id?: string;
  name?: string;
  creator?: string;
  coverUrl?: string;
  trackCount?: number;
  tracks?: PlaylistOutTrack[];
  retrieval?: PlaylistOutRetrieval;
}

/** PlaylistOut Public API /api/v1/resolve 响应（成功 / 错误统一信封） */
interface PlaylistOutResolveResponse {
  success?: boolean;
  data?: {
    kind?: "playlist" | "user_playlists";
    platform?: string;
    result?: PlaylistOutPlaylistResult;
  };
  error?: {
    code?: string;
    message?: string;
  };
}

/** 酷狗扫码登录凭证（请求 PlaylistOut 时通过 Authorization / X-Kugou-Userid 发送） */
interface PlaylistOutKugouAuth {
  token: string;
  userid: string;
}

/** 酷狗扫码登录会话 */
interface KugouLoginQrSession {
  qrcode: string;
  qrcodeImg?: string;
  loginUrl?: string;
  expiresAt?: number;
}

/** 酷狗扫码登录状态 */
interface KugouLoginQrStatus {
  status: "waiting" | "scanned" | "success" | "expired" | "failed";
  token?: string;
  userid?: string;
  message?: string;
}

/** PlaylistOut /api/kugou/login/qr 响应 */
interface KugouLoginQrResponse {
  success?: boolean;
  data?: KugouLoginQrSession;
  error?: {
    code?: string;
    message?: string;
  };
}

/** PlaylistOut /api/kugou/login/check 响应 */
interface KugouLoginCheckResponse {
  success?: boolean;
  data?: KugouLoginQrStatus;
  error?: {
    code?: string;
    message?: string;
  };
}
