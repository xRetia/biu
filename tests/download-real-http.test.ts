import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let rootDir = "";
const convertMock = vi.fn(async ({ audioTempPath, outputPath }: { audioTempPath: string; outputPath: string }) => {
  fs.copyFileSync(audioTempPath, outputPath);
  return outputPath;
});

vi.mock("electron", () => ({
  app: { getPath: () => rootDir || os.tmpdir() },
}));
vi.mock("electron-is-dev", () => ({ default: true }));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../electron/store", () => ({
  appSettingsStore: { get: () => rootDir },
}));
vi.mock("../electron/ipc/download/ffmpeg-processor", () => ({
  convert: (args: { audioTempPath: string; outputPath: string }) => convertMock(args),
}));
vi.mock("../electron/ipc/api/dash-url", () => ({ getDashurl: vi.fn() }));
vi.mock("../electron/ipc/api/audio-stream-url", () => ({ getAudioWebStreamUrl: vi.fn() }));

import { DownloadCore } from "../electron/ipc/download/download-core";

interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

async function startFileServer(options: {
  body: Buffer;
  ignoreRangeForChunks?: boolean;
  throttleChunkMs?: number;
}): Promise<RunningServer & { stats: { chunkResponses: number; chunkBytesSent: number } }> {
  const { body, ignoreRangeForChunks = false, throttleChunkMs } = options;
  const stats = { chunkResponses: 0, chunkBytesSent: 0 };

  const server = http.createServer((req, res) => {
    const range = req.headers.range;
    if (range === "bytes=0-0") {
      res.writeHead(206, {
        "Content-Range": `bytes 0-0/${body.length}`,
        "Content-Length": "1",
      });
      res.end(body.subarray(0, 1));
      return;
    }

    if (ignoreRangeForChunks || !range) {
      stats.chunkResponses += 1;
      res.writeHead(200, { "Content-Length": String(body.length) });
      res.on("close", () => {
        // close 时统计已交给 socket 的字节，仅作诊断；主要断言请求次数
      });
      res.end(body);
      stats.chunkBytesSent += body.length;
      return;
    }

    const match = /bytes=(\d+)-(\d+)/.exec(range);
    if (!match) {
      res.writeHead(416);
      res.end();
      return;
    }
    const start = Number(match[1]);
    const end = Math.min(Number(match[2]), body.length - 1);
    const slice = body.subarray(start, end + 1);
    stats.chunkResponses += 1;
    res.writeHead(206, {
      "Content-Range": `bytes ${start}-${end}/${body.length}`,
      "Content-Length": String(slice.length),
    });

    if (!throttleChunkMs) {
      res.end(slice);
      stats.chunkBytesSent += slice.length;
      return;
    }

    let offset = 0;
    const step = 256 * 1024;
    const sendNext = () => {
      if (res.destroyed) return;
      const next = slice.subarray(offset, offset + step);
      offset += next.length;
      stats.chunkBytesSent += next.length;
      if (next.length) {
        res.write(next, () => {
          if (offset < slice.length) setTimeout(sendNext, throttleChunkMs);
          else res.end();
        });
      } else {
        res.end();
      }
    };
    sendNext();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("http server bind failed");

  return {
    port: address.port,
    stats,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

describe("真实 HTTP 流下的 DownloadCore 下载合并与续传", () => {
  let fileBody: Buffer;
  let servers: RunningServer[];
  const activeCores: DownloadCore[] = [];

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "biu-http-e2e-"));
    // 略超 10MB 单分块上限，覆盖多分块 + 尾块边界
    fileBody = Buffer.alloc(10 * 1024 * 1024 + 54321);
    for (let i = 0; i < fileBody.length; i += 4096) {
      crypto.randomFillSync(fileBody, i, Math.min(4096, fileBody.length - i));
    }
    servers = [];
    convertMock.mockClear();
  });

  afterEach(async () => {
    for (const core of activeCores) {
      core.chunkQueue?.clear();
      await core.cancel();
    }
    activeCores.length = 0;
    for (const server of servers) await server.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  function createCore(url: string): { core: DownloadCore; controller: AbortController } {
    const controller = new AbortController();
    const core = new DownloadCore({
      id: `task-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title: "e2e-audio",
      outputFileType: "audio",
      audioUrl: url,
      audioCodecs: "mp4a",
      totalBytes: fileBody.length,
      abortSignal: controller.signal,
    } as never);
    activeCores.push(core);
    return { core, controller };
  }

  it("正常 206 分块下载零重下（响应字节恰好等于文件大小）且合并产物字节完全一致", async () => {
    const server = await startFileServer({ body: fileBody });
    servers.push(server);
    const { core } = createCore(`http://127.0.0.1:${server.port}/audio.m4s`);

    await core.start();

    expect(core.error).toBeUndefined();
    expect(core.status).toBe("completed");
    expect(convertMock).toHaveBeenCalledTimes(1);
    const saved = fs.readFileSync(core.savePath!);
    expect(saved.length).toBe(fileBody.length);
    expect(crypto.createHash("sha256").update(saved).digest("hex")).toBe(
      crypto.createHash("sha256").update(fileBody).digest("hex"),
    );
    expect(core.downloadedBytes).toBe(fileBody.length);
    expect(server.stats.chunkResponses).toBe(2);
    expect(server.stats.chunkBytesSent).toBe(fileBody.length);
  }, 30000);

  it("服务器忽略 Range 返回 200 时只重下一次并阻止合并损坏文件", async () => {
    const server = await startFileServer({ body: fileBody, ignoreRangeForChunks: true });
    servers.push(server);
    const { core } = createCore(`http://127.0.0.1:${server.port}/audio.m4s`);

    await core.start();

    expect(core.status).toBe("failed");
    expect(core.error).toContain("分块大小异常");
    expect(convertMock).not.toHaveBeenCalled();
    expect(core.savePath).toBeFalsy();
    expect(server.stats.chunkResponses).toBe(4);
  }, 30000);

  it("下载中途暂停中止流后恢复续传，最终合并文件字节与源一致且总字节数不虚增", async () => {
    const server = await startFileServer({ body: fileBody, throttleChunkMs: 10 });
    servers.push(server);
    const { core, controller } = createCore(`http://127.0.0.1:${server.port}/audio.m4s`);

    const firstRun = core.start();
    const startAt = Date.now();
    while (core.downloadedBytes < 300 * 1024) {
      if (Date.now() - startAt > 5000) throw new Error("download did not progress");
      await new Promise(resolve => setTimeout(resolve, 15));
    }

    controller.abort();
    core.pause();
    await firstRun;
    expect(core.status).toBe("downloadPaused");

    const controller2 = new AbortController();
    core.abortSignal = controller2.signal;
    await core.resume();

    expect(core.error).toBeUndefined();
    expect(core.status).toBe("completed");
    expect(convertMock).toHaveBeenCalledTimes(1);
    const saved = fs.readFileSync(core.savePath!);
    expect(saved.length).toBe(fileBody.length);
    expect(saved.equals(fileBody)).toBe(true);
    expect(core.downloadedBytes).toBe(fileBody.length);
  }, 45000);
});
