# AGENTS.md

Biu 音乐播放器 — AI Agent 工作指南

## 项目概述

Biu 是基于哔哩哔哩（B 站）公开接口的跨平台桌面音乐播放器，使用 Tauri 2 + Rust + React + TypeScript 构建。

- **仓库**: `https://github.com/biumusic/biumusic`
- **当前版本**: `v4.0.0`
- **许可**: PolyForm Noncommercial 1.0.0
- **包管理器**: pnpm 10.24.0
- **Node 要求**: 22.17.1

## 技术栈

| 层级 | 技术 |
|------|------|
| 框架 | Tauri 2 + React 19 |
| 语言 | TypeScript 5.9 (strict) + Rust |
| 构建 | Rsbuild 1.7 |
| 样式 | Tailwind CSS 4 + tailwind-merge |
| UI 库 | HeroUI (Heroui React) 2.8 |
| 图标 | @remixicon/react |
| 状态管理 | Zustand 5 + immer 中间件 |
| 路由 | React Router 7 |
| 动画 | Framer Motion 12 |
| 虚拟列表 | @tanstack/react-virtual |
| 工具库 | es-toolkit, ahooks, classnames |
| 测试 | Vitest 4 + Testing Library |
| 代码规范 | ESLint 9 + Prettier + Stylelint |
| 提交规范 | commitlint (conventional commits) |

## 目录结构

```
biu/
├── src/                    # 渲染进程（React 前端）
│   ├── components/         # UI 组件
│   ├── pages/              # 页面组件
│   ├── layout/             # 布局组件（playbar, sidebar 等）
│   ├── store/              # Zustand stores
│   ├── service/           # B 站 API 调用层
│   ├── common/            # 常量、工具函数、hooks
│   │   ├── audio/          # 音频分析（频谱、节拍检测）
│   │   ├── constants/      # 枚举与常量
│   │   ├── hooks/          # 自定义 hooks
│   │   └── utils/          # 工具函数
│   ├── types/             # 类型定义
│   ├── tauri/             # Tauri 适配层（bridge / axios-adapter / audio-proxy）
│   └── app.css            # 全局 CSS（含 @keyframes）
├── src-tauri/             # Tauri 后端（Rust）
│   ├── src/commands/      # Tauri command 薄封装
│   ├── src/services/      # 业务实现（B 站接口、音频代理、下载、多窗口、假名注音等）
│   ├── csrc/remux.c        # FFmpeg 进程内 remux 的 C 封装（静态库启用时由 build.rs 编译）
│   ├── resources/ffmpeg/  # 各平台精简 ffmpeg 二进制（编译时嵌入 exe，不随包外置，回退路径使用）
│   ├── resources/ffmpeg-libs/  # 各平台 FFmpeg 静态库（进程内 remux，构建方法见其 README）
│   ├── icons/             # 应用图标与 Windows 任务栏缩略按钮图标
│   ├── capabilities/      # 窗口权限
│   └── tauri*.conf.json   # 窗口、打包与平台覆盖配置
├── biuroom/               # 一起听（Syncplay）自建服务端（AGPL-3.0）
│   ├── src/               # Cloudflare Workers + Durable Objects 版
│   ├── local/             # Node 自托管版（复用 src/room.ts，含 Docker 示例）
│   └── README.md          # 两版部署与客户端连接说明
├── docs/                  # 静态页面（GitHub Pages）
│   ├── index.html         # 官网首页（与 master 发布目录保持一致）
│   ├── screenshots/       # 官网首页与分享页引用的截图/图标
│   ├── privacy.html       # 隐私政策
│   └── share.html         # 收藏夹/歌单/房间分享页
├── shared/                # 前后端共享
│   ├── types/             # 全局类型声明（.d.ts）
│   ├── settings/          # 默认设置
│   └── store/index.ts     # Store 名称映射（StoreNameMap）
└── tests/                 # 测试文件
```

## 路径别名

- `@/*` → `./src/*`
- `@shared/*` → `./shared/*`

## 常用命令

```bash
pnpm install          # 安装依赖
pnpm dev              # 启动 Tauri 开发模式（tauri dev）
pnpm build            # 构建 Tauri 安装包（tauri build）
pnpm build:web        # 只构建旧 src/ 前端到 dist/web
pnpm test             # 运行测试 (Vitest)
pnpm knip             # 检查未使用的代码
```

## 代码规范

### TypeScript

