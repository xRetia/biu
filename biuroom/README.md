# BiuRoom

Biu 一起听（Syncplay）自建房间服务端，兼容 **Syncplay** 协议（WebSocket 传输），并为 Biu 客户端提供**服务端强制房间密码、角色权限管控、黑名单踢人**等扩展能力。握手返回 `Hello.realversion = "BiuRoom-1.0"` 与 `features.biuRoomAuth = 1`，客户端据此识别进入服务端强管模式；未识别到该标记时（如连接原版官方 Syncplay 服务器）客户端自动降级为客户端约定方案。

同一份房间业务逻辑（`src/room.ts`）提供两种运行方式，按需选择：

| 版本 | 代码位置 | 运行环境 | 适用场景 |
|------|----------|----------|----------|
| **Cloudflare Workers 版** | `src/` + `wrangler.toml` | Cloudflare Workers + Durable Objects | 不想维护服务器，使用 Cloudflare 免费额度即可运行 |
| **Node 自托管版** | `local/` | Node.js 22+（VPS / NAS / 路由器 / 手机 Docker） | 有自己的设备，数据完全本地保存，不受 Cloudflare 额度限制 |

```text
biuroom/
├── src/                  # Cloudflare Workers 版（Workers + Durable Objects）
│   ├── index.ts          # Worker 入口与 WebSocket 桥接
│   ├── room.ts           # 房间业务逻辑（两个版本共用）
│   └── env.ts
├── local/                # Node 自托管版
│   ├── server.ts         # 零依赖 Node WebSocket 服务端
│   ├── cf-shim.ts        # Durable Objects 适配层
│   └── docker-compose.yml
├── wrangler.toml         # Cloudflare Workers 配置
├── package.json          # 两个版本共用的依赖与脚本
└── tsconfig.json
```

> 两个版本共用 `src/room.ts`：Cloudflare 版直接部署；Node 版通过 `local/cf-shim.ts` 模拟 Durable Objects 接口后打包为单文件运行。

## 功能特性

- **协议兼容**：支持 Syncplay 标准 `Hello` / `Set` / `State` / `List` / `Chat` 消息与 Syncplay 客户端通用心跳、ping/pong 延迟计算。客户端需使用 `wss://`（WebSocket）连接。
- **房间密码服务端强制校验**
  - 新版客户端通过 `Hello.biu.passwordHash`（SHA-256）传递密码哈希，不在握手包中出现明文密码；已发布的旧版客户端（3.3.0 / beta.2）通过 `Hello.password` 传递密码，服务端自动转为 SHA-256 哈希比对。
  - 房内有人时严格校验密码，密码错误或缺失直接拒绝连接。
  - 房间无人后保留 30 秒宽限期（支持掉线重连）；超过 30 秒无人在房则销毁房间（清空队列、密码、黑名单等），之后通过旧分享链接加入会提示「房间不存在」。
- **服务器生成分享链接与空房失效**：房间创建时由服务端生成邀请凭证并下发 `shareLink` / `shareDeepLink`（含 `invite` 参数），客户端不再自行拼接分享链接；分享链接不再包含明文房间密码；房主改密会轮换凭证使旧链接失效。
- **空房不存在**：通过分享链接加入时要求房间仍存在（有人或处于空房宽限期），否则服务端返回 `房间不存在`，不再自动创建空房间；表单手动加入仍可创建新房间。
- **权限矩阵（服务端强制）**
  - **房主**：完整权限（控制播放/暂停/进度/切歌、编辑队列、授予/撤销管理员、移交房主、踢人、修改/清除房间密码、移出黑名单）。
  - **管理员**：仅可点歌与编辑播放列表（不能删除当前正在播放的歌曲，索引由服务端自动校正），不可切歌、不可调整播放进度、不可修改密码；只能踢普通成员。
  - **普通成员**：仅能跟随播放与聊天。
- **黑名单踢人**：房主或管理员踢人会将目标昵称写入房间黑名单并立即断开连接，目标无法重进（重连会被拒绝）；仅房主可通过 `unban` 将昵称移出黑名单。黑名单持久化存储在 Durable Object 的 SQLite 中。
- **跨版本角色与房主移交兼容**：支持新版 `Set.biuRoomCmd` 指令与旧版 `[[BIU]]S` 聊天指令桥接，移交房主后新旧客户端房主状态一致收敛。
- **双向成员头像桥**：`profile` 指令与 `[[BIU]]U` 队列资料条目互相转换，新旧版客户端均可看到成员头像，同时不会把资料条目混入正式播放队列。
- **稳定连接设计**
  - 按 `Hello.room.name` 路由到独立的 Durable Object，不同房间完全隔离。
  - WebSocket Hibernation（空闲时 DO 休眠，按需唤醒）+ 连接附件元数据，节省免费套餐额度。
  - 客户端进程级 `instanceId` 重连顶号：同一客户端重连时直接替换未断开的旧连接并复用原昵称与房主身份，避免产生 `昵称_` 幽灵房主。
  - 25 秒无消息心跳超时自动清理半开死连接。
  - 踢人/拒绝时发送 `Error` 后立即 `close()` 并在 250ms 后 `terminate()` 强制断开（`ctx.waitUntil` 保活），避免跨洲关闭握手延迟导致旧客户端卡死在连接状态。

## Cloudflare Workers 版（`src/`）

### 环境要求

- Node.js 22+
- pnpm 10+（或使用 npm）
- 一个 Cloudflare 账号（免费套餐即可，DO 使用 SQLite 存储类）

### 步骤

1. 进入 `biuroom/` 安装依赖：

   ```bash
   cd biuroom
   pnpm install
   ```

