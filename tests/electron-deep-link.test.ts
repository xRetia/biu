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
