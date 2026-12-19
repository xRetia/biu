# Tauri 适配层（前端侧）

旧 `src/` 前端为 Electron 编写，下列文件集中承载 Tauri 2 下与 Electron 的差异适配，不属于业务页面代码：

- `bridge.ts`：在 Tauri 中注入 `window.electron` 兼容层，并把 axios 默认适配器切到 Rust 后端。由 `src/index.tsx` 最先引入。已接通：store（含旧数据迁移）、窗口控制、全屏/DevTools、迷你播放器与桌面歌词窗口、下载管理（Rust 任务队列 + `download-sync` 事件）、全局快捷键、歌词搜索/翻译、本地音乐、字体列表、文件对话框、外部链接等。
- `axios-adapter.ts`：axios 自定义适配器，把所有 HTTP 请求转发给 Rust `http_request` 命令，绕过 WebView CORS 并复用 Rust Cookie jar。
- `audio-proxy.ts`：默认通过 Rust 本地回环流式代理（`audio_stream_url` 命令登记来源，`<audio>` 直接按 Range 边下边播，不把整首音频读入内存）；代理不可用时回退到 Rust `fetch_audio`/`fetch_local_audio` 拉取整首并转 Blob URL。

旧前端中仅有少量必要挂接点：
- `src/index.tsx`：首行 `import "./tauri/bridge"`；
- `src/service/request/index.ts`：Tauri 环境下为 axios 实例配置 `tauriAdapter`；
- `src/store/play-list.ts`：起播前调用 `resolvePlayableAudioUrl` 走 Rust 流式音频代理，保留 `audio.crossOrigin = "anonymous"` 配合代理返回的 CORS 头以支持 Web Audio 分析；
- `src/layout/navbar/index.tsx`：导航栏加 `data-tauri-drag-region`；
- `src/pages/mini-player/index.tsx`：根元素加 `data-tauri-drag-region="deep"`（Tauri 不支持 Electron 的 `app-region`）；
- `src/pages/desktop-lyrics/index.tsx`：歌词胶囊加 `data-tauri-drag-region`（命中时），工具条加 `data-tauri-drag-region="false"`；
- `src/index.html`：`no-referrer` meta。

已全部接通旧前端的 `window.electron` API（store、窗口控制、全屏/DevTools、任务栏播放状态、迷你播放器与桌面歌词窗口、下载管理、全局快捷键、歌词搜索/翻译/假名注音、代理设置、本地音乐、字体列表、文件对话框、外部链接等）。

仍保留的降级实现（见 `bridge.ts` 末尾）：`isSupportAutoUpdate=false` 与更新相关空实现。`isDev` 在 Tauri 构建下恒为 false（不显示底部 Dev 工具按钮）。
