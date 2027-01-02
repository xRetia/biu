import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import axios from "axios";

import { decodeKrcText } from "@/common/utils/lyric-words";
import { escapeHtml, sanitizeRubyHtml } from "@/common/utils/str";
import { tauriAdapter } from "@/tauri/axios-adapter";
import { translateTextsToZh } from "@/tauri/translate";
import { videoLyrics } from "@/tauri/video-lyrics";

function detectPlatform(): AppPlatForm {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  if (ua.includes("Mac")) return "macos";
  if (ua.includes("Win")) return "windows";
  return "linux";
}

function subscribeEvent<T>(event: string, callback: (payload: T) => void): () => void {
  let unlisten: UnlistenFn | undefined;
  let disposed = false;

  void listen<T>(event, payload => {
    if (!disposed) callback(payload.payload);
  })
    .then(off => {
      if (disposed) off();
      else unlisten = off;
    })
    .catch(() => {});

  return () => {
    disposed = true;
    try {
      unlisten?.();
    } catch {
      // 忽略取消订阅失败
    }
  };
}

interface RawHttpResponse {
  status: number;
  headers: Array<[string, string]>;
  body: string;
}

function buildQuery(params: Record<string, unknown>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    search.append(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

interface HttpJsonOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

async function httpRequestRaw(url: string, options?: HttpJsonOptions): Promise<RawHttpResponse> {
  const headers: Array<[string, string]> = Object.entries(options?.headers ?? {});
  let body: string | null = null;
  if (options?.body !== undefined) {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    if (!headers.some(([key]) => key.toLowerCase() === "content-type")) {
      headers.push(["Content-Type", "application/json"]);
    }
  }
  return invoke<RawHttpResponse>("http_request", {
    request: { method: options?.method ?? "GET", url, headers, body },
  });
}

async function httpText(url: string, options?: HttpJsonOptions): Promise<string> {
  const response = await httpRequestRaw(url, options);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.body;
}

async function httpJson<T>(url: string, options?: HttpJsonOptions): Promise<T> {
  return JSON.parse(await httpText(url, options)) as T;
}

const PLAYLIST_OUT_API_ORIGIN = "https://playlistout-api.lengxiqwq.com";
const PLAYLIST_OUT_API_BASE = `${PLAYLIST_OUT_API_ORIGIN}/api/v1`;
const PLAYLIST_OUT_CLIENT_ID = "biumusic";
let playlistOutVersionPromise: Promise<string> | null = null;

function getPlaylistOutVersion(): Promise<string> {
  if (!playlistOutVersionPromise) {
    playlistOutVersionPromise = invoke<string>("app_version")
      .then(version => {
        const cleaned = String(version ?? "")
          .trim()
          .replace(/^v/i, "");
        return /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/.test(cleaned) ? cleaned : "0.0.0";
      })
      .catch(() => "0.0.0");
  }
  return playlistOutVersionPromise;
}

/** PlaylistOut 第三方客户端归因头（见 PlaylistOut API 文档 §3.1） */
async function buildPlaylistOutHeaders(auth?: PlaylistOutKugouAuth): Promise<Record<string, string>> {
  const platform = detectPlatform();
  const host = platform === "windows" || platform === "macos" ? platform : "linux";
  const version = await getPlaylistOutVersion();
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain, */*",
    "User-Agent": `PlaylistOut-BiuMusic/${version} (desktop; ${host})`,
    "X-PlaylistOut-Client-Type": "app",
    "X-PlaylistOut-Client-Id": PLAYLIST_OUT_CLIENT_ID,
    "X-PlaylistOut-Client-Version": version,
    "X-PlaylistOut-Device-Class": "desktop",
    "X-PlaylistOut-Host": host,
  };
  if (auth?.token && auth.userid) {
    headers.Authorization = `Bearer ${auth.token}`;
    headers["X-Kugou-Userid"] = auth.userid;
  }
  return headers;
}

async function requestPlaylistOutJson<T>(url: string, auth?: PlaylistOutKugouAuth): Promise<T> {
  const response = await httpRequestRaw(url, {
    headers: await buildPlaylistOutHeaders(auth),
  });
  try {
    return JSON.parse(response.body) as T;
  } catch {
    throw new Error(`HTTP ${response.status}`);
  }
}

const NETEASE_HEADERS = {
  Referer: "https://music.163.com/",
  Origin: "https://music.163.com",
};

/** AMLL TTML 逐字歌词库（公开数据）的在线镜像，按网易云歌曲 ID 取 `{id}.ttml` */
const AMLL_TTML_SOURCES: Array<(id: number) => string> = [
  id => `https://amll-ttml-db.stevexmh.net/ncm/${id}`,
  id => `https://api.amllhub.bikonoo.com/api/v1/lyrics/ncm-lyrics/${id}.ttml`,
  id => `https://amll.mirror.dimeta.top/api/db/ncm-lyrics/${id}.ttml`,
  id => `https://cdn.jsdelivr.net/gh/amll-dev/amll-ttml-db@main/ncm-lyrics/${id}.ttml`,
  id => `https://raw.githubusercontent.com/amll-dev/amll-ttml-db/main/ncm-lyrics/${id}.ttml`,
];

async function fetchAmllTtml(id: number): Promise<string | null> {
  if (!Number.isFinite(id) || id <= 0) return null;
  for (let index = 0; index < AMLL_TTML_SOURCES.length; index += 1) {
    try {
      const response = await httpRequestRaw(AMLL_TTML_SOURCES[index](id), {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      });
      if (response.status === 200) {
        return response.body.trimStart().startsWith("<tt") || response.body.trimStart().startsWith("<?xml")
          ? response.body
          : null;
      }
      // 第一个是作者镜像：返回 404 说明库里没有这首歌，不再逐个镜像试错
      if (index === 0 && response.status === 404) return null;
    } catch {
      // 单个镜像不可达时换下一个
    }
  }
  return null;
}

const QQ_MUSIC_HEADERS = {
  Referer: "https://y.qq.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
};

interface QQMusicSmartboxResponse {
  data?: {
    song?: {
      count?: number;
      itemlist?: Array<{ id?: string; mid?: string; name?: string; singer?: string }>;
    };
  };
}

/** QQ 音乐完整搜索的等待上限：接口被风控时实测要 5 秒才返回 500，不能让它拖住每个搜索阶段 */
const QQ_RICH_SEARCH_TIMEOUT_MS = 1200;

/** QQ 音乐搜索：client_search_cp 偶发 500 时用 smartbox 联想搜索兜底（至少能拿到可拉歌词的 mid） */
async function searchQQMusicBySmartbox(keyword: string): Promise<SearchSongByQQMusicResponse> {
  try {
    const res = await httpJson<QQMusicSmartboxResponse>(
      `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg${buildQuery({
        key: keyword,
        format: "json",
        inCharset: "utf-8",
        outCharset: "utf-8",
      })}`,
      { headers: QQ_MUSIC_HEADERS },
    );
    const items = res?.data?.song?.itemlist ?? [];
    return {
      data: {
        song: {
          list: items.map(item => ({
            id: item.id ? Number(item.id) : undefined,
            mid: item.mid,
            name: item.name,
            singer: item.singer ? [{ name: item.singer }] : [],
            title: item.name,
          })),
          totalnum: res?.data?.song?.count,
        },
      },
    };
  } catch {
    return { data: { song: { list: [] } } };
  }
}

const KUGOU_HEADERS = {
  Referer: "https://www.kugou.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
};

function decodeBase64Utf8(value: string) {
  try {
    const binary = atob(value.replace(/\s+/g, ""));
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));

    return new TextDecoder("utf-8").decode(bytes);
  } catch {
    return "";
  }
}

interface KugouLyricSearchResponse {
  candidates?: Array<{
    accesskey?: string;
    id?: string;
    song?: string;
    singer?: string;
    duration?: number;
  }>;
}

/** 酷狗歌词候选的歌名比较：小写、去括号后缀（Live/伴奏等靠时长区分）与标点 */
function foldKugouName(value: string) {
  let text = value.trim().toLowerCase();
  const bracket = text.search(/[(（[【]/);
  if (bracket > 0) text = text.slice(0, bracket);
  return text.replace(/[^\p{L}\p{N}]/gu, "");
}

/** 从酷狗歌词候选里挑出与参数相符的一首；没有核对信息（LRC 老调用）时沿用第一条 */
function pickKugouLyricCandidate(candidates: KugouLyricSearchResponse["candidates"], params: GetLyricsByKugouParams) {
  const list = (candidates ?? []).filter(item => item?.id && item?.accesskey);
  if (!list.length) return undefined;
  const title = params.title?.trim();
  if (!title) return list[0];

  const name = foldKugouName(title);
  const artists = (params.artist ?? "")
    .split(/[、/／&＆,，;；]/)
    .map(foldKugouName)
    .filter(Boolean);

  return list.find(item => {
    if (item.song && foldKugouName(item.song) !== name) return false;
    if (params.duration && item.duration) {
      const gap = item.duration - params.duration * 1000;
      if (gap < -3000 || gap > 3000) return false;
    }
    if (artists.length && item.singer) {
      const singer = foldKugouName(item.singer);
      if (!artists.some(artist => singer.includes(artist))) return false;
    }
    return true;
  });
}

interface KugouLyricDownloadResponse {
  content?: string;
  status?: number;
}

let systemVersion = "";
let autoUpdateSupported = false;
let resolveBridgeReady: () => void = () => {};
export const bridgeReady: Promise<void> = new Promise<void>(resolve => {
  resolveBridgeReady = resolve;
});
if (isTauri()) {
  void Promise.all([
    invoke<string>("system_version")
      .then(value => {
        if (typeof value === "string" && value) systemVersion = value;
      })
      .catch(() => {}),
    invoke<boolean>("update_is_supported")
      .then(value => {
        autoUpdateSupported = Boolean(value);
      })
      .catch(() => {}),
  ]).finally(() => resolveBridgeReady());
} else {
  resolveBridgeReady();
}

// 窗口最大化/全屏状态：订阅窗口 resize 事件（最大化与全屏切换都会触发尺寸变化），
// 变化时才查询并通知订阅者，替代此前每个订阅者各自 400ms 的轮询。
type WindowStateSubscriber = (value: boolean) => void;
const maximizeSubscribers = new Set<WindowStateSubscriber>();
const fullscreenSubscribers = new Set<WindowStateSubscriber>();
let maximizeState: boolean | undefined;
let fullscreenState: boolean | undefined;
let windowStateListenerAttached = false;
let windowStateNotifyTimer: number | null = null;
let windowStateFallbackTimer: number | null = null;

const notifyWindowStateChanged = () => {
  if (windowStateNotifyTimer !== null) return;
  windowStateNotifyTimer = window.setTimeout(() => {
    windowStateNotifyTimer = null;
    void (async () => {
      try {
        const [maximized, fullscreen] = await Promise.all([
          invoke<boolean>("window_is_maximized"),
          invoke<boolean>("window_is_fullscreen"),
        ]);
        if (maximized !== maximizeState) {
          maximizeState = maximized;
          maximizeSubscribers.forEach(cb => cb(maximized));
        }
        if (fullscreen !== fullscreenState) {
          fullscreenState = fullscreen;
          fullscreenSubscribers.forEach(cb => cb(fullscreen));
        }
      } catch {
        // 忽略查询失败
      }
    })();
  }, 150);
};

const ensureWindowStateTracking = () => {
  if (windowStateListenerAttached) return;
  windowStateListenerAttached = true;
  getCurrentWindow()
    .onResized(() => notifyWindowStateChanged())
    .catch(() => {
      // 事件订阅失败（非 Tauri 环境等）退回低频轮询兜底
      if (windowStateFallbackTimer === null) {
        windowStateFallbackTimer = window.setInterval(() => notifyWindowStateChanged(), 2000);
      }
    });
};

const tauriElectron = {
  videoLyrics: detectPlatform() === "windows" ? videoLyrics : undefined,
  getStore: (name: string) => invoke("store_get", { name }),
  setStore: (name: string, value: unknown) => invoke("store_set", { name, value }),
  clearStore: (name: string) => invoke("store_clear", { name }),
  getLyricsCacheEntry: (key: string) => invoke<MusicLyrics | undefined>("lyrics_cache_get", { key }),
  setLyricsCacheEntry: (key: string, value: MusicLyrics) => invoke("lyrics_cache_set", { key, value }),

  getPlatform: () => detectPlatform(),
  getSystemVersion: () => systemVersion,
  getAppVersion: () => invoke<string>("app_version"),
  isDev: () => invoke<boolean>("is_dev"),
  getFonts: () => invoke<IFontInfo[]>("get_fonts"),
  getStorageInfo: () => invoke<AppStorageInfo>("storage_info"),
  clearStorage: (items: string[]) => invoke<AppStorageClearResult>("storage_clear", { items }),

  getCookie: (key: string) => invoke<string | null>("cookie_get", { name: key }).then(value => value ?? undefined),
  setCookie: (name: string, value: string, expirationDate?: number) =>
    invoke("cookie_set", { name, value, expirationDate: expirationDate ?? null }),
  openExternal: (url: string) =>
    invoke("open_external", { url })
      .then(() => true)
      .catch(() => false),
  onDeepLink: (cb: (url: string) => void) => subscribeEvent<string>("deep-link", cb),
  takePendingDeepLinks: () => invoke<string[]>("take_pending_deep_links"),

  selectDirectory: (title?: string) => invoke<string | null>("select_directory", { title: title ?? null }),
  selectFile: () => invoke<string | null>("select_file"),
  openDirectory: (path?: string) => invoke<boolean>("open_directory", { path: path ?? null }),
  openLogDir: () => invoke<boolean>("open_log_dir"),
  showFileInFolder: (filePath: string) => invoke<boolean>("show_file_in_folder", { filePath }),
  saveTextFile: (fileName: string, content: string) => invoke<string | null>("save_text_file", { fileName, content }),
  downloadRemoteFile: (url: string, fileName: string) =>
    invoke<string | null>("download_remote_file", { url, fileName }),

  navigate: (cb: (path: string) => void) => subscribeEvent<string>("navigate", cb),
  onPlayerCommand: (cb: (cmd: "prev" | "next" | "toggle") => void) =>
    subscribeEvent<"prev" | "next" | "toggle">("player-command", cb),
  onShortcutCommand: (cb: (cmd: ShortcutCommand) => void) => subscribeEvent<ShortcutCommand>("shortcut-command", cb),
  updatePlaybackState: (isPlaying: boolean) => {
    void invoke("update_playback_state", { isPlaying });
  },

  minimizeWindow: () => {
    void invoke("window_minimize");
  },
  toggleMaximizeWindow: () => {
    void invoke("window_toggle_maximize");
  },
  closeWindow: () => {
    void invoke("window_close");
  },
  quitApp: () => {
    void invoke("app_quit");
  },
  isMaximized: () => invoke<boolean>("window_is_maximized"),
  onWindowMaximizeChange: (cb: (isMaximized: boolean) => void) => {
    maximizeSubscribers.add(cb);
    ensureWindowStateTracking();
    notifyWindowStateChanged();
    return () => {
      maximizeSubscribers.delete(cb);
    };
  },
  isFullScreen: () => invoke<boolean>("window_is_fullscreen"),
  onWindowFullScreenChange: (cb: (isFullScreen: boolean) => void) => {
    fullscreenSubscribers.add(cb);
    ensureWindowStateTracking();
    notifyWindowStateChanged();
    return () => {
      fullscreenSubscribers.delete(cb);
    };
  },
  toggleDevTools: () => {
    void invoke("window_toggle_devtools");
  },

  registerShortcut: ({ id, accelerator }: { id: ShortcutCommand; accelerator: string }) =>
    invoke<boolean>("shortcut_register", { id, accelerator }),
  unregisterShortcut: (id: ShortcutCommand) => invoke("shortcut_unregister", { id }),
  registerAllShortcuts: () => invoke("shortcut_register_all"),
  unregisterAllShortcuts: () => invoke("shortcut_unregister_all"),

  isSupportAutoUpdate: () => autoUpdateSupported,
  checkAppUpdate: () =>
    invoke<{
      isUpdateAvailable?: boolean;
      latestVersion?: string;
      releaseNotes?: string;
      error?: string;
    }>("app_check_update").then(res => ({
      isUpdateAvailable: Boolean(res?.isUpdateAvailable),
      latestVersion: res?.latestVersion,
      releaseNotes: res?.releaseNotes,
      error: res?.error,
    })),
  onUpdateAvailable: (cb: (updateInfo: AppUpdateReleaseInfo) => void) =>
    subscribeEvent<AppUpdateReleaseInfo>("app-update-available", cb),
  downloadAppUpdate: () => invoke("app_download_update").then(() => undefined),
  onDownloadAppProgress: (cb: (payload: DownloadAppMessage) => void) =>
    subscribeEvent<DownloadAppMessage>("app-update-message", cb),
  quitAndInstall: () => invoke("app_quit_and_install").then(() => undefined),

  setProxySettings: (proxySettings: ProxySettings) =>
    invoke("set_proxy_settings", { settings: proxySettings }).then(() => undefined),
  setAutoStart: (enabled: boolean) => invoke("set_auto_start", { enabled }).then(() => undefined),
  toggleMiniPlayer: () => invoke("toggle_mini_player").then(() => undefined),
  setDesktopLyricsVisible: (visible: boolean) =>
    invoke("desktop_lyrics_set_visible", { visible }).then(() => undefined),
  setDesktopLyricsLocked: (locked: boolean) => invoke("desktop_lyrics_set_locked", { locked }).then(() => undefined),
  setDesktopLyricsWidth: (percent: number) => invoke("desktop_lyrics_set_width", { percent }).then(() => undefined),
  setDesktopLyricsHitRect: (rect: DesktopLyricsHitRect | null) =>
    invoke("desktop_lyrics_set_hit_rect", { rect }).then(() => undefined),
  onDesktopLyricsHit: (cb: (hit: boolean) => void) => subscribeEvent<boolean>("desktop-lyrics-hit", cb),

  addMediaDownloadTask: (task: MediaDownloadInfo) => invoke("download_add", { task }),
  addMediaDownloadTaskList: (tasks: MediaDownloadInfo[]) => invoke("download_add_list", { tasks }),
  cancelMediaDownloadTask: (id: string) => invoke("download_cancel", { id }),
  pauseMediaDownloadTask: (id: string) => invoke("download_pause", { id }),
  resumeMediaDownloadTask: (id: string) => invoke("download_resume", { id }),
  retryMediaDownloadTask: (id: string) => invoke("download_retry", { id }),
  clearMediaDownloadTaskList: (request: ClearDownloads) => invoke<number>("download_clear", { request }),
  syncMediaDownloadTaskList: (cb: (payload: MediaDownloadBroadcastPayload) => void) =>
    subscribeEvent<MediaDownloadBroadcastPayload>("download-sync", cb),
  getMediaDownloadTaskList: () => invoke<MediaDownloadTask[]>("download_list"),

  scanLocalMusic: (dirs: string[]) => invoke<LocalMusicItem[]>("scan_local_music", { dirs }),
  deleteLocalMusicFile: (filePath: string) => invoke<boolean>("delete_local_music_file", { filePath }),
  readLocalLyric: (audioPath: string, title?: string) =>
    invoke<string | null>("read_local_lyric", { audioPath, title }),

  searchNeteaseSongs: (params: SearchSongByNeteaseParams) =>
    httpJson<SearchSongByNeteaseResponse>(
      `https://interface.music.163.com/api/search/get${buildQuery({ ...params })}`,
      { headers: NETEASE_HEADERS },
    ),
  getNeteaseLyrics: (params: GetLyricsByNeteaseParams) =>
    httpJson<GetLyricsByNeteaseResponse>(
      `https://interface.music.163.com/api/song/lyric${buildQuery({
        ...params,
        tv: -1,
        lv: -1,
        rv: -1,
        kv: -1,
        yv: -1,
        _nmclfl: 1,
      })}`,
      { headers: NETEASE_HEADERS },
    ),
  getAmllTtml: (params: { id: number }) => fetchAmllTtml(params.id),
  getNeteaseSongDetail: (params: GetSongDetailByNeteaseParams) =>
    httpJson<GetSongDetailByNeteaseResponse>(
      `https://music.163.com/api/song/detail${buildQuery({ ...params, ids: `[${params.id}]` })}`,
      { headers: NETEASE_HEADERS },
    ),
  searchQQMusicSongs: async (params: SearchSongByQQMusicParams): Promise<SearchSongByQQMusicResponse> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race<SearchSongByQQMusicResponse | null>([
        httpJson<SearchSongByQQMusicResponse>(
          `https://c.y.qq.com/soso/fcgi-bin/client_search_cp${buildQuery({
            w: params.keyword,
            format: "json",
            p: params.page ?? 1,
            n: params.limit ?? 20,
            cr: 1,
            new_json: 1,
          })}`,
          { headers: QQ_MUSIC_HEADERS },
        ).catch(() => null),
        new Promise<null>(resolve => {
          timer = setTimeout(() => resolve(null), QQ_RICH_SEARCH_TIMEOUT_MS);
        }),
      ]);
      if (res?.data?.song?.list?.length) return res;
    } finally {
      if (timer) clearTimeout(timer);
    }
    // 常规搜索没结果时才用 smartbox 兜底，不预先并行发这条废请求
    return searchQQMusicBySmartbox(params.keyword);
  },
  getQQMusicLyrics: (params: GetLyricsByQQMusicParams) =>
    httpJson<GetLyricsByQQMusicResponse>(
      `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg${buildQuery({
        songmid: params.mid,
        format: "json",
        nobase64: 1,
        g_tk: 5381,
      })}`,
      { headers: QQ_MUSIC_HEADERS },
    ),
  searchKugouSongs: (params: SearchSongByKugouParams) =>
    httpJson<SearchSongByKugouResponse>(
      `https://songsearch.kugou.com/song_search_v2${buildQuery({
        keyword: params.keyword,
        page: params.page ?? 1,
        pagesize: params.limit ?? 20,
        userid: -1,
        clientver: "",
        platform: "WebFilter",
        filter: 2,
        iscorrection: 1,
      })}`,
      { headers: KUGOU_HEADERS },
    ),
  getKugouLyrics: async (params: GetLyricsByKugouParams): Promise<GetLyricsByKugouResponse> => {
    const search = await httpJson<KugouLyricSearchResponse>(
      `https://krcs.kugou.com/search${buildQuery({
        ver: 1,
        man: "yes",
        client: "mobi",
        keyword: params.keyword,
        duration: params.duration ? Math.round(params.duration * 1000) : undefined,
        hash: params.hash,
      })}`,
      { headers: KUGOU_HEADERS },
    );
    const candidate = pickKugouLyricCandidate(search.candidates, params);
    if (!candidate?.id || !candidate.accesskey) return {};

    const download = async (fmt: "krc" | "lrc") =>
      httpJson<KugouLyricDownloadResponse>(
        `https://lyrics.kugou.com/download${buildQuery({
          ver: 1,
          client: "pc",
          id: candidate.id,
          accesskey: candidate.accesskey,
          fmt,
          charset: "utf8",
        })}`,
        { headers: KUGOU_HEADERS },
      );

    if (params.allowKrc) {
      try {
        const krc = await decodeKrcText((await download("krc")).content ?? "");
        if (krc) return { krc };
      } catch {
        // KRC 不可用时回退到普通 LRC
      }
    }

    const lyric = decodeBase64Utf8((await download("lrc")).content ?? "").replace(/^\uFEFF/, "");

    return lyric ? { lyric } : {};
  },
  /** 调用 PlaylistOut Public API 解析歌单链接、短链或分享文本（可带酷狗登录凭证解锁完整歌单） */
  fetchPlaylistOutPlaylist: (input: string, auth?: PlaylistOutKugouAuth) =>
    requestPlaylistOutJson<PlaylistOutResolveResponse>(
      `${PLAYLIST_OUT_API_BASE}/resolve${buildQuery({ q: input, type: "playlist" })}`,
      auth,
    ),
  /** 获取酷狗扫码登录二维码（酷狗登录接口位于 /api/kugou/ 下，不在 /api/v1 下） */
  fetchKugouLoginQr: () =>
    requestPlaylistOutJson<KugouLoginQrResponse>(`${PLAYLIST_OUT_API_ORIGIN}/api/kugou/login/qr`),
  /** 查询酷狗扫码登录状态 */
  checkKugouLoginQr: (qrcode: string) =>
    requestPlaylistOutJson<KugouLoginCheckResponse>(
      `${PLAYLIST_OUT_API_ORIGIN}/api/kugou/login/check${buildQuery({ qrcode })}`,
    ),
  translateLyrics: (texts: string[]) => translateTextsToZh(texts),
  addFurigana: (text: string) =>
    invoke<string>("add_furigana", { text })
      .then(sanitizeRubyHtml)
      .catch(() => escapeHtml(text)),
  prepareFurigana: () => invoke("prepare_furigana").then(() => undefined),
  getFuriganaStatus: () => invoke<FuriganaDictStatusInfo>("furigana_status"),
  releaseFurigana: () => invoke("release_furigana").then(() => undefined),
  onFuriganaStatus: (cb: (status: FuriganaDictStatusInfo) => void) =>
    subscribeEvent<FuriganaDictStatusInfo>("furigana-dict-status", cb),
} as unknown as ElectronAPI;

if (isTauri() && typeof window !== "undefined") {
  window.electron = tauriElectron;
  axios.defaults.adapter = tauriAdapter;
}
