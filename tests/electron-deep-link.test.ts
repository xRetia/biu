import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  app: { setAsDefaultProtocolClient: () => {} },
}));

import { normalizeDeepLink } from "../electron/deep-link";

describe("Electron 深链校验（一起听房间）", () => {
  it("接受 biu://room 邀请并兼容 Windows 规范化路径", () => {
    const link = "biu://room?host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4&password=abc";
    expect(normalizeDeepLink(link)).toBe(link);
    const normalized = "biu://room/?host=syncplay.pl&port=8999&room=test";
    expect(normalizeDeepLink(normalized)).toBe(normalized);
  });

  it("接受 WebSocket 地址的房间深链（编码与未编码）", () => {
    const encoded = "biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=443&room=test";
    expect(normalizeDeepLink(encoded)).toBe(encoded);
    const noPort = "biu://room?host=wss%3A%2F%2Fbiumusic.xyz&room=test";
    expect(normalizeDeepLink(noPort)).toBe(noPort);
    const raw = "biu://room?host=wss://biumusic.xyz&room=test";
    expect(normalizeDeepLink(raw)).toBe(raw);
    const hyphen = "biu://room?host=wss%3A%2F%2Fbiu-music.xyz&room=test";
    expect(normalizeDeepLink(hyphen)).toBe(hyphen);
    // 前端不支持的 http(s) 前缀与非协议路径仍拒绝
    expect(normalizeDeepLink("biu://room?host=http%3A%2F%2Fsyncplay.pl&port=8999&room=x")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=wss%3A%2F%2Fbiumusic.xyz%2Fpath&room=x")).toBeNull();
    // ws host 省略 port 时默认 443，显式传 port 仍必须是合法端口
    expect(normalizeDeepLink("biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=abc&room=x")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=99999&room=x")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=8443&room=x")).not.toBeNull();
  });

  it("拒绝非法房间深链", () => {
    expect(normalizeDeepLink("biu://room?host=syncplay.pl&port=99999&room=x")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=syncplay.pl&port=8999")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=syncplay.pl&port=8999&room=")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=evil%20host&port=8999&room=x")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=syncplay.pl&port=8999&room=x&extra=1")).toBeNull();
    expect(normalizeDeepLink("biu://room?host=syncplay.pl&host=syncplay.pl&port=8999&room=x")).toBeNull();
  });

  it("保留收藏夹与歌单深链行为", () => {
    expect(normalizeDeepLink("biu://add?type=fav&id=123")).toBe("biu://add?type=fav&id=123");
    expect(normalizeDeepLink("biu://add?type=bbp&id=a_b-c")).toBe("biu://add?type=bbp&id=a_b-c");
    expect(normalizeDeepLink("biu://add/type=fav")).toBeNull();
  });
});
