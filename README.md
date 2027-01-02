<h1 align="center">Biu 音乐播放器</h1>
<p align="center">
  <img src="./screenshots/logo.svg" alt="Biu logo" width="120" />
</p>
<p align="center">
  基于哔哩哔哩（B 站）公开接口的跨平台桌面音乐播放器 🎧🎶
</p>
<p align="center">
  非官方项目，与哔哩哔哩无任何官方关联或背书
</p>
<p align="center">
  <a href="https://github.com/biumusic/biumusic/releases">
    <img src="https://badgen.net/github/tag/biumusic/biumusic?label=最新版本&color=blueviolet" alt="Latest Version" />
  </a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-PolyForm%20Noncommercial%201.0.0-orange.svg" alt="License" /></a>
</p>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./screenshots/home.png" alt="首页推荐" width="100%" />
    </td>
    <td width="50%" align="center">
      <img src="./screenshots/search.png" alt="搜索" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./screenshots/player.png" alt="播放器与歌词" width="100%" />
    </td>
    <td width="50%" align="center">
      <img src="./screenshots/player-comment.png" alt="评论面板" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./screenshots/fullscreen.png" alt="全屏歌词" width="100%" />
    </td>
    <td width="50%" align="center">
      <img src="./screenshots/bbp-favorite.png" alt="BBPlayer 共享歌单" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./screenshots/download.png" alt="下载管理" width="100%" />
    </td>
    <td width="50%" align="center">
      <img src="./screenshots/space.png" alt="个人空间" width="100%" />
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="./screenshots/miniplayer.png" alt="迷你播放器" width="100%" />
      <br />
      <sub>迷你播放器</sub>
    </td>
    <td width="50%" align="left">
      <h4>迷你播放器功能</h4>
      <ul>
        <li>🎵 <b>动态歌词</b>：实时显示当前歌词行，文字溢出时自动滚动</li>
        <li>🏷️ <b>悬停显示歌名</b>：鼠标放在上一曲 / 播放暂停 / 下一曲按钮上时，切换显示「歌名 - 歌手」</li>
        <li>🪟 <b>Win11 亚克力毛玻璃</b>：Windows 11 系统级 Acrylic 背景模糊，半透明质感</li>
      </ul>
    </td>
  </tr>
</table>

---

## ✨ 特色功能

### 🌟 亮点功能

- **かな 日文歌词假名标注**：日文歌词自动标注假名注音（振假名），支持开关切换，方便学唱与阅读
- **🌐 歌词翻译可调**：歌词翻译支持开关、字体大小调节、时间偏移微调，满足不同阅读习惯
- **🔍 歌词自动搜索优化**：智能匹配歌词来源，自动搜索准确率与命中率大幅提升，减少手动查找
- **🪟 UI 重构与毛玻璃特效**：全新布局设计，全局毛玻璃（Glassmorphism）风格，侧边栏、播放列表、右键菜单、弹窗面板均采用主题感知毛玻璃背景
- **💬 评论查看**：全屏播放器内直接浏览 B 站评论，支持楼中楼展开、图片点击放大、表情显示，还可一键跳转 B 站
- **📱 BBPlayer 收藏夹兼容**：支持创建 BBPlayer 共享歌单，与手机端 BBPlayer 收藏夹双向兼容，云端同步
- **🪧 桌面歌词**：独立置顶透明窗，压在任意桌面上都清晰；默认整体鼠标穿透不挡点击，指针落到歌词上才浮出控制工具条（锁定、字号、上一曲/播放/下一曲、关闭）；可选单行或双行，未唱与已唱分色，已唱部分逐帧推进，长句自动滚动、两端渐隐不出硬边
- **🌈 边缘七彩灯带**：窗口外沿一条贴边的跑灯光带，随节拍呼吸，可开关
- **🎧 一起听（Syncplay）**：和好友进入同一房间同步听歌，房主控制播放与切歌，支持管理员、点歌权限、房间分享链接和后台心跳保活

