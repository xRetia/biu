import { describe, expect, it } from "vitest";

import { buildSyncplayDeepLink, buildSyncplayShareLink, parseSyncplayInvite } from "@/common/utils/syncplay-invite";

describe("一起听房间分享链接", () => {
  it("深链可编码并解析回房间信息", () => {
    const invite = { host: "syncplay.pl", port: 8999, room: "周末听歌 房间", password: "secret 1" };
    const link = buildSyncplayDeepLink(invite);
    expect(link.startsWith("biu://room?")).toBe(true);
    expect(parseSyncplayInvite(link)).toEqual(invite);
  });

  it("分享页链接可编码并解析，兼容 Windows 规范化路径", () => {
    const invite = { host: "syncplay.pl", port: 8999, room: "房间" };
    const link = buildSyncplayShareLink(invite);
    expect(link).toContain("https://www.biumusic.xyz/share.html?type=room");
    expect(parseSyncplayInvite(link)).toEqual(invite);
    expect(
      parseSyncplayInvite(
        "https://xretia.github.io/biu/share.html?type=room&host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4",
      ),
    ).toEqual(invite);
    expect(parseSyncplayInvite("biu://room/?host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4")).toEqual(invite);
  });

  it("支持 WebSocket 地址的房间深链与分享页链接", () => {
    const invite = { host: "wss://biumusic.xyz", port: 443, room: "房间" };
    expect(parseSyncplayInvite(buildSyncplayDeepLink(invite))).toEqual(invite);
    expect(parseSyncplayInvite(buildSyncplayShareLink(invite))).toEqual(invite);
    expect(parseSyncplayInvite("biu://room?host=wss://biumusic.xyz&room=x")).toEqual({
      host: "wss://biumusic.xyz",
      port: 443,
      room: "x",
    });
    expect(parseSyncplayInvite("biu://room?host=wss://biumusic.xyz/path&port=443&room=x")).toBeNull();
    expect(parseSyncplayInvite(buildSyncplayDeepLink({ ...invite, host: "wss://biu-music.xyz" }))).toEqual({
      ...invite,
      host: "wss://biu-music.xyz",
    });
    expect(
      parseSyncplayInvite(buildSyncplayDeepLink({ host: "ws://103.91.208.41", port: 43733, room: "房间" })),
    ).toEqual({
      host: "ws://103.91.208.41",
      port: 43733,
      room: "房间",
    });
  });

  it("拒绝非法参数", () => {
    expect(parseSyncplayInvite("biu://room?host=&port=8999&room=x")).toBeNull();
    expect(parseSyncplayInvite("biu://room?host=a/b&port=8999&room=x")).toBeNull();
    expect(parseSyncplayInvite("biu://room?host=syncplay.pl&port=70000&room=x")).toBeNull();
    expect(parseSyncplayInvite("biu://room?host=syncplay.pl&port=abc&room=x")).toBeNull();
    expect(parseSyncplayInvite("biu://room?host=syncplay.pl&port=8999&room=")).toBeNull();
    expect(parseSyncplayInvite(`biu://room?host=syncplay.pl&port=8999&room=${"a".repeat(36)}`)).toBeNull();
    expect(parseSyncplayInvite("biu://add?type=fav&id=123")).toBeNull();
    expect(parseSyncplayInvite("https://example.com/biu/share.html?type=room&host=a&port=1&room=x")).toBeNull();
  });
});
