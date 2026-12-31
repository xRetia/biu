/** 拉取外部歌单：统一通过 PlaylistOut Public API 解析（支持 9 个平台的链接、短链、分享文本与歌单 ID） */
import log from "@/common/utils/log";

/** PlaylistOut 官网地址 */
export const PLAYLIST_OUT_HOME_URL = "https://playlistout.lengxiqwq.com";

/** PlaylistOut Public API 支持解析的平台标识 */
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

function getPlaylistOutErrorMessage(
  error?: { code?: string; message?: string },
  scope: "playlist" | "kugouLogin" = "playlist",
): string {
  switch (error?.code) {
    case "UNSUPPORTED_URL":
    case "INVALID_INPUT":
      return scope === "kugouLogin"
        ? "酷狗登录请求无效，请刷新二维码后重试"
        : "无法识别该歌单链接，请检查链接或使用手动输入";
    case "UNSUPPORTED_PLATFORM":
      return "暂不支持该平台的歌单";
    case "PLAYLIST_NOT_FOUND":
      return "歌单不存在、未公开或为空";
    case "AMBIGUOUS_INPUT":
      return "该 ID 对应多个平台，请粘贴完整歌单链接";
    case "RATE_LIMITED":
      return "请求过于频繁，请稍后再试";
    case "FORBIDDEN":
      return "访问被拒绝或登录已失效，请重新登录酷狗或稍后重试";
    case "INCOMPLETE_PLAYLIST":
      return "歌单获取不完整，请稍后重试";
    case "UPSTREAM_ERROR":
    case "PARSE_ERROR":
      return "上游音乐平台返回异常，请稍后重试";
    case "UPSTREAM_TIMEOUT":
      return "上游音乐平台响应超时，请稍后重试";
    case "INTERNAL_ERROR":
      return "PlaylistOut 服务异常，请稍后重试";
    default:
      return "解析外部歌单失败，请稍后重试";
  }
}

/** 将 PlaylistOut /api/v1/resolve 的歌单结果映射为 ExternalPlaylist */
function mapPlaylistOutPlaylist(res: PlaylistOutResolveResponse): ExternalPlaylist {
  const data = res.data;
  if (data?.kind !== "playlist" || !data.result) {
    throw new Error("暂不支持导入用户全部歌单，请粘贴单个歌单链接");
  }

  const result = data.result;
  const platform = (data.platform ?? result.platform ?? "").trim() as ExternalPlaylistPlatform;
  if (!PLAYLIST_OUT_PLATFORMS.has(platform)) {
    throw new Error("PlaylistOut 返回了暂不支持的平台");
  }

  const items = (result.tracks ?? [])
    .map((track): ExternalPlaylistItem | null => {
      const title = track?.title?.trim() ?? "";
      if (!title) return null;
      return {
        title,
        artist: track.artist?.trim() ?? "",
        duration: track.durationMs && track.durationMs > 0 ? Math.round(track.durationMs / 1000) : undefined,
        sourceId: track.id !== undefined && track.id !== null ? String(track.id) : undefined,
      };
    })
    .filter((item): item is ExternalPlaylistItem => item !== null);

  if (!result.name && !items.length) {
    throw new Error("歌单为空或未能获取到曲目");
  }

  const retrieval = result.retrieval;
  const totalCount = typeof result.trackCount === "number" && result.trackCount > 0 ? result.trackCount : undefined;
  const notice = retrieval?.message?.trim() || undefined;

  return {
    source: platform,
    id: result.id !== undefined && result.id !== null ? String(result.id) : "",
    title: result.name?.trim() || "未命名歌单",
    intro: result.creator?.trim() ? `创建者：${result.creator.trim()}` : undefined,
    coverUrl: result.coverUrl?.trim() || undefined,
    itemCount: items.length,
    totalCount,
    previewOnly: retrieval?.mode === "preview",
    notice,
    items,
  };
}

/** 调用 PlaylistOut Public API 解析歌单链接、短链、分享文本或歌单 ID */
export async function fetchExternalPlaylistFromLink(
  input: string,
  auth?: PlaylistOutKugouAuth,
): Promise<ExternalPlaylist> {
  const query = input.trim();
  if (!query) throw new Error("请输入歌单链接");

  let res: PlaylistOutResolveResponse;
  try {
    res = auth
      ? await window.electron.fetchPlaylistOutPlaylist(query, auth)
      : await window.electron.fetchPlaylistOutPlaylist(query);
  } catch (error) {
    log.warn("[external-playlist] PlaylistOut 请求失败", error);
    throw new Error("PlaylistOut 解析服务请求失败，请检查网络后重试");
  }

  if (!res?.success) {
    log.warn(
      `[external-playlist] PlaylistOut 解析失败：${res?.error?.code ?? "UNKNOWN"} ${res?.error?.message ?? ""}`.trim(),
    );
    throw new Error(getPlaylistOutErrorMessage(res?.error));
  }
  return mapPlaylistOutPlaylist(res);
}

/** 获取酷狗扫码登录二维码 */
export async function fetchKugouLoginQr(): Promise<KugouLoginQrSession> {
  let res: KugouLoginQrResponse;
  try {
    res = await window.electron.fetchKugouLoginQr();
  } catch (error) {
    log.warn("[external-playlist] 获取酷狗登录二维码失败", error);
    throw new Error("获取酷狗登录二维码失败，请检查网络后重试");
  }

  if (!res?.success || !res.data?.qrcode) {
    log.warn(
      `[external-playlist] 酷狗登录二维码返回异常：${res?.error?.code ?? "UNKNOWN"} ${res?.error?.message ?? ""}`.trim(),
    );
    throw new Error(getPlaylistOutErrorMessage(res?.error, "kugouLogin"));
  }
  return res.data;
}

/** 查询酷狗扫码登录状态 */
export async function checkKugouLoginQr(qrcode: string): Promise<KugouLoginQrStatus> {
  let res: KugouLoginCheckResponse;
  try {
    res = await window.electron.checkKugouLoginQr(qrcode);
  } catch (error) {
    log.warn("[external-playlist] 查询酷狗扫码状态失败", error);
    throw new Error("查询酷狗登录状态失败，请稍后重试");
  }

  if (!res?.success || !res.data?.status) {
    log.warn(
      `[external-playlist] 酷狗扫码状态返回异常：${res?.error?.code ?? "UNKNOWN"} ${res?.error?.message ?? ""}`.trim(),
    );
    throw new Error(getPlaylistOutErrorMessage(res?.error, "kugouLogin"));
  }
  return res.data;
}