### 🎧 一起听（Syncplay）

- 🌐 基于 Syncplay 协议接入房间，内置两个服务器（均支持服务端强制房间密码、房主/管理员权限与踢人黑名单）：
  - **官方服**：`wss://biumusic.xyz`（Cloudflare Workers + Durable Objects，默认线路）
  - **备用服务器**：`wss://frp.biumusic.xyz`（Cloudflare Tunnel → 手机本地 BiuRoom Node 服务）
- 👑 **房主权威同步**：房主控制播放/暂停、拖动进度、选歌与切歌，房客跟随房主播放；房主不会被房客的本地进度拉回
- 🛡️ **房主 / 管理员权限**：房主可设置最多 3 名管理员、移交房主，并可配置点歌权限（所有人 / 仅管理员 / 仅房主）；管理员可点歌、编辑播放列表并踢出普通成员，切歌、播放/暂停、进度、播放模式与倍速由房主控制
- 🎵 队列与设置同步：房间共享播放列表、当前曲目、播放模式与倍速同步到所有成员；房客的软件播放列表进入房间时临时跟随房主，退出房间后自动恢复
- 👤 成员资料：默认使用 B 站昵称与头像，房间内展示成员列表、房主/管理员标识与聊天
- 🔗 房间分享：支持生成房间分享链接与 `biu://room?...` 深链邀请，好友确认后直接加入房间
- 📡 断线重连与后台保活：自动重连、Rust 侧后台心跳，窗口最小化或被遮挡时不易被服务器踢出；成员列表自动刷新
- 🎨 房间内不可分享的本地曲目会被自动过滤，超出服务器字符上限的队列会按上限裁剪并提示
- 🛠️ **自建服务端 [BiuRoom](./biuroom)**：同时提供 Cloudflare Workers 版（`biuroom/src/`）与 Node 自托管版（`biuroom/local/`），支持服务端强制房间密码、房主/管理员权限、踢人黑名单与旧版客户端兼容，部署见 [biuroom/README.md](./biuroom/README.md)

### 账号与登录
- 🔐 支持密码登录、短信登录，全局接入极验风控校验
- 📋 登录后可获取收藏夹、稍后再看、历史记录、用户动态等信息
- 👍 支持点赞按钮和一键三连功能

### 音频播放
- 🎧 高品质音频播放，优先拉取更高码率音频流（如无损 Flac，192K/Hi-Res）
- 🎵 支持音频质量偏好设置
- 📊 音频频谱波形可视化显示
- ♻️ 完善自动播放与优化自动搜索歌词逻辑，智能匹配准确率大幅提升
- 🔇 默认支持鼠标滚轮调整音量

### 下载功能
- 🔥 支持视频文件以及提取视频中的音频下载
- 📁 支持收藏夹视频批量下载
- ✂️ 下载功能支持断点续传
- 🎬 内置精简版 ffmpeg（编译时嵌入可执行文件，无需单独文件），无需额外安装即可提取音频；同时支持自定义 ffmpeg 系统路径设置

### 歌词功能
- 📜 全屏播放器歌词显示，逐行聚焦滚动，当前播放行高亮放大
- かな 日文歌词假名标注（振假名），支持开关切换，方便学唱
- 🌐 歌词翻译支持开关、字体大小调节、时间偏移微调
- 🔤 深色毛玻璃歌词面板风格，沉浸式阅读体验
- 🔍 歌词自动搜索优化，智能匹配准确率大幅提升
- 🔁 歌词偏移与假名注音多端同步：主界面调整的时间偏移、注音开关同时作用于迷你播放器与桌面歌词，日文歌的注音在桌面歌词里一起显示、跟着已唱部分换色

