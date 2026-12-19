# Biu 前端（重构版）

本目录是 Biu 音乐播放器全新编写的前端渲染层，所有组件、页面、状态管理与网络请求代码均独立实现，不引用旧 `src/` 目录中的任何前端代码。

## 许可

- 本目录下的前端源码以 **GNU General Public License v3.0 or later（GPL-3.0-or-later）** 授权，全文见 [LICENSE](./LICENSE)。
- 项目其余部分（`electron/` 主进程、`shared/` 共享类型、`plugins/` 构建插件等）仍沿用原项目的 **PolyForm Noncommercial 1.0.0** 许可，不属于本目录 GPL 授权的范围。
- 分发包含前后端的完整应用时，需要同时满足上述两份许可的要求。

## 技术栈

React 19、TypeScript、Rsbuild、Tailwind CSS 4、Zustand、axios、React Router 7、@remixicon/react。

## 目录结构

```
frontend/
├── index.html
├── LICENSE
└── src/
    ├── main.tsx            # 入口：加载设置后挂载应用
    ├── app.tsx             # 路由、主题、快捷键与窗口命令订阅
    ├── styles.css          # Tailwind 入口与主题变量
    ├── api/                # B 站接口层（axios、WBI 签名、类型）
    ├── store/              # Zustand 状态（设置、播放器、提示）
    ├── lib/                # 工具函数、主题应用、Electron 桥接
    ├── components/         # 通用组件（标题栏、侧栏、播放栏、队列等）
    ├── layout/             # 应用外壳
    └── pages/              # 发现、搜索、设置等页面
```

## 与主进程的接口

前端通过 `window.electron`（`electron/preload.ts`）与主进程通信，设置读写使用 `shared/store` 中的 `StoreNameMap.AppSettings`，与现有后端保持兼容。

## 当前阶段已实现

- 应用外壳：自定义标题栏、侧边栏导航、底部播放栏、队列抽屉
- 播放核心：单例 Audio、队列、播放模式、进度/音量/倍速、音质选择与 CDN 回退、队列持久化、系统媒体会话
- 发现页：B 站音乐分区推荐（WBI 签名）
- 搜索页：视频搜索、分页、搜索历史
- 设置页：主题、主题色、圆角、字体、音质、播放上报开关、更新检查入口

## 后续阶段

歌词与桌面歌词、迷你播放器、登录与用户中心、收藏/历史/稍后再看、动态、下载管理、本地音乐、完整快捷键设置与播放心跳上报。

## 构建

前端入口由根目录 `rsbuild.config.ts` 的 `html.template` 指向 `./frontend/index.html`，类型别名 `@app/*` 指向 `./frontend/src/*`。