2. 登录 Cloudflare：

   ```bash
   npx wrangler login
   ```

3. 编辑 `wrangler.toml`（或创建本地私有配置 `wrangler.deploy.local.toml` 避免把个人配置提交到公开仓库）：
   - 默认未配置 `routes` 时，部署后会得到 `https://biu-room-sync.<你的子域>.workers.dev`，客户端可填 `wss://biu-room-sync.<你的子域>.workers.dev`。
   - 推荐绑定自己的自定义域名（例如 `sync.example.com`），取消 `wrangler.toml` 中 `routes` 的注释并改成你的域名，`wrangler deploy` 会自动创建 DNS 记录和 HTTPS 证书。

4. 部署：

   ```bash
   pnpm run deploy
   # 若使用本地私有配置：
   npx wrangler deploy --config wrangler.deploy.local.toml
   ```

5. 验证部署：

   访问 `https://你的域名/health`，返回 `{"ok":true,"service":"biu-room-sync","v":4}` 即正常。

### 本地开发调试

```bash
pnpm dev
```

本地服务默认监听 `ws://127.0.0.1:8787`。

## Node 自托管版（`local/`，不依赖 Cloudflare）

`local/` 目录提供了一个零依赖的 Node 适配层（手写 RFC6455 WebSocket 服务端 + 模拟 Durable Objects 的 `ctx`/`storage`/`alarm`/`WebSocketPair`），直接复用 `src/room.ts` 的同一份房间业务逻辑，适合在 VPS、NAS、路由器或手机 Docker 等任意能跑 Node 22+ 的设备上自托管，不受 Cloudflare 免费额度限制。

### 打包与运行

在 `biuroom/` 目录执行：

```bash
pnpm install
pnpm build:local          # 生成单文件 local-dist/biuroom.mjs（约 50 KB，零运行时依赖）
node local-dist/biuroom.mjs --port 8799 --data ./data
```

- 健康检查：`GET http://127.0.0.1:8799/health` 返回 `{"ok":true,"service":"biu-room-sync","v":4,"runtime":"node-local"}`。
- WebSocket 地址：`ws://<服务器IP>:8799`；需要 TLS 时可在前面加 Nginx/Caddy 反向代理转 `wss://`。反向代理使用域名时需设置环境变量 `PUBLIC_ORIGIN=wss://你的域名`（或把域名写进 `BIUROOM_ALLOWED_HOSTS`），否则出于防 Host 头投毒考虑，非回环/非 IP 的 Host 会被忽略，分享链接会回退到 `ws://127.0.0.1:<PORT>`。
- 房间状态持久化到 `--data` 指定目录下的 `rooms/<sha256(room)>.json`，重启后密码、黑名单、管理员、播放列表等都会保留。
- 所有房间运行在同一个 Node 进程内，按房间名隔离；适合中小规模自托管，进程内存占用约 50–60 MB。内置基础防护：单 IP 每分钟最多 30 次连接、最多 500 个并发连接、最多 200 个房间（超限时淘汰最久未活跃的空房）。

### Docker 部署

`local/docker-compose.yml` 是现成示例（使用 `node:22-alpine` 镜像），把打包后的 `biuroom.mjs` 和 `docker-compose.yml` 放到同一目录后：

```bash
docker compose up -d
```

也可以在已有 Node 镜像的环境里直接用 `/usr/bin/node biuroom.mjs --port 8799 --data /app/data` 启动，无需额外拉取镜像。

### 客户端连接

在 Biu 客户端「一起听」中选择「自定义服务器」，地址填 `ws://<服务器IP>:8799`（或反向代理后的 `wss://你的域名`），端口填 8799（`ws://` 地址会按主机端口连接），密码填「房间密码」即可。

## 客户端连接方式

在 Biu 客户端的「一起听」设置中：

- **新版 Biu 客户端**：服务器选择「自定义服务器」，地址填 `wss://你的域名`（如 `wss://sync.example.com`）或 Node 版的 `ws://<服务器IP>:8799`，端口对应填 `443` / `8799`；只填「**房间密码**」框。首个带密码进入空房间的用户会成为房主并设定房间密码。房间内可通过「分享房间」获取由服务器生成的分享链接（`shareLink` / `shareDeepLink`）；房间无人超过 30 秒后清空播放列表并释放房主/管理员角色，但保留房间密码、黑名单与邀请凭证，旧链接仍可重新进入；房主修改或取消密码会轮换邀请凭证。
- **已发布旧版客户端（3.3.0 / beta.2）**：旧版只有一个密码框（`Hello.password`），在自定义服务器里填同一个房间密码即可进入同一房间；服务端会把该密码当作房间密码校验。
- **官方 Syncplay 服务器（如 `syncplay.pl`）**：不支持 `biuRoomAuth`，新版客户端会自动降级为派生房名隔离与客户端房主约定的兼容方案（此时修改密码、踢人、黑名单等功能不可用，客户端会提示「兼容模式功能缺失」）。

## 许可证

本项目采用 **GNU Affero General Public License v3.0 only（AGPL-3.0-only）** 开源，全文见 [LICENSE](./LICENSE)。

根据 AGPL-3.0 第 13 条：如果你修改了本项目源码并将其部署为对外提供服务的网络服务，你**必须向该网络服务的所有使用者提供修改后完整对应源代码的获取方式**。

Syncplay 协议参考自官方项目 [Syncplay/syncplay](https://github.com/Syncplay/syncplay)（Apache License 2.0）。本项目为独立实现的兼容服务端，与官方 Syncplay 项目无隶属关系。
