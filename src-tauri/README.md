# Tauri 后端（Rust）

Biu 的 Tauri 2 桌面后端，提供旧 `src/` 前端需要的本地能力与网络代理。

## 目录结构

```
src-tauri/
├── Cargo.toml / build.rs
├── tauri.conf.json              # 窗口、构建、打包配置
├── tauri.windows.conf.json      # Windows 平台覆盖：打包 ffmpeg.exe
├── tauri.macos.conf.json        # macOS 平台覆盖：打包 ffmpeg-mac-arm64 / ffmpeg-mac-x64
├── tauri.linux.conf.json        # Linux 平台覆盖：打包 ffmpeg-linux
├── capabilities/default.json    # 窗口权限（main / mini-player / desktop-lyrics）
├── icons/                       # 应用图标（含 Windows 任务栏缩略按钮图标 icons/win/）
├── resources/ffmpeg/            # 各平台 ffmpeg 二进制（打包资源）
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
        ├── download.rs          # 下载管理器（断点续传、暂停/恢复/重试/取消、持久化、ffmpeg 转码、download-sync 事件）
        ├── windows.rs           # 迷你播放器/桌面歌词多窗口、命中矩形轮询与鼠标穿透、窗口宽度与位置持久化
        ├── tray.rs              # 系统托盘（非 macOS）：播放控制/显示隐藏/设置/退出
        ├── thumbar.rs           # Windows 任务栏缩略按钮（上一首/播放暂停/下一首，子类化主窗口处理 WM_COMMAND）
        ├── proxy.rs             # 代理设置（ureq Agent 代理：HTTP/SOCKS4/SOCKS5，启动时从 app-settings 读取）
        ├── furigana.rs          # 日语假名注音（lindera + 首次使用时下载 IPADIC 词典，输出与 kuroshiro 一致的 <ruby> HTML）
        ├── font.rs              # 系统字体列表（fontdb）
        ├── storage.rs           # 应用数据 JSON 存储（首次读取自动迁移旧 Electron 明文/加密 store）
        ├── legacy_ls.rs         # 与旧 Electron localStorage 双向同步（rusty-leveldb 读写 LevelDB，含备份与冲突合并）
        ├── local_music.rs       # 本地音乐扫描（symphonia 标签标题 + rodio 时长）/删除与本地音频读取
        ├── shortcuts.rs         # 全局快捷键（tauri-plugin-global-shortcut）
        └── system.rs            # 跨平台打开路径/外部链接、原生文件对话框、定位文件
```

## 说明

