# Tauri 后端（Rust）

Biu 的 Tauri 2 桌面后端，提供 `src/` 前端需要的本地能力与网络代理。

## 目录结构

```
src-tauri/
├── Cargo.toml / build.rs
├── tauri.conf.json              # 窗口、构建、打包配置
├── tauri.windows.conf.json      # Windows 平台覆盖（仅 NSIS 目标）
├── tauri.macos.conf.json        # macOS 平台覆盖
├── tauri.linux.conf.json        # Linux 平台覆盖
├── capabilities/default.json    # 窗口权限（main / mini-player / desktop-lyrics）
├── csrc/remux.c                 # FFmpeg 进程内无损 remux 的 C 封装（build.rs 用 cc 编译）
├── icons/                       # 应用图标、托盘图标 tray.ico/dev.ico/logo.png、Windows 任务栏缩略按钮图标 icons/win/
├── resources/ffmpeg/            # 各平台精简 ffmpeg 源文件（回退路径 include_bytes 嵌入 exe，不随包外置）
├── resources/ffmpeg-libs/       # 各平台 FFmpeg 静态库（进程内 remux，构建方法见其 README）
└── src/
    ├── main.rs                  # 可执行入口
    ├── lib.rs                   # Builder、插件（global-shortcut / single-instance）、State 注入、关闭行为、command 注册
    ├── state.rs                 # AppState（播放器句柄 + 请求序号）
    ├── commands/                # Tauri command 接口层（薄封装）
    │   ├── bili.rs              # bili_rcmd / bili_search / bili_video_view / bili_playurl / http_request / cookie_*
    │   ├── player.rs            # player_load / player_pause / player_resume / player_seek / player_set_volume / player_stop / player_status / audio_stream_url / fetch_audio
    │   ├── download.rs          # download_add / download_add_list / download_list / download_pause / download_resume / download_retry / download_cancel / download_clear
    │   ├── store.rs             # store_get / store_set / store_clear
    │   ├── window.rs            # window_minimize / window_toggle_maximize / window_close / window_is_maximized / window_is_fullscreen / window_toggle_devtools / update_playback_state / toggle_mini_player / desktop_lyrics_*
    │   ├── local_music.rs       # scan_local_music / delete_local_music_file / fetch_local_audio
    │   ├── shortcut.rs          # shortcut_register / unregister / register_all / unregister_all
    │   └── system.rs            # app_version / system_version / get_fonts / set_proxy_settings / add_furigana / open_external / select_directory / select_file / open_directory / show_file_in_folder
    └── services/                # 业务与基础设施实现
        ├── bili.rs              # B 站 API、WBI 签名、Cookie jar（持久化到 cookies.json，首次启动从旧 Electron Network/Cookies 迁移登录 Cookie）、通用 HTTP 代理、音频下载缓存
        ├── audio.rs             # rodio 播放引擎 + 音频字节拉取
        ├── audio_proxy.rs       # 本地回环流式音频代理（支持 Range/HEAD，远程 CDN 与本地文件）
        ├── player.rs            # 独立音频线程（PlayerHandle / PlayerStatus）
        ├── download.rs          # 下载管理器（断点续传、暂停/恢复/重试/取消、持久化、进程内 FFmpeg remux（Windows 静态库）/嵌入版临时释放（回退）、download-sync 事件）
        ├── remux.rs            # 调用 csrc/remux.c 的 FFI：进度回调、取消/暂停/失败
        ├── windows.rs           # 迷你播放器/桌面歌词多窗口、命中矩形轮询与鼠标穿透、窗口宽度与位置持久化
        ├── win_mixer.rs         # Windows 音量合成器名称/图标：将本应用 WebView2 音频会话改名为 Biu 并设置图标
        ├── tray.rs              # 系统托盘（非 macOS）：使用 tray.ico（debug 用 dev.ico，Linux 用 logo.png）；Windows 右键菜单用独立 WebView 弹窗自绘深色圆角菜单（#1f1f1f / 8px 圆角 / 118×209），其余平台用原生菜单
        ├── thumbar.rs           # Windows 任务栏缩略按钮（上一首/播放暂停/下一首，子类化主窗口处理 WM_COMMAND）
        ├── proxy.rs             # 代理设置（ureq Agent 代理：HTTP/SOCKS4/SOCKS5；WebView 统一固定走 webview_proxy 本地代理）
        ├── webview_proxy.rs     # 本地 HTTP 代理（WebView 固定指向它，按当前设置直连/转发 HTTP/SOCKS4/SOCKS5 上游，改设置即时生效）
        ├── furigana.rs          # 日语假名注音（lindera + 首次使用时下载 IPADIC 词典，输出与 kuroshiro 一致的 <ruby> HTML）
        ├── font.rs              # 系统字体列表（fontdb）
        ├── logger.rs            # Rust 后端日志（应用日志目录 backend.log，5MB 轮转 backend.old.log）
        ├── storage.rs           # 应用数据 JSON 存储（首次读取自动迁移旧 Electron 明文/加密 store；user-login-info 与 bbp-account 加密落盘；app-settings 与旧版 app-settings.json 按快照双向同步）
        ├── legacy_ls.rs         # 与旧 Electron localStorage 双向同步（rusty-leveldb 读写 LevelDB；Electron 运行时积压待写回、后台 watcher 自动补写，支持删除键）
        ├── local_music.rs       # 本地音乐扫描（symphonia 标签标题 + rodio 时长）/删除与本地音频读取
        ├── shortcuts.rs         # 全局快捷键（tauri-plugin-global-shortcut）
        └── system.rs            # 跨平台打开路径/外部链接、原生文件对话框、定位文件
```