- `strict: true`，`verbatimModuleSyntax: true`
- 类型导入使用 `import type {}` 语法
- 全局类型声明放在 `shared/types/*.d.ts`（如 `AppSettings`、`ElectronAPI`）
- 路径别名：`@/` 指向 `src/`，`@shared/` 指向 `shared/`

### React

- 函数组件 + Hooks，无 class 组件
- 样式使用 Tailwind CSS 4 + `twMerge`/`clsx` 合并类名
- 组件目录结构：`src/components/<name>/index.tsx`
- 状态管理统一使用 Zustand + immer

### 状态管理 (Zustand)

项目使用多个独立的 Zustand store：

| Store | 文件 | 职责 |
|-------|------|------|
| `usePlayList` | `src/store/play-list.ts` | 播放器核心：audio 元素、播放控制、播放列表、切歌 |
| `usePlayProgress` | `src/store/play-progress.ts` | 播放进度（currentTime） |
| `useSettings` | `src/store/settings.ts` | 应用设置（持久化到 Tauri 后端 store） |
| `useFullScreenPlayerSettings` | `src/store/full-screen-player-settings.ts` | 全屏播放器显示设置 |

完整 store 清单以 `src/store/` 目录为准：另有 `syncplay`、`token`/`user`、`favorite`、`music-fav`、`bbp-playlist`/`bbp-token`、`kugou-auth`、`external-playlist-import`、`deep-link`、`shortcuts`、`search-history`、`modal/*` 等按域拆分的 store。

### IPC 通信

渲染进程通过 `window.electron.*` 兼容层调用 Rust 后端（Tauri command）：

- 命令注册：`src-tauri/src/lib.rs`（`generate_handler!`）
- 命令封装：`src-tauri/src/commands/*.rs`，业务实现在 `src-tauri/src/services/*.rs`
- 前端适配层：`src/tauri/bridge.ts` 把 `window.electron` 映射到 `invoke(...)` 与 Tauri 事件
- 类型声明：`shared/types/renderer.d.ts` 中的 `ElectronAPI` 接口（沿用旧命名）

### CSS

- 全局动画定义在 `src/app.css`（如 `@keyframes marquee-scroll`）
- 组件级样式使用 Tailwind 工具类
- 主题色变量：`--heroui-primary` 等 HSL 变量
- 毛玻璃风格：`backdrop-blur` + 主题感知背景色

## 核心架构

### 音频播放系统

- **全局单例**: `src/store/play-list.ts` 中 `export const audio = createAudio()` 创建唯一的 `HTMLAudioElement`
- **事件绑定**: `init()` 方法中一次性绑定所有 audio 事件（`ontimeupdate`, `onended`, `onplay`, `onpause` 等）
- **切歌机制**: 通过 Zustand `subscribe` 监听 `playId` 变化，调用 `resetAudioAndPlay(url)` 重置并播放
- **播放模式**: `PlayMode` 枚举（Sequence/Loop/Random/Single），单曲循环使用 `audio.loop = true`
- **进度同步**: `audio.ontimeupdate` → `usePlayProgress.setCurrentTime()` → UI 组件订阅
- **Stall 检测**: `ontimeupdate` 中检测音频末尾卡顿，`ended` 事件未触发时自动兜底切歌

### 歌词系统

- **歌词组件**: `src/components/lyrics/index.tsx`（核心）+ 子组件（字号控制、偏移控制等）
- **歌词获取**: `src/components/lyrics/get-lyrics.ts` 自动搜索 + 缓存
- **逐字歌词**: `src/common/utils/lyric-words.ts` 解析网易云 YRC（明文）与酷狗 KRC（逆向，默认开启、不提供界面开关）；`src/common/utils/ttml.ts` 解析 AMLL TTML（公开数据）；`get-lyrics.ts` 负责增强 LRC（`<mm:ss.mmm>` 词时间）的解析/序列化、翻译对齐，以及行级歌词（含 B 站字幕 / 旧缓存）按歌名用网易 YRC、AMLL、可选酷狗 KRC 升级逐字；主歌词页按 `line.words` 逐字扫光（rAF 直接改 span opacity），无逐字时间时退回整行高亮。酷狗 KRC 设置项 `kugouKrcLyrics` 默认开启（不提供界面开关）；QQ 音乐 QRC 仍不使用
- **假名注音**: 通过 IPC 调用 Rust 后端 lindera 引擎（`src-tauri/src/services/furigana.rs`，词典首次使用时下载）
- **日语检测**: 歌词假名占比 < 15% 时判定为非日语，禁用假名注音开关
- **翻译**: 独立开关，支持字号调节和时间偏移

### Marquee 滚动