### 播放器界面
- 🖥️ 全屏播放组件，全新布局设计，左右分栏（封面+歌词），沉浸式体验
- 🎛️ 全屏播放器样式设置面板（Modal 居中弹窗，分区布局，深色毛玻璃胶囊风格），右上角带独立关闭按钮
- 📑 播放列表与分集列表改用整行右键菜单（移除三点按钮），支持播放列表内搜索
- 📜 文本无缝滚动（Marquee）：正在播放项常驻滚动，其余项 hover 滚动；播放栏标题常驻滚动
- 📂 播放栏折叠功能：折叠/展开改为水平拉伸弹回动画，不影响播放进度
- 🍃 迷你播放器模式，占用系统资源少，同时保留主窗口功能
  - 🎵 动态歌词：迷你窗口实时显示当前歌词行，溢出文字自动滚动
  - 🏷️ 悬停显示歌名：鼠标放在上一曲/播放暂停/下一曲按钮上时，切换显示「歌名 - 歌手」
  - 🪟 Win11 亚克力毛玻璃：Windows 11 系统级 Acrylic 背景模糊，半透明质感
  - 🎛️ 底板三态：系统亚克力 / 纯色浅 / 纯色深，在设置里切换，非 Windows 走透明窗 + CSS 质感
  - 🌈 边缘七彩灯带贴着胶囊外沿跑，随节拍呼吸，可开关
- 📻 私人 FM 功能

### UI / 视觉体验
- 🪟 全局毛玻璃（Glassmorphism）风格：全新布局重构，侧边栏、播放列表、右键菜单、弹窗面板、搜索下拉、播放控制栏等均采用主题感知毛玻璃背景，深色模式下采用深色胶囊风格
- 🎨 UI 精细调校：间距/对齐/配色精确到像素，三色高亮主题色（#F56EE2 / #2C95FF / #01E3F8），控件 hover/active 状态统一处理
- 🌓 内置浅色和深色主题，支持跟随系统，可自定义部分主题样式
- 📋 支持 compact 紧凑模式 UI，优化页面列表显示
- ⬆️ 返回顶部按钮：毛玻璃 + 出场动画，全局可用
- 🪧 播放列表：主界面与全屏播放器均采用毛玻璃背景 + 正在播放绿色强调色
- 📐 avatar 尺寸自适应
- 🖼️ 全屏播放器背景虚化改用封面图一次性预糊好的小图，不再每帧跑高斯模糊
- 🌈 边缘灯带由一块 canvas 绘制（预糊贴图 + 相加混合），暂停、隐藏窗口或系统「减少动态效果」时自动停帧

### 侧边栏与收藏夹
- 🗂️ 侧边菜单支持拖拽排序、可折叠收缩，宽度支持拖拽修改
- 📁 收藏夹支持分组折叠、右键菜单、封面图设置、批量播放全部、分享收藏夹链接与通过链接添加收藏夹；分享链接打开后可唤起 Biu 并在弹窗中确认导入，未安装客户端时自动跳转下载页
- 🗂️ 收藏侧边栏专门优化，分组标题换行修复
- 📱 BBPlayer 共享歌单：支持创建 BBPlayer 共享歌单，与手机端 BBPlayer 收藏夹双向兼容，云端同步共享

### 内容浏览
- 🎵 每日推荐音乐，支持音乐/鬼畜分区显示
- 📰 顶部动态页面，补充动态更新提示
- 🎥 查看视频动态功能，分集视频支持搜索
- 👤 个人中心与资料页，歌手资料页
- 💿 本地音乐页面

### 系统集成
- ⌨️ 系统全局快捷键功能，支持快捷键控制播放
- 🔔 系统托盘与最小化隐藏，便捷控制播放
- 🍎 macOS 保留系统红绿灯窗口控制（关闭/最小化/最大化）
- 🌐 代理设置功能
- ♻️ 安装包支持自动检测更新，可手动检查更新
- 🛡️ 错误边界与反馈机制
- 🪧 桌面歌词独立设置页：开关、窗口锁定、行数、字体字号、未唱/已唱颜色与一行最大宽度都能调，窗口位置记忆

