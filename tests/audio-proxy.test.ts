import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { invokeMock, tauriState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  tauriState: { isTauri: true },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => tauriState.isTauri,
}));

let blobSeq = 0;
const createObjectURLMock = vi.fn(() => `blob:biu-test-${++blobSeq}`);
const revokeObjectURLMock = vi.fn();

async function loadAudioProxy() {
  const mod = await import("@/tauri/audio-proxy");
  return mod.resolvePlayableAudioUrl;
}

beforeEach(() => {
  vi.resetModules();
  invokeMock.mockReset();
  createObjectURLMock.mockClear();
  revokeObjectURLMock.mockClear();
  blobSeq = 0;
  tauriState.isTauri = true;
  (URL as unknown as { createObjectURL: typeof createObjectURLMock }).createObjectURL = createObjectURLMock;
  (URL as unknown as { revokeObjectURL: typeof revokeObjectURLMock }).revokeObjectURL = revokeObjectURLMock;
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("音频播放地址解析（流式代理优先，Blob 回退）", () => {
  test("流式代理成功并缓存结果，二次解析不再 invoke", async () => {
    invokeMock.mockResolvedValue("http://127.0.0.1:4000/stream/tok");
    const resolve = await loadAudioProxy();

    const first = await resolve("https://cdn.example.com/song.m4s");
    const second = await resolve("https://cdn.example.com/song.m4s");

    expect(first).toBe("http://127.0.0.1:4000/stream/tok");
    expect(second).toBe(first);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("audio_stream_url", { url: "https://cdn.example.com/song.m4s" });
  });

  test("流式代理失败时回退 Blob 并缓存 Blob URL", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "audio_stream_url") return Promise.reject(new Error("proxy down"));
      return Promise.resolve(new ArrayBuffer(8));
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = await loadAudioProxy();

    const first = await resolve("https://cdn.example.com/song.m4s");
    const second = await resolve("https://cdn.example.com/song.m4s");

    expect(first).toMatch(/^blob:biu-test-/);
    expect(second).toBe(first);
    expect(invokeMock).toHaveBeenCalledWith("fetch_audio", { url: "https://cdn.example.com/song.m4s" });
    expect(createObjectURLMock).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });

  test("并发解析同一地址只发一次请求（pending 去重）", async () => {
    let release!: (value: string) => void;
    invokeMock.mockImplementation(() => new Promise<string>(resolve => (release = resolve)));
    const resolve = await loadAudioProxy();

    const pendingA = resolve("https://cdn.example.com/song.m4s");
    const pendingB = resolve("https://cdn.example.com/song.m4s");
    release("http://127.0.0.1:4000/stream/once");

    expect(await pendingA).toBe("http://127.0.0.1:4000/stream/once");
    expect(await pendingB).toBe("http://127.0.0.1:4000/stream/once");
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  test("Blob 回退缓存超过上限时淘汰最旧 URL 并 revoke", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "audio_stream_url") return Promise.reject(new Error("proxy down"));
      return Promise.resolve(new ArrayBuffer(4));
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = await loadAudioProxy();

    for (let index = 0; index < 7; index += 1) {
      await resolve(`https://cdn.example.com/song-${index}.m4s`);
    }

    // 第 7 个 Blob 写入时淘汰第 1 个并回收其 URL
    expect(revokeObjectURLMock).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLMock).toHaveBeenCalledWith("blob:biu-test-1");
  });

  test("本地 file:// 地址回退时经 fetch_local_audio 读取并还原系统路径", async () => {
    invokeMock.mockImplementation((command: string, args: { path?: string }) => {
      if (command === "audio_stream_url") return Promise.reject(new Error("proxy down"));
      expect(args.path).toBe("C:/Program Files/Biu/a b.mp3");
      return Promise.resolve(new ArrayBuffer(4));
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const resolve = await loadAudioProxy();

    const url = await resolve("file:///C:/Program%20Files/Biu/a%20b.mp3");

    expect(url).toMatch(/^blob:/);
    expect(invokeMock).toHaveBeenCalledWith("fetch_local_audio", { path: "C:/Program Files/Biu/a b.mp3" });
  });

  test("非流式地址与非 Tauri 环境直接返回原地址", async () => {
    const resolve = await loadAudioProxy();
    expect(await resolve("about:blank")).toBe("about:blank");

    vi.resetModules();
    tauriState.isTauri = false;
    const resolveOutsideTauri = await loadAudioProxy();
    expect(await resolveOutsideTauri("https://cdn.example.com/song.m4s")).toBe("https://cdn.example.com/song.m4s");
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
