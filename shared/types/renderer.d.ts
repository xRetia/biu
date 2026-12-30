declare global {
  type AppPlatForm = "macos" | "windows" | "linux";

  type StoreName = keyof StoreDataMap;

  type DownloadScope = "all" | MediaDownloadOutputFileType;
  type ClearDownloads =
    | { mode: "completed"; scope: DownloadScope; ids: string[] }
    | { mode: "all"; statuses: Record<string, MediaDownloadStatus> };

  /** 假名注音词典模块状态 */
  interface FuriganaDictStatusInfo {
    status: "unknown" | "ready" | "missing" | "downloading" | "failed";
    error?: string | null;
  }

  interface LocalMusicItem {
    id: string;
    path: string;
    dir: string;
    title: string;
    artist?: string;
    album?: string;
    coverPath?: string;
    size: number;
    format: string;
    duration?: number;
    createdTime?: number;
  }

  /** 桌面歌词命中矩形：窗口内 CSS px，主进程据此决定何时取消鼠标穿透 */
  interface DesktopLyricsHitRect {
    x: number;
    y: number;
    width: number;
    height: number;
  }

  interface ElectronAPI {
    /** 获取指定name的存储值 */
    getStore: <N extends StoreName>(name: N) => Promise<StoreDataMap[N] | undefined>;
    /** 设置指定name的存储值 */
    setStore: <N extends StoreName>(name: N, value: StoreDataMap[N]) => Promise<void>;
    /** 清除指定name的存储值 */
    clearStore: (name: StoreName) => Promise<void>;
    /** 打开系统目录选择对话框，返回选中的目录路径 */
    selectDirectory: (title?: string) => Promise<string | null>;
    /** 显示指定路径的文件 */
    showFileInFolder: (filePath: string) => Promise<boolean>;
    /** 打开系统文件选择对话框，返回选中的文件路径 */
    selectFile: () => Promise<string | null>;
    /** 打开本地目录（默认打开下载目录） */
    openDirectory: (path?: string) => Promise<boolean>;
    /** 打开应用日志目录（frontend.log） */
    openLogDir?: () => Promise<boolean>;
    /** 在外部浏览器打开链接 */
    openExternal: (url: string) => Promise<boolean>;
    /** 订阅 Biu 深链（biu://add?...） */
    onDeepLink?: (cb: (url: string) => void) => VoidFunction;
    /** 取走启动期间暂存的深链 */
    takePendingDeepLinks?: () => Promise<string[]>;
    /** 获取本地安装的字体列表 */
    getFonts: () => Promise<IFontInfo[]>;
    /** 导航到指定路由 */
    navigate: (cb: (path: string) => void) => VoidFunction;
    /** 获取某个 cookie */
    getCookie: (key: string) => Promise<string | undefined>;
    /** 设置 cookie */
    setCookie: (name: string, value: string, expirationDate?: number) => Promise<void>;
    /** 搜索网易云歌曲 */
    searchNeteaseSongs: (params: SearchSongByNeteaseParams) => Promise<SearchSongByNeteaseResponse>;
    /** 获取网易云歌词 */
    getNeteaseLyrics: (params: GetLyricsByNeteaseParams) => Promise<GetLyricsByNeteaseResponse>;
    /** 按网易云歌曲 ID 拉取 AMLL TTML 逐字歌词（公开数据，无则返回 null） */
    getAmllTtml: (params: { id: number }) => Promise<string | null>;
    /** 获取网易云歌曲详情（含专辑封面 URL） */
    getNeteaseSongDetail: (params: GetSongDetailByNeteaseParams) => Promise<GetSongDetailByNeteaseResponse>;
    /** 拉取网易云歌单详情（超长歌单 tracks 可能只给部分，需配合 fetchNeteaseSongsDetail 补齐） */
    fetchNeteasePlaylist: (id: string) => Promise<NeteasePlaylistDetailResponse>;
    /** 按歌曲 ID 批量拉取网易云歌曲详情（补齐超长歌单曲目） */
    fetchNeteaseSongsDetail: (ids: number[]) => Promise<NeteaseSongsDetailResponse>;
    /** 搜索 QQ 音乐歌曲 */
    searchQQMusicSongs: (params: SearchSongByQQMusicParams) => Promise<SearchSongByQQMusicResponse>;
    /** 获取 QQ 音乐歌词 */
    getQQMusicLyrics: (params: GetLyricsByQQMusicParams) => Promise<GetLyricsByQQMusicResponse>;
    /** 搜索酷狗歌曲 */
    searchKugouSongs: (params: SearchSongByKugouParams) => Promise<SearchSongByKugouResponse>;
    /** 获取酷狗歌词 */
    getKugouLyrics: (params: GetLyricsByKugouParams) => Promise<GetLyricsByKugouResponse>;
    /** 拉取 QQ 音乐歌单详情 */
    fetchQQMusicPlaylist: (id: string) => Promise<QQMusicPlaylistResponse>;
    /** 拉取 QQ 音乐歌单详情（musicu aiDissInfo，分页，用于旧接口 privacy error 兜底） */
    fetchQQMusicDissInfo: (disstid: string, songBegin: number, songNum: number) => Promise<QQMusicDissInfoResponse>;
    /** 拉取酷狗歌单某一页曲目 */
    fetchKugouPlaylistPage: (id: string, page: number) => Promise<KugouPlaylistResponse>;
    /** 拉取酷狗收藏列表分享页 HTML（内嵌 window.$output 数据，仅含前 10 首预览） */
    fetchKugouSongListPage: (gcid: string) => Promise<string>;
    /** 调用 PlaylistOut Public API 解析歌单链接、短链或分享文本（支持更多平台与分享文本） */
    fetchPlaylistOutPlaylist: (input: string) => Promise<PlaylistOutResolveResponse>;
    /** 为日文歌词添加假名注音（返回带 ruby 标记的 HTML 片段） */
    addFurigana: (text: string) => Promise<string>;
    /** 准备假名注音词典模块（缺失时后台下载） */
    prepareFurigana?: () => Promise<void>;
    /** 获取假名注音词典模块状态 */
    getFuriganaStatus?: () => Promise<FuriganaDictStatusInfo>;
    /** 释放假名注音词典以回收内存（下次注音时按需重新加载） */
    releaseFurigana?: () => Promise<void>;
    /** 订阅假名注音词典模块状态变化 */
    onFuriganaStatus?: (cb: (status: FuriganaDictStatusInfo) => void) => VoidFunction;
    /** 机器翻译歌词文本为简体中文（按传入顺序返回结果，失败条目为空字符串） */
    translateLyrics: (texts: string[]) => Promise<string[]>;
    /** 获取当前应用平台：macos | windows | linux */
    getPlatform: () => AppPlatForm;
    /** 获取当前操作系统版本 */
    getSystemVersion: () => string;
    /** 更新网络代理设置 */
    setProxySettings: (proxySettings: ProxySettings) => Promise<void>;
    /** 上报当前播放状态到主进程（用于任务栏按钮切换） */
    updatePlaybackState: (isPlaying: boolean) => void;
    /** 订阅主进程下发的快捷键命令 */
    onShortcutCommand: (cb: (cmd: ShortcutCommand) => void) => VoidFunction;
    /** 注册快捷键，返回是否注册成功 */
    registerShortcut: ({ id, accelerator }: { id: ShortcutCommand; accelerator: string }) => Promise<boolean>;
    /** 注销指定快捷键 */
    unregisterShortcut: (id: ShortcutCommand) => Promise<void>;
    /** 注册所有快捷键 */
    registerAllShortcuts: () => Promise<void>;
    /** 注销所有快捷键 */
    unregisterAllShortcuts: () => Promise<void>;
    /** 订阅主进程下发的播放器命令（上一首、下一首、播放/暂停） */
    onPlayerCommand: (cb: (cmd: "prev" | "next" | "toggle") => void) => VoidFunction;
    /** 获取当前应用版本 */
    getAppVersion: () => Promise<string>;
    /** 判断是否为开发模式 */
    isDev: () => Promise<boolean>;
    /** 是否支持自动更新 */
    isSupportAutoUpdate: () => boolean;
    /** 检查更新 */
    checkAppUpdate: () => Promise<CheckAppUpdateResult>;
    /** 监听应用更新下载进度 */
    onUpdateAvailable: (cb: (updateInfo: AppUpdateReleaseInfo) => void) => VoidFunction;
    /** 下载更新 */
    downloadAppUpdate: () => Promise<void>;
    /** 监听应用更新下载进度 */
    onDownloadAppProgress: (cb: (payload: DownloadAppMessage) => void) => VoidFunction;
    /** 安装更新 */
    quitAndInstall: () => Promise<void>;
    /** 切换 mini/主窗口 */
    toggleMiniPlayer: () => Promise<void>;
    /** 显示/隐藏桌面歌词窗口 */
    setDesktopLyricsVisible: (visible: boolean) => Promise<void>;
    /** 桌面歌词锁定开关（锁定后整条鼠标穿透） */
    setDesktopLyricsLocked: (locked: boolean) => Promise<void>;
    /** 桌面歌词一行最大宽度（占屏幕工作区的百分比），改的是窗口宽度 */
    setDesktopLyricsWidth: (percent: number) => Promise<void>;
    /** 上报命中矩形（null 撤回），主进程只在指针落在矩形内时才取消穿透 */
    setDesktopLyricsHitRect: (rect: DesktopLyricsHitRect | null) => Promise<void>;
    /** 主进程轮询真实光标后回报：指针是否正落在歌词命中区（命中时工具条才出现） */
    onDesktopLyricsHit: (cb: (hit: boolean) => void) => VoidFunction;
    /** 最小化窗口 */
    minimizeWindow: () => void;
    /** 最大化/还原窗口 */
    toggleMaximizeWindow: () => void;
    /** 关闭窗口 */
    closeWindow: () => void;
    /** 退出应用 */
    quitApp: () => void;
    /** 判断窗口是否最大化 */
    isMaximized: () => Promise<boolean>;
    /** 监听窗口最大化状态变化 */
    onWindowMaximizeChange: (cb: (isMaximized: boolean) => void) => VoidFunction;
    /** 判断窗口是否全屏 */
    isFullScreen: () => Promise<boolean>;
    /** 监听窗口全屏状态变化 */
    onWindowFullScreenChange: (cb: (isFullScreen: boolean) => void) => VoidFunction;
    /** 切换开发者工具 */
    toggleDevTools: () => void;
    /** 获取下载任务列表 */
    getMediaDownloadTaskList: () => Promise<MediaDownloadTask[]>;
    /** 同步下载任务列表 */
    syncMediaDownloadTaskList: (cb: (payload: MediaDownloadBroadcastPayload) => void) => VoidFunction;
    /** 添加下载任务 */
    addMediaDownloadTask: (media: MediaDownloadInfo) => Promise<void>;
    /** 添加下载任务列表 */
    addMediaDownloadTaskList: (mediaList: MediaDownloadInfo[]) => Promise<void>;
    /** 暂停下载任务 */
    pauseMediaDownloadTask: (id: string) => Promise<void>;
    /** 恢复下载任务 */
    resumeMediaDownloadTask: (id: string) => Promise<void>;
    /** 取消下载任务 */
    cancelMediaDownloadTask: (id: string) => Promise<void>;
    /** 重试下载任务 */
    retryMediaDownloadTask: (id: string) => Promise<void>;
    /** 清除匹配的下载记录，返回实际清除的数量 */
    clearMediaDownloadTaskList: (request: ClearDownloads) => Promise<number>;
    /** 扫描本地音乐文件 */
    scanLocalMusic: (dirs: string[]) => Promise<LocalMusicItem[]>;
    /** 删除本地音乐文件 */
    deleteLocalMusicFile: (filePath: string) => Promise<boolean>;
    /** 读取本地音频同目录的 .lrc 歌词（按同名/标题匹配），返回 LRC 原文 */
    readLocalLyric: (audioPath: string, title?: string) => Promise<string | null>;
    /** 弹出保存对话框写入文本文件，返回保存路径，取消时为 null（Tauri 适配） */
    saveTextFile?: (fileName: string, content: string) => Promise<string | null>;
    /** 下载远程文件并弹出保存对话框，返回保存路径，取消时为 null（Tauri 适配） */
    downloadRemoteFile?: (url: string, fileName: string) => Promise<string | null>;
  }

  interface Window {
    electron: ElectronAPI;
  }
}

export {};