## 下载和使用

- 下载页面：[GitHub Releases](https://github.com/biumusic/biumusic/releases/latest)
- 当前版本：`v4.0.0`
- Biu 的 Tauri 2 版本由 Tauri Build workflow 构建各平台产物（推送 `master` 自动触发）：

| 平台 | 产物 |
|------|------|
| Windows | NSIS 安装包（`*.exe`） |
| macOS | DMG / `.app` |
| Linux | DEB / RPM / AppImage |

- 使用注意
  - 部分音频清晰度与解析可能需要登录或大会员权限。
  - 请遵循 Bilibili 使用条款，合理合规使用。

## 📄 许可证
本项目以 PolyForm Noncommercial License 1.0.0（非商业许可）发布，禁止任何商业用途。详情参见 [`LICENSE`](LICENSE)（SPDX：`PolyForm-Noncommercial-1.0.0`）。

## 🔐 隐私政策
本软件不主动上传你的设置、播放记录与登录凭证，相关数据仅保存在本机；登录、歌词搜索、机器翻译、一起听等在线功能会向对应第三方平台发送实现功能所必需的请求。完整说明见 [隐私政策](https://www.biumusic.xyz/privacy.html)。

---

如果你喜欢这个项目，欢迎 ⭐️ Star 支持！也欢迎提出 Issue 交流与反馈 🙌

## 🙏 鸣谢
- 特别感谢 [SocialSisterYi/bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect) 对哔哩哔哩 API 的长期收集与整理，为本项目相关接口的使用提供了重要参考。
- 特别感谢 [nya-owo/cloudy](https://github.com/nya-owo/cloudy) 提供的灵感支持，本项目的逐字歌词等功能参考了它的实现思路。
- 感谢上游项目 [wood3n/biu](https://github.com/wood3n/biu)，本项目在其基础上继续开发。
- 感谢 [LengxiQwQ/playlistout](https://github.com/LengxiQwQ/playlistout) 提供外部歌单接口支持。
- 在引用与使用相关资料时，我们遵循其许可条款（`CC-BY-NC 4.0`），仅用于学习与研究，不涉及任何商业用途。

## 📦 第三方组件与许可
- [biuroom](./biuroom)：一起听服务端组件，采用 GNU Affero General Public License v3.0（AGPL-3.0），详见 [`biuroom/LICENSE`](./biuroom/LICENSE)。
- [FFmpeg](https://ffmpeg.org/)：LGPL 2.1+（未启用 GPL 组件），以静态库形式链接进应用；构建方式与许可证见 [`src-tauri/resources/ffmpeg-libs/README.md`](./src-tauri/resources/ffmpeg-libs/README.md)。
- [Tauri](https://tauri.app/)（Apache-2.0 / MIT）、[React](https://react.dev/)（MIT）、[HeroUI](https://www.heroui.com/)（MIT）、[framer-motion](https://motion.dev/)（MIT）、[Remix Icon](https://remixicon.com/)（Apache-2.0）、[moment](https://momentjs.com/)（MIT）等前端与桌面框架依赖，均为宽松许可。
- [symphonia](https://github.com/pdeljanov/Symphonia)（MPL-2.0）、[rodio](https://github.com/RustAudio/rodio)（MIT/Apache-2.0）、[rusqlite](https://github.com/rusqlite/rusqlite)（MIT）、[lindera](https://github.com/lindera/lindera)（MIT，词典为 NAIST IPADIC 宽松许可）等 Rust 依赖，均为宽松许可。
- [SocialSisterYi/bilibili-API-collect](https://github.com/SocialSisterYi/bilibili-API-collect)：接口资料采用 CC-BY-NC 4.0 许可，仅用于学习与研究。
- 本项目自身代码采用 [PolyForm Noncommercial License 1.0.0](./LICENSE)。

## ⚖️ 法律声明与使用限制
- 本项目仅供学习与研究使用，禁止任何形式的商业用途（包括但不限于销售、收费服务、广告变现、商业集成等）。
- 本项目与 Bilibili 无任何官方关联或背书，不使用其商标与标识；涉及的名称与商标归其权利人所有。
- 数据来源于用户调用的公开接口与个人账户授权；使用时需遵守 Bilibili 的《用户协议》《社区规则》及相关法律法规。
- 禁止绕过登录/会员权限、DRM/加密措施，或进行批量爬取、恶意抓取等违反平台规则的行为。
- 本地数据与第三方请求的处理方式详见 [隐私政策](https://www.biumusic.xyz/privacy.html)。
- 如需商业授权或调整许可，请联系作者；如涉及权利或合规问题，请通过 Issues 反馈以便及时处理。
---

## 🐛 提交 Bug 与需求
欢迎通过 [GitHub Issues](https://github.com/biumusic/biumusic/issues) 反馈问题或提出建议。**AI 会自动接单处理提交的问题，如有修复内容，将在每周的大版本中发布。** 为帮助 AI 快速定位与解决，请按以下方式正确提交：

### 提交 Bug
使用「🐛 Bug 反馈」模板，并按要求填写：

1. **应用版本**：填写当前使用的版本号（如 `v1.0.0`），可在「设置 → 关于」中查看。
2. **操作系统**：选择正确的系统（Windows 10/11、macOS、Linux）。
3. **问题描述**：按以下要点描述：
   - **现象**：出现了什么异常？
   - **预期**：您期望的正确行为是什么？
   - **复现步骤**：从打开应用到出现问题的完整操作步骤。
   - **环境**：操作系统版本、设备型号（如有）。
4. **日志与截图**：上传截图、屏幕录制或日志文件。
   > 注意：请勿上传包含密码、Token 等敏感信息的日志。

### 提需求
使用「✨ 提需求」模板，并按要求填写：

1. **功能是什么**：您希望添加什么功能？
2. **解决什么问题**：这个功能能解决您的什么痛点？
3. **期望行为**：理想情况下它应该如何工作？
4. **替代方案**：您是否尝试过其他方式解决？（可选）

> 提交前请先搜索现有 Issues，避免重复提交。描述越详细，越容易被快速评估与处理。

---

## 🤝 贡献指南
非常欢迎社区贡献！你可以按以下流程参与：

1. Fork 本仓库并创建分支：`feature/your-feature` / `fix/your-fix`
2. 开发并通过本地构建与基本自测（如：`pnpm dev`、`pnpm build:web`）
3. 提交 PR，详述改动点与影响范围
4. 通过 CI 的构建与审查后合入主分支

建议：
- 使用 ESLint/Prettier 保持代码风格一致（ESLint/Prettier 已配置）
- 提交信息简洁规范（推荐使用 `feat: ...`、`fix: ...` 等约定式格式）
- PR 中附上必要的截图或说明

### 依赖归属与安装

本项目将渲染层依赖放在 `devDependencies`，运行时依赖放在 `dependencies`（`@tauri-apps/api`、`es-toolkit`）。拉取依赖变更后请执行**完整安装**：

```bash
pnpm install
```

安装后确认生产依赖恰好为 2 个：

```bash
pnpm list --prod --depth=0
# 或运行仓库内的断言脚本
node scripts/check-prod-deps.mjs
```

如果数量不是 2 个，请检查 `package.json` 的依赖归属和 `pnpm-lock.yaml` 是否同步。

## ♥️ Contributors

<a href="https://github.com/biumusic/biumusic/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=biumusic/biumusic" />
</a>

## 🌟 Star History

[![Star History Chart](https://api.star-history.com/svg?repos=biumusic/biumusic&type=date&legend=top-left)](https://www.star-history.com/#biumusic/biumusic&type=date&legend=top-left)

> AI生成
