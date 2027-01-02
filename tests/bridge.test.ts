import { beforeEach, describe, expect, test, vi } from "vitest";

const { invokeMock, tauriState } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  tauriState: { isTauri: true },
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
  isTauri: () => tauriState.isTauri,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(() => ({
    onResized: vi.fn(() => Promise.resolve(() => {})),
  })),
}));

interface HttpRequestPayload {
  method: string;
  url: string;
  headers: Array<[string, string]>;
  body: string | null;
}

function httpRequests(): HttpRequestPayload[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === "http_request")
    .map(([, args]) => (args as { request: HttpRequestPayload }).request);
}

async function loadBridge() {
  const mod = await import("@/tauri/bridge");
  await mod.bridgeReady;
  const electron = (window as unknown as { electron: Record<string, (...args: unknown[]) => Promise<unknown>> })
    .electron;
  return electron;
}

beforeEach(() => {
  vi.resetModules();
  invokeMock.mockReset();
  tauriState.isTauri = true;
  invokeMock.mockImplementation((command: string) => {
    switch (command) {
      case "system_version":
        return Promise.resolve("Windows 11");
      case "update_is_supported":
        return Promise.resolve(false);
      case "app_version":
        return Promise.resolve("v4.0.1");
      case "http_request":
        return Promise.resolve({ status: 200, headers: [], body: JSON.stringify({ code: 0 }) });
      default:
        return Promise.resolve(undefined);
    }
  });
});

describe("bridge 的 PlaylistOut 请求封装", () => {
  test("fetchPlaylistOutPlaylist 组装归因头与查询串并经 http_request 发出", async () => {
    const electron = await loadBridge();

    const result = await electron.fetchPlaylistOutPlaylist("https://music.163.com/playlist?id=123");

    expect(result).toEqual({ code: 0 });
    const requests = httpRequests();
    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request.method).toBe("GET");
    expect(request.url).toBe(
      "https://playlistout-api.lengxiqwq.com/api/v1/resolve?q=https%3A%2F%2Fmusic.163.com%2Fplaylist%3Fid%3D123&type=playlist",
    );
    expect(request.body).toBeNull();
    const headers = Object.fromEntries(request.headers);
    expect(headers["X-PlaylistOut-Client-Id"]).toBe("biumusic");
    expect(headers["X-PlaylistOut-Client-Type"]).toBe("app");
    expect(headers["X-PlaylistOut-Client-Version"]).toBe("4.0.1");
    expect(headers["User-Agent"]).toBe(`PlaylistOut-BiuMusic/4.0.1 (desktop; ${headers["X-PlaylistOut-Host"]})`);
    expect(headers.Authorization).toBeUndefined();
    expect(headers["X-Kugou-Userid"]).toBeUndefined();
  });

  test("带酷狗凭证时附加 Authorization 与 X-Kugou-Userid", async () => {
    const electron = await loadBridge();

    await electron.fetchPlaylistOutPlaylist("share-text", { token: "kugou-token", userid: "42" });

    const headers = Object.fromEntries(httpRequests()[0].headers);
    expect(headers.Authorization).toBe("Bearer kugou-token");
    expect(headers["X-Kugou-Userid"]).toBe("42");
  });

  test("app_version 只取一次并剥离 v 前缀；非法版本号回退 0.0.0", async () => {
    const electron = await loadBridge();

    await electron.fetchPlaylistOutPlaylist("a");
    await electron.fetchPlaylistOutPlaylist("b");

    const versionCalls = invokeMock.mock.calls.filter(([command]) => command === "app_version");
    expect(versionCalls).toHaveLength(1);
    expect(Object.fromEntries(httpRequests()[1].headers)["X-PlaylistOut-Client-Version"]).toBe("4.0.1");

    vi.resetModules();
    invokeMock.mockReset();
    invokeMock.mockImplementation((command: string) => {
      if (command === "app_version") return Promise.resolve("v!bad version");
      if (command === "http_request") return Promise.resolve({ status: 200, headers: [], body: "{}" });
      return Promise.resolve(undefined);
    });
    const electronAgain = await loadBridge();
    await electronAgain.fetchPlaylistOutPlaylist("c");
    expect(Object.fromEntries(httpRequests()[0].headers)["X-PlaylistOut-Client-Version"]).toBe("0.0.0");
  });

  test("非 JSON 响应抛 HTTP 状态错误", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "http_request") return Promise.resolve({ status: 502, headers: [], body: "<html>bad gateway" });
      if (command === "app_version") return Promise.resolve("v4.0.1");
      return Promise.resolve(undefined);
    });
    const electron = await loadBridge();

    await expect(electron.fetchPlaylistOutPlaylist("x")).rejects.toThrow("HTTP 502");
  });

  test("酷狗二维码接口使用 /api/kugou 路径而非 /api/v1", async () => {
    const electron = await loadBridge();

    await electron.fetchKugouLoginQr();
    await electron.checkKugouLoginQr("qr-123");

    const urls = httpRequests().map(request => request.url);
    expect(urls[0]).toBe("https://playlistout-api.lengxiqwq.com/api/kugou/login/qr");
    expect(urls[1]).toBe("https://playlistout-api.lengxiqwq.com/api/kugou/login/check?qrcode=qr-123");
  });
});