- **多窗口**：`mini-player`、`desktop-lyrics` 由 `services/windows.rs` 运行时创建（`WebviewUrl::App("index.html#/...")`），新窗口必须带与主窗口一致的 `additionalBrowserArgs`，否则 WebView2 无法在同一数据目录复用环境而报 `0x8007139F`。
- **创建窗口的命令需为 async**：同步 command 运行在主线程，直接 `WebviewWindowBuilder::build()` 会死锁。
- **事件定向**：`shortcut-command`、`player-command`、`navigate` 通过 `emit_to("main", ...)` 只发给主窗口，避免迷你播放器/歌词条重复执行。
- **流式音频**：旧前端起播前调用 `audio_stream_url` 登记来源，`<audio>` 直接加载 `http://127.0.0.1:<port>/stream/<token>`，由 Rust 透传 Range 到 B 站 CDN 或按 Range 读取本地文件，边下边播且不占整首内存；响应带 `Access-Control-Allow-Origin: *`，前端保留 `audio.crossOrigin = "anonymous"` 供 Web Audio 分析。代理启动失败或命令不可用时前端回退到 `fetch_audio`/`fetch_local_audio` 的整首 Blob 方案。
- **旧数据迁移**：`storage.rs` 在首次读取时迁移旧 Electron store（含加密 store 解密）；`bili.rs` 首次启动用 `rusqlite` 读取旧 Electron `Network/Cookies` 里的 B 站 Cookie（明文 value）合并进 cookie jar，并写入 `legacy-cookies-migrated` 标记避免退出登录后被旧数据复活。
- **ffmpeg**：优先 `BIU_FFMPEG` 环境变量 → 资源目录 → 可执行文件目录 → 开发目录 `src-tauri/resources/ffmpeg/*` → PATH。
- **假名注音**：首次调用 `add_furigana` 或前端开启假名注音时（`prepare_furigana`），后台自动下载 `lindera-ipadic-7.4.2.zip`（约 10.5MB，SHA256 校验）并解压到 `app_data_dir/furigana-dict/lindera-ipadic`，之后 `load_fs_dictionary` 加载并常驻内存；下载状态通过 `furigana_status` / `furigana-dict-status` 事件暴露给前端（`missing`/`downloading`/`ready`/`failed`），页面在下载期间显示「正在下载假名模块中，请稍后」；下载使用系统证书验证（`platform-verifier`）以兼容 TLS 拦截环境，失败后返回原文。可用 `BIU_FURIGANA_DICT_URL` 覆盖下载地址（支持本地 zip 路径）。
- **ffmpeg**：下载任务的转码/合并仍使用 ffmpeg（`-c copy` 无损 remux）。WebView2 虽有 WebCodecs/MediaRecorder，但没有容器 muxer/remux API，重新编码既耗时又有损，无法替代无损封装。
- **代理**：`proxy.rs` 维护带代理的全局 `ureq::Agent`，B 站 API、通用 `http_request`、音频拉取与下载均走代理；WebView 内直接加载的封面图片不受该代理影响。
- **任务栏缩略按钮**：`thumbar.rs` 仅在 Windows 生效，启动时对主窗口 `SetWindowLongPtrW` 子类化以接收按钮点击的 `WM_COMMAND`，点击后向主窗口发送 `player-command`。
- **打开外部链接/文件夹**：Windows 下用 `ShellExecuteW` 直接打开，不经过 `cmd.exe`（避免黑窗闪现）；`explorer` 与 `ffmpeg` 子进程均带 `CREATE_NO_WINDOW`。
- **浏览器快捷键**：主窗口 `tauri.conf.json` 与 `services/windows.rs` 创建的多窗口均设置 `browser_accelerator_keys(false)`、`zoom_hotkeys_enabled(false)`，禁用 WebView2 的 F5/Ctrl+R 刷新与缩放快捷键。
- **右键菜单**：`lib.rs` 在 Builder 的 `on_page_load` 中向所有 webview 注入捕获阶段 `contextmenu` 拦截脚本，屏蔽 WebView2 默认右键菜单；前端 React `ContextMenu` 自定义菜单仍正常工作。
- **bili_ticket**：`ensure_session()` 每次先检查 `bili_ticket_expires`（提前 5 分钟视为过期），过期或缺失时重新生成并写回 cookie jar，失败后 60 秒冷却；有效期内不重复请求。
- **代理**：启动时 `proxy::apply_webview_proxy_env()` 读取 store 中 `appSettings.proxySettings`，把 `--proxy-server=<scheme>://[auth]host:port`（支持 HTTP/SOCKS4/SOCKS5 与 URL 编码认证）经 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 传给 WebView2，使封面图片等网页资源也走代理；Rust 侧 ureq（API/音频/下载/假名）立即使用新代理，网页资源需重启应用生效（设置页有提示）。
- **假名注音内存**：词典加载后记录最后使用时间，后台线程每 15 秒检查，空闲超过 5 分钟自动释放（`BIU_FURIGANA_IDLE_SECS` 可覆盖秒数，0 禁用）；关闭假名注音开关时前端调用 `release_furigana` 立即释放；释放后 `furigana_status` 保持 `ready`，下次注音按需重新加载词典。
- **旧 localStorage 同步**：用 `rusty-leveldb` 读写旧 Electron `Local Storage/leveldb` 中 `file://` 源条目（`0x00`=UTF-16LE、`0x01`=Latin-1 编码），同步 `play-list-store`、`play-current-time`、`search-history`、`favorites-cache`、`fav-folder-items-cache`、`bbp-playlist-cache`、`full-screen-player-settings` 七个键（不含 `user-token`）。启动时按 `legacy-ls-sync.json` 快照和两端存储 mtime 做双向合并（Electron 较新的数据导入 WebView2，Tauri 较新的数据写回 Electron），运行期监听 Tauri 改动防抖写回；写回前校验 LevelDB LOCK（Electron 占用时跳过）并在 `app_data_dir/legacy-ls-backup` 保留备份。
- **图标与资源**：`src-tauri/resources/ffmpeg/*` 仅按平台在打包时带入对应二进制。

## 前端适配层

旧 `src/` 前端的 Tauri 适配代码集中在 `src/tauri/`（`bridge.ts`、`axios-adapter.ts`、`audio-proxy.ts`），说明见 [src/tauri/README.md](../src/tauri/README.md)。

## 构建

```bash
pnpm build:web               # 只构建旧 src/ 前端到 dist/web
pnpm tauri build             # 构建并产出当前平台安装包
pnpm tauri build --debug --no-bundle
```