## 说明

- **多窗口**：`mini-player`、`desktop-lyrics` 由 `services/windows.rs` 运行时创建（`WebviewUrl::App("index.html#/...")`），新窗口必须带与主窗口一致的 `additionalBrowserArgs`，否则 WebView2 无法在同一数据目录复用环境而报 `0x8007139F`。
- **创建窗口的命令需为 async**：同步 command 运行在主线程，直接 `WebviewWindowBuilder::build()` 会死锁。
- **事件定向**：`shortcut-command`、`player-command`、`navigate` 通过 `emit_to("main", ...)` 只发给主窗口，避免迷你播放器/歌词条重复执行。
- **流式音频**：前端起播前调用 `audio_stream_url` 登记来源，`<audio>` 直接加载 `http://127.0.0.1:<port>/stream/<token>`，由 Rust 透传 Range 到 B 站 CDN 或按 Range 读取本地文件，边下边播且不占整首内存；响应带 `Access-Control-Allow-Origin: *`，前端保留 `audio.crossOrigin = "anonymous"` 供 Web Audio 分析。代理启动失败或命令不可用时前端回退到 `fetch_audio`/`fetch_local_audio` 的整首 Blob 方案。Windows / macOS / Linux 统一使用各平台 WebView 的 HTML5 `<audio>` 播放。
- **旧数据迁移**：`storage.rs` 在首次读取时迁移旧 Electron store（含加密 store 解密）；`bili.rs` 首次启动用 `rusqlite` 读取旧 Electron `Network/Cookies` 里的 B 站 Cookie（明文 value）合并进 cookie jar，并写入 `legacy-cookies-migrated` 标记避免退出登录后被旧数据复活。
- **ffmpeg**：Windows 在存在 `resources/ffmpeg-libs/x86_64-pc-windows-msvc/lib` 静态库时，下载封装直接调用进程内 FFmpeg 库（`csrc/remux.c` + `services/remux.rs`，不启动外部进程、无临时 ffmpeg 文件）；其他平台或未提供静态库时回退：设置项 `ffmpegPath` → `BIU_FFMPEG` 环境变量 → 嵌入版释放到系统临时目录 → 资源目录 → 可执行文件目录 → 开发目录 `src-tauri/resources/ffmpeg/*` → PATH。嵌入版每次转换释放唯一临时文件 `biu-ffmpeg-<pid>-<seq>`，转换结束（成功/失败/暂停/取消）由 `FfmpegBinary` 的 `Drop` 立即删除，不常驻缓存目录。
- **假名注音**：首次调用 `add_furigana` 或前端开启假名注音时（`prepare_furigana`），后台自动下载 `lindera-ipadic-7.4.2.zip`（约 10.5MB，SHA256 校验）并解压到 `app_data_dir/furigana-dict/lindera-ipadic`，之后 `load_fs_dictionary` 加载并常驻内存；下载状态通过 `furigana_status` / `furigana-dict-status` 事件暴露给前端（`missing`/`downloading`/`ready`/`failed`），页面在下载期间显示「正在下载假名模块中，请稍后」；下载使用系统证书验证（`platform-verifier`）以兼容 TLS 拦截环境，失败后返回原文。可用 `BIU_FURIGANA_DICT_URL` 覆盖下载地址（支持本地 zip 路径）。
- **ffmpeg**：下载任务的转码/合并为 `-c copy` 无损 remux。Windows 默认使用编译进 `biu.exe` 的 FFmpeg 静态库（版本 9.1.git，仅启用解封装/封装/parser/bsf，静态链接，构建方法见 `resources/ffmpeg-libs/README.md`）；未提供静态库的平台回退到嵌入 ffmpeg 二进制的外部进程方案（`resources/ffmpeg/*` 为 `include_bytes!` 源文件，不随包外置）。WebView2 虽有 WebCodecs/MediaRecorder，但没有容器 muxer/remux API，重新编码既耗时又有损，无法替代无损封装。
- **代理**：`proxy.rs` 维护带代理的全局 `ureq::Agent`，B 站 API、通用 `http_request`、音频拉取与下载均走代理；WebView 内直接加载的封面图片是否走代理见下方「WebView 代理」。
- **任务栏缩略按钮**：`thumbar.rs` 仅在 Windows 生效，启动时对主窗口 `SetWindowLongPtrW` 子类化以接收按钮点击的 `WM_COMMAND`，点击后向主窗口发送 `player-command`。
- **打开外部链接/文件夹**：Windows 下用 `ShellExecuteW` 直接打开，不经过 `cmd.exe`（避免黑窗闪现）；回退路径的 `ffmpeg` 子进程带 `CREATE_NO_WINDOW` 标志。
- **浏览器快捷键**：主窗口由 `services/windows.rs` 的 `create_main_window` 创建，迷你播放器/桌面歌词同样在该文件创建，均设置 `browser_accelerator_keys(false)`、`zoom_hotkeys_enabled(false)`，禁用 WebView2 的 F5/Ctrl+R 刷新与缩放快捷键。
- **bili_ticket**：`ensure_session()` 每次先检查 `bili_ticket_expires`（提前 5 分钟视为过期），过期或缺失时重新生成并写回 cookie jar，失败后 60 秒冷却；有效期内不重复请求。
- **WebView 代理**：启动时 `webview_proxy::start()` 在 127.0.0.1 随机端口启动本地 HTTP 代理，主窗口、迷你播放器、桌面歌词的 WebView 代理参数固定指向它（Windows 由 `windows.rs` 的 `browser_args()` 注入 `--proxy-server=http://127.0.0.1:<port>`；macOS/Linux 通过 wry `proxy_url`，macOS 需 `tauri` 的 `macos-proxy` feature 且 14+ 生效）。本地代理对每个新连接读取 `proxy::current_settings()`，选择直连或转发到上游 HTTP/SOCKS4/SOCKS5（HTTP 上游支持 Basic 认证，SOCKS5 支持用户名密码，支持 HTTPS CONNECT 隧道与普通 HTTP 请求），修改代理设置立即对后续请求生效，无需重启；主窗口 `tauri.conf.json` 为 `create: false`，在 `setup` 中由 `windows::create_main_window` 创建。Rust 侧 ureq（API/音频/下载/假名）同样立即使用新代理。
- **假名注音内存**：词典加载后记录最后使用时间，后台线程每 15 秒检查，空闲超过 5 分钟自动释放（`BIU_FURIGANA_IDLE_SECS` 可覆盖秒数，0 禁用）；关闭假名注音开关时前端调用 `release_furigana` 立即释放；释放后 `furigana_status` 保持 `ready`，下次注音按需重新加载词典。
- **旧 localStorage 同步**：用 `rusty-leveldb` 读写旧 Electron `Local Storage/leveldb` 中 `file://` 源条目（`0x00`=UTF-16LE、`0x01`=Latin-1 编码），同步 `play-list-store`、`play-current-time`、`search-history`、`favorites-cache`、`fav-folder-items-cache`、`bbp-playlist-cache`、`full-screen-player-settings` 七个键（不含 `user-token`）。启动时按 `legacy-ls-sync.json` 快照和两端存储 mtime 做双向合并（Electron 较新的数据导入 WebView2，Tauri 较新的数据写回 Electron），运行期监听 Tauri 改动防抖写回；写回前用 `fs2` 检查 Electron 的 LOCK，Electron 运行中时把待写回键记到 `legacy-ls-sync.json` 的 `pending`，后台 watcher 每 3 秒重试，Electron 退出后自动补写；支持把 Tauri 删除的键同步为 Electron 侧删除；写回前在 `app_data_dir/legacy-ls-backup` 保留备份。
- **设置同步**：`storage.rs` 读取 `app-settings` 时按 `app-settings-sync.json` 快照与旧 Electron `app-settings.json` 做双向同步（主色/背景色/主题/侧边栏宽度/假名注音等全部 appSettings 字段互通；Electron 运行中写入的先挂起，watcher 在 Electron 退出后补写；若 Electron 之后又改过设置则以其为准）。
- **退出前同步**：托盘「退出程序」与 `closeWindowOption=exit` 通过 `app-quit-requested` 事件让前端先保存播放进度并做最后一次 localStorage 同步，再调用 `app_quit` 退出；`play-current-time` 在播放中每 5 秒、隐藏/卸载/退出时写入 localStorage，避免 Tauri 隐藏到托盘或直接退出时丢进度。
- **敏感存储与日志**：`storage.rs` 对 `user-login-info`、`bbp-account` 用与 Electron electron-store 相同的 AES-256-CBC + PBKDF2-SHA512 格式加密（key 为 store 名），读取兼容旧明文与旧加密格式；Rust 后端错误经 `backend_log!` 写入应用日志目录 `backend.log`（5MB 轮转 `backend.old.log`），与前端 `frontend.log` 并列。
- **便携目录**：`services/paths.rs` 统一解析数据/缓存/本机数据/日志目录。便携模式下数据落在可执行文件目录下的 `data/`、`cache/`、`local/`、`logs/`，不写系统目录；优先级为环境变量 `BIU_PORTABLE_DATA_DIR`（显式指定便携根目录，Linux 主要用这个变量）→ Windows 可执行文件旁的 `biu-portable` 标记文件（release 工作流打包便携 ZIP 时自动放入标记）→ 系统默认目录。macOS 暂不处理便携重定向；WebView2/Chromium 自身的用户数据目录（localStorage 等）由内核管理，不在本模块重定向范围。
- **更新校验**：`updater.rs` 下载 Release 资产时计算 SHA-256，若 GitHub API 返回 `digest`（`sha256:<hex>`）且大小不符/摘要不匹配会删除文件并报错；Windows 自动更新仍只对检测到 `uninstall.exe` 的 NSIS 安装版启用。
- **图标与资源**：`src-tauri/resources/ffmpeg-libs/*` 为各平台 FFmpeg 静态库（仅当前平台用于进程内 remux，非安装资源）；`src-tauri/resources/ffmpeg/*` 为回退路径的 `include_bytes!` 编译源文件，不随安装包/便携包复制；托盘图标使用 `icons/tray.ico`（debug 用 `icons/dev.ico`，Linux 用 `icons/logo.png`）。
- **音量合成器名称**：WebView 的音频输出在 `msedgewebview2.exe` 子进程里，Windows 音量合成器默认显示「Microsoft Edge WebView2」；`win_mixer.rs` 通过 Core Audio 会话通知把本应用 WebView2 会话改名为 Biu 并设置图标（缺少 `mmdev.dll` 的系统不生效），`--app-user-model-id` 作为补充尝试。任务管理器中的 WebView2 进程分组为上游已知问题，不在此处理。

## 前端适配层

前端的 Tauri 适配代码集中在 `src/tauri/`（`bridge.ts`、`axios-adapter.ts`、`audio-proxy.ts`），说明见 [src/tauri/README.md](../src/tauri/README.md)。

## 构建

```bash
pnpm build:web               # 只构建 src/ 前端到 dist/web
pnpm tauri build             # 构建并产出当前平台安装包
pnpm tauri build --debug --no-bundle
```
