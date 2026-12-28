import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import axios from "axios";

import { createKugouMid, createKugouSignature } from "@/common/utils/kugou-sign";
import { tauriAdapter } from "@/tauri/axios-adapter";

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

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, character => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return character;
    }
  });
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

async function httpText(url: string, options?: HttpJsonOptions): Promise<string> {
  const headers: Array<[string, string]> = Object.entries(options?.headers ?? {});
  let body: string | null = null;
  if (options?.body !== undefined) {
    body = typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    if (!headers.some(([key]) => key.toLowerCase() === "content-type")) {
      headers.push(["Content-Type", "application/json"]);
    }
  }
  const response = await invoke<RawHttpResponse>("http_request", {
    request: { method: options?.method ?? "GET", url, headers, body },
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`HTTP ${response.status}`);
  }
  return response.body;
}

async function httpJson<T>(url: string, options?: HttpJsonOptions): Promise<T> {
  return JSON.parse(await httpText(url, options)) as T;
}

const NETEASE_HEADERS = {
  Referer: "https://music.163.com/",
  Origin: "https://music.163.com",
};

const QQ_MUSIC_HEADERS = {
  Referer: "https://y.qq.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
};

const KUGOU_HEADERS = {
  Referer: "https://www.kugou.com/",
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
};

/** 酷狗 Android 客户端 UA 与设备 mid（云歌单接口签名用） */
const KUGOU_ANDROID_UA = "Android15-1070-11083-46-0-DiscoveryDRADProtocol-wifi";
const KUGOU_DEVICE_MID = createKugouMid(
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Date.now()),
);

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
  candidates?: Array<{ accesskey?: string; id?: string }>;
}

interface KugouLyricDownloadResponse {
  content?: string;
  status?: number;
}

interface TranslateTextResponseItem {
  translations?: Array<{ text?: string }>;
}

const TRANSLATE_MAX_ITEMS = 20;
const TRANSLATE_MAX_CHARS = 3000;

