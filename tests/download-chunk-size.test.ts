import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { getPath: () => path.join(os.tmpdir(), "biu-download-test") },
}));
vi.mock("electron-is-dev", () => ({ default: true }));
vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../electron/store", () => ({
  appSettingsStore: { get: () => undefined },
}));
vi.mock("../electron/ipc/download/ffmpeg-processor", () => ({ convert: vi.fn() }));
vi.mock("../electron/ipc/api/dash-url", () => ({ getDashurl: vi.fn() }));
vi.mock("../electron/ipc/api/audio-stream-url", () => ({ getAudioWebStreamUrl: vi.fn() }));

import { DownloadCore } from "../electron/ipc/download/download-core";

describe("下载分块大小校验与忽略 Range 防护", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "biu-chunk-test-"));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  function createCore(): DownloadCore {
    const core = new DownloadCore({ id: "t1", title: "test" } as never);
    core.tempDir = tempDir;
    core.chunks = [{ type: "audio", name: "audio.part1", start: 0, end: 199, done: false } as never];
    return core;
  }

  interface ChunkInternals {
    processDownload: (arg: { destPath: string; offset?: number }) => Promise<void>;
    downloadChunk: (arg: {
      type: "audio";
      name: string;
      start: number;
      end: number;
      destPath: string;
      offset: number;
    }) => Promise<void>;
  }

  it("首次续传写入大小异常时自动删除并从头重下完整分块，且不重复累计原续传进度", async () => {
    const core = createCore();
    const internal = core as unknown as ChunkInternals;
    const destPath = path.join(tempDir, "audio.part1");
    core.downloadedBytes = 100;
    fs.writeFileSync(destPath, Buffer.alloc(100, 0));
    const processSpy = vi
      .spyOn(internal, "processDownload")
      .mockImplementationOnce(async ({ destPath: dest }) => {
        fs.appendFileSync(dest, Buffer.alloc(500, 1));
        core.downloadedBytes += 500;
      })
      .mockImplementationOnce(async ({ destPath: dest }) => {
        fs.writeFileSync(dest, Buffer.alloc(200, 2));
        core.downloadedBytes += 200;
      });

    await internal.downloadChunk({
      type: "audio",
      name: "audio.part1",
      start: 0,
      end: 199,
      destPath,
      offset: 100,
    });

    expect(processSpy).toHaveBeenCalledTimes(2);
    expect(processSpy.mock.calls[1][0]).toMatchObject({ offset: 0 });
    expect(fs.statSync(destPath).size).toBe(200);
    expect(core.downloadedBytes).toBe(200);
    expect(core.chunks[0].done).toBe(true);
  });

  it("重下后大小仍不符时抛出错误且不标记完成（不进入合并）", async () => {
    const core = createCore();
    const internal = core as unknown as ChunkInternals;
    const destPath = path.join(tempDir, "audio.part1");
    vi.spyOn(internal, "processDownload").mockImplementation(async ({ destPath: dest }) => {
      fs.writeFileSync(dest, Buffer.alloc(500, 1));
    });

    await expect(
      internal.downloadChunk({
        type: "audio",
        name: "audio.part1",
        start: 0,
        end: 199,
        destPath,
        offset: 100,
      }),
    ).rejects.toThrow("分块大小异常");
    expect(core.chunks[0].done).toBe(false);
  });
});