- **通用组件**: `src/components/marquee-text/index.tsx` — 溢出检测 + 动态速度 + 无缝循环
- **跑马灯光带**: `src/components/marquee-lights/index.tsx` — 一块 canvas 贴边跑灯带，`renderer.ts` 画、`trail-path.ts` 算走线，BPM 联动 + EMA 平滑
- **迷你播放器**: `src/pages/mini-player/index.tsx` 中有独立的 MarqueeText 实现

### 迷你播放器

- 通过 `BroadcastChannel("play-list-store-sync-channel")` 与主窗口同步状态
- 不直接操作 audio 元素，所有播放控制通过 BroadcastChannel 转发给主窗口

### 桌面歌词

- 窗口：`src-tauri/src/services/windows.rs`，无边框置顶透明窗，默认整体鼠标穿透
- 状态：走独立通道 `BroadcastChannel("desktop-lyrics-sync-channel")`，不与小窗共用，避免同一状态被推送两次
- 归属：主窗口是设置的唯一写入方（多窗口各持一份内存 settings，歌词条直接写盘会互相覆盖）；歌词条只发命令 + 乐观更新本地 UI
- 控制器：`startDesktopLyricsController()`（`src/common/utils/desktop-lyrics.ts`）在主窗口按 `desktopLyricsEnabled/Locked` 驱动窗口创建、销毁与穿透切换
- 译文显示：设置项 `desktopLyricsShowTranslation` 控制歌词条在原文下方显示译文副行（原文保留），歌词条工具栏「译」按钮发 `toggleTranslation` 命令由主窗口统一落盘；译文与主界面共用 `ensureLyricsTranslation`（Web Locks 单飞补翻 + 写回缓存 + `lyricsCacheRefresh` 广播同步）

## 开发注意事项

1. **不要在渲染进程直接访问 Node API** — 通过 `window.electron.*` 兼容层调用 Tauri command
2. **新增 IPC 通道** — 在 `src-tauri/src/commands/` 添加 command 并在 `src-tauri/src/lib.rs` 的 `generate_handler!` 注册，前端在 `src/tauri/bridge.ts` 映射到 `window.electron`，`shared/types/renderer.d.ts` 声明类型
3. **新增设置项** — 在 `shared/types/app-setting.d.ts` 添加字段，`shared/settings/app-settings.ts` 添加默认值，`src/store/settings.ts` 的 `partialize` 中添加持久化
4. **修改 audio 相关逻辑** — 注意 `play-list.ts` 中的模块级变量和 `subscribe` 回调，切歌逻辑由 `playId` 变化驱动
5. **CSS 动画** — 全局 `@keyframes` 定义在 `src/app.css`，组件内联 `style.animation` 引用
6. **Commit 规范** — 使用 conventional commits（`feat:`, `fix:`, `refactor:` 等），husky + commitlint 自动校验
7. **前端入口** — 渲染层入口为 `src/index.tsx`，构建配置统一在 `rsbuild.config.ts`，路径别名只有 `@/*` 与 `@shared/*`。

## 版本发布铁律

- Tauri 版对外版本号使用 `vX.Y.Z`（正式发布）或 `vX.Y.Z-beta.N`（预发布）形式（当前 `v4.0.0`）。
- `package.json` 的 `version` 写合法 semver（当前 `4.0.0`，不带 `v`）；对外显示、README、CHANGELOG 标题与 git tag 使用带 `v` 的 `v4.0.0`。
- Cargo 只接受合法 semver：`src-tauri/Cargo.toml` 与 `src-tauri/Cargo.lock` 写 `4.0.0`，`src-tauri/tauri.conf.json` 写 `4.0.0`（预发布标识保持纯数字）；`src-tauri/src/commands/system.rs` 的 `app_version` 在 Cargo 版本前加 `v` 返回给前端展示（`v4.0.0`）。
- 发版必须同步 `package.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/tauri.conf.json` 与 `CHANGELOG.md` 标题。tag 名与 CHANGELOG 的 `##` 标题逐字符一致。
- 发布流程：版本变更提交并推送，再推送 `vX.Y.Z` tag；由 Tauri Build workflow（推送 `master` 自动触发或手动触发）或本地 `pnpm build` 构建并上传全平台产物。

## 修改记录

本文件不再记录开发日志。开发注意事项见本文件「开发注意事项」章节；修改记录统一维护在 [开发文档.md](./开发文档.md)（按天汇总，日期倒序，同一天内的多项修改逐条列出并附相关提交的短哈希）。新增或修改功能后请更新该文档，不要写回 AGENTS.md。