function splitChunks(texts: string[]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;

  for (const text of texts) {
    if (current.length >= TRANSLATE_MAX_ITEMS || (current.length && chars + text.length > TRANSLATE_MAX_CHARS)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(text);
    chars += text.length;
  }
  if (current.length) chunks.push(current);

  return chunks;
}

async function translateTextsToZh(texts: string[]): Promise<string[]> {
  const results: string[] = [];

  for (const chunk of splitChunks(texts)) {
    const responses = await httpJson<TranslateTextResponseItem[]>(
      "https://edge.microsoft.com/translate/translatetext?from=&to=zh-Hans&isEnterpriseClient=false",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: chunk },
    );

    if (!Array.isArray(responses) || responses.length !== chunk.length) {
      throw new Error(`翻译结果数量不匹配：期望 ${chunk.length}，实际 ${responses?.length ?? 0}`);
    }

    for (const response of responses) {
      results.push(response.translations?.[0]?.text ?? "");
    }
  }

  return results;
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

const tauriElectron = {
  getStore: (name: string) => invoke("store_get", { name }),
  setStore: (name: string, value: unknown) => invoke("store_set", { name, value }),
  clearStore: (name: string) => invoke("store_clear", { name }),

  getPlatform: () => detectPlatform(),
  getSystemVersion: () => systemVersion,
  getAppVersion: () => invoke<string>("app_version"),
  isDev: () => invoke<boolean>("is_dev"),
  getFonts: () => invoke<IFontInfo[]>("get_fonts"),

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
    let disposed = false;
    let last: boolean | undefined;

    const check = async () => {
      if (disposed) return;
      try {
        const value = await invoke<boolean>("window_is_maximized");
        if (!disposed && value !== last) {
          last = value;
          cb(value);
        }
      } catch {
        // 忽略查询失败
      }
    };

    void check();
    const timer = window.setInterval(() => void check(), 400);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  },
  isFullScreen: () => invoke<boolean>("window_is_fullscreen"),
  onWindowFullScreenChange: (cb: (isFullScreen: boolean) => void) => {
    let disposed = false;
    let last: boolean | undefined;

    const check = async () => {
      if (disposed) return;
      try {
        const value = await invoke<boolean>("window_is_fullscreen");
        if (!disposed && value !== last) {
          last = value;
          cb(value);
        }
      } catch {
        // 忽略查询失败
      }
    };

    void check();
    const timer = window.setInterval(() => void check(), 400);
    return () => {
      disposed = true;
      window.clearInterval(timer);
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
        _nmclfl: 1,
      })}`,
      { headers: NETEASE_HEADERS },
    ),
  getNeteaseSongDetail: (params: GetSongDetailByNeteaseParams) =>
    httpJson<GetSongDetailByNeteaseResponse>(
      `https://music.163.com/api/song/detail${buildQuery({ ...params, ids: `[${params.id}]` })}`,
      { headers: NETEASE_HEADERS },
    ),
  searchQQMusicSongs: (params: SearchSongByQQMusicParams) =>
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
    ),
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
    const candidate = (search.candidates ?? []).find(item => item.id && item.accesskey);
    if (!candidate?.id || !candidate.accesskey) return {};

    const download = await httpJson<KugouLyricDownloadResponse>(
      `https://lyrics.kugou.com/download${buildQuery({
        ver: 1,
        client: "pc",
        id: candidate.id,
        accesskey: candidate.accesskey,
        fmt: "lrc",
        charset: "utf8",
      })}`,
      { headers: KUGOU_HEADERS },
    );
    const lyric = decodeBase64Utf8(download.content ?? "").replace(/^\uFEFF/, "");

    return lyric ? { lyric } : {};
  },
  /** 拉取网易云歌单详情（一次返回完整曲目） */
  fetchNeteasePlaylist: (id: string) =>
    httpJson<NeteasePlaylistDetailResponse>(
      `https://interface.music.163.com/api/v6/playlist/detail${buildQuery({ id, n: 1000 })}`,
      { headers: NETEASE_HEADERS },
    ),
  /** 按歌曲 ID 批量拉取网易云歌曲详情（超长歌单只返回部分 tracks 时用于按 trackIds 补齐） */
  fetchNeteaseSongsDetail: (ids: number[]) =>
    httpJson<NeteaseSongsDetailResponse>(
      `https://interface.music.163.com/api/song/detail${buildQuery({ ids: JSON.stringify(ids) })}`,
      { headers: NETEASE_HEADERS },
    ),
  /** 拉取 QQ 音乐歌单详情（返回歌单元信息与曲目） */
  fetchQQMusicPlaylist: (id: string) =>
    httpJson<QQMusicPlaylistResponse>(
      `https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg${buildQuery({
        type: 1,
        json: 1,
        utf8: 1,
        onlysong: 0,
        disstid: id,
        format: "json",
        g_tk: 5381,
      })}`,
      {
        headers: { Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      },
    ),
  /** 拉取 QQ 音乐歌单详情（musicu aiDissInfo，分页；旧接口返回 privacy error 时兜底） */
  fetchQQMusicDissInfo: (disstid: string, songBegin: number, songNum: number) =>
    httpJson<QQMusicDissInfoResponse>("https://u.y.qq.com/cgi-bin/musicu.fcg", {
      method: "POST",
      headers: { Referer: "https://y.qq.com/", "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" },
      body: {
        comm: { ct: 24, cv: 0, uin: "0" },
        req_0: {
          module: "music.srfDissInfo.aiDissInfo",
          method: "uniform_get_Dissinfo",
          param: {
            disstid: Number(disstid),
            enc_host_uin: "",
            tag: 1,
            userinfo: 1,
            song_begin: songBegin,
            song_num: songNum,
            onlysonglist: 0,
          },
        },
      },
    }),
  /** 拉取酷狗歌单某一页曲目（page 从 1 开始） */
  fetchKugouPlaylistPage: (id: string, page: number) =>
    httpJson<KugouPlaylistResponse>(`https://m.kugou.com/plist/list/${encodeURIComponent(id)}?json=true&page=${page}`, {
      headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)" },
    }),
  /** 拉取酷狗收藏列表分享页 HTML（页面内嵌 window.$output 数据，仅含前 10 首预览） */
  fetchKugouSongListPage: (gcid: string) =>
    httpText(`https://m.kugou.com/songlist/${encodeURIComponent(gcid)}/`, {
      headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X)" },
    }),
  /** 拉取酷狗云歌单（收藏列表）一页歌曲：Android 签名请求 get_other_list_file_nofilt */
  fetchKugouCollectionPage: (globalCollectionId: string, beginIdx: number, pagesize: number) => {
    const clienttime = Math.floor(Date.now() / 1000);
    const params: Record<string, string | number> = {
      dfid: "-",
      mid: KUGOU_DEVICE_MID,
      uuid: "-",
      appid: 1005,
      clientver: 20489,
      clienttime,
      area_code: 1,
      begin_idx: beginIdx,
      plat: 1,
      type: 1,
      mode: 1,
      personal_switch: 1,
      extend_fields: "abtags,hot_cmt,popularization",
      pagesize,
      global_collection_id: globalCollectionId,
    };
    params.signature = createKugouSignature(params);
    return httpJson<KugouCollectionPageResponse>(
      `https://gateway.kugou.com/pubsongs/v2/get_other_list_file_nofilt${buildQuery(params)}`,
      {
        headers: {
          "User-Agent": KUGOU_ANDROID_UA,
          dfid: "-",
          clienttime: String(clienttime),
          mid: KUGOU_DEVICE_MID,
          "kg-rc": "1",
          "kg-thash": "5d816a0",
          "kg-rec": "1",
          "kg-rf": "B9EDA08A64250DEFFBCADDEE00F8F25F",
        },
      },
    );
  },
  translateLyrics: (texts: string[]) => translateTextsToZh(texts),
  addFurigana: (text: string) => invoke<string>("add_furigana", { text }).catch(() => escapeHtml(text)),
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
