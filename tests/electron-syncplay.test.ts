import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sent: Array<{ channel: string; payload: string }> = [];
  return { handlers, sent };
});

vi.mock("electron", () => ({
  app: { setAsDefaultProtocolClient: () => {} },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => unknown) => {
      mocks.handlers.set(channel, handler);
    },
  },
}));

import { destroySyncplay, registerSyncplayHandlers } from "../electron/ipc/syncplay";

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

function setupHandlers() {
  registerSyncplayHandlers({
    getMainWindow: () =>
      ({
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: string) => mocks.sent.push({ channel, payload }),
        },
      }) as never,
  });
}

function invoke(channel: string, ...args: unknown[]) {
  const handler = mocks.handlers.get(channel);
  if (!handler) throw new Error(`未注册 IPC 处理器: ${channel}`);
  return Promise.resolve().then(() => handler({}, ...args));
}

async function listen(onSocket: (socket: net.Socket) => void) {
  const server = net.createServer(socket => {
    sockets.push(socket);
    onSocket(socket);
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as net.AddressInfo;
  return address.port;
}

function readLines(socket: net.Socket) {
  const lines: string[] = [];
  let buffer = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf("\n");
      if (index === -1) break;
      const line = buffer.slice(0, index).replace(/\r$/, "");
      buffer = buffer.slice(index + 1);
      if (line) lines.push(line);
    }
  });
  return lines;
}

afterEach(async () => {
  destroySyncplay();
  for (const socket of sockets) socket.destroy();
  sockets.length = 0;
  await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
  servers.length = 0;
  mocks.sent.length = 0;
});

describe("Electron 一起听 TCP 桥", () => {
  it("转发服务端消息（含跨分片中文），发送协议行，主动断开不发 closed", async () => {
    const received: string[] = [];
    const hello = '{"Hello":{"motd":"一起听房间"}}';
    const port = await listen(socket => {
      const lines = readLines(socket);
      socket.on("data", () => {
        for (const line of lines) {
          if (!received.includes(line)) received.push(line);
        }
      });
      // 模拟 TCP 分片把 UTF-8 中文字符拆开
      const bytes = Buffer.from(`${hello}\r\n`, "utf8");
      const split = bytes.indexOf(Buffer.from("一起", "utf8")) + 1;
      socket.write(bytes.subarray(0, split));
      setTimeout(() => socket.write(bytes.subarray(split)), 10);
    });

    setupHandlers();
    await invoke("syncplay:connect", "127.0.0.1", port);
    await vi.waitFor(() => {
      expect(mocks.sent).toContainEqual({ channel: "syncplay:message", payload: hello });
    });

    const outgoing = '{"Set":{"file":{"name":"biu://3/YQ#歌"}}}';
    await invoke("syncplay:send", outgoing);
    await vi.waitFor(() => expect(received).toContain(outgoing));
    await expect(invoke("syncplay:send", "bad\nline")).rejects.toThrow("消息不能包含换行");

    await invoke("syncplay:disconnect");
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(mocks.sent.filter(item => item.channel === "syncplay:closed")).toHaveLength(0);
  });

  it("服务端断开时推送 closed 事件", async () => {
    const port = await listen(() => {});
    setupHandlers();
    await invoke("syncplay:connect", "127.0.0.1", port);
    await vi.waitFor(() => expect(sockets.length).toBe(1));
    sockets[0].destroy();
    await vi.waitFor(() => {
      expect(mocks.sent).toContainEqual({ channel: "syncplay:closed", payload: "连接已断开" });
    });
  });

  it("校验参数与连接状态", async () => {
    setupHandlers();
    await expect(invoke("syncplay:connect", "  ", 8999)).rejects.toThrow("服务器地址不能为空");
    await expect(invoke("syncplay:connect", "127.0.0.1", 0)).rejects.toThrow("端口不合法");
    await expect(invoke("syncplay:send", "{}")).rejects.toThrow("尚未连接服务器");

    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await expect(invoke("syncplay:connect", "127.0.0.1", port)).rejects.toThrow("连接服务器失败");
  });
});
