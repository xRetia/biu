import { describe, expect, it, vi } from "vitest";

const handlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      handlers.set(channel, handler);
    },
  },
}));

const destroyMock = vi.fn();
vi.mock("../electron/ipc/furigana", () => ({
  addFurigana: vi.fn(async (text: string) => text),
  destroyFuriganaWorker: () => destroyMock(),
}));
vi.mock("../electron/ipc/api/bing-translate", () => ({ translateTextsToZh: vi.fn() }));
vi.mock("../electron/ipc/api/lrclib-lyric", () => ({ getLyricsByLrclib: vi.fn() }));
vi.mock("../electron/ipc/api/netease-lyric", () => ({
  getLyricsByNetease: vi.fn(),
  getSongByNetease: vi.fn(),
}));

import { registerLyricsHandlers } from "../electron/ipc/lyrics";

describe("关闭假名注音释放词典 IPC", () => {
  it("release-furigana handler 调用 destroyFuriganaWorker", async () => {
    registerLyricsHandlers();
    const handler = handlers.get("lyrics:release-furigana");
    expect(handler).toBeDefined();
    await handler!();
    expect(destroyMock).toHaveBeenCalledTimes(1);
  });
});
