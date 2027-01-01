import { describe, expect, it } from "vitest";

import { parseSyncplayInvite } from "@/common/utils/syncplay-invite";

describe("一起听房间分享链接", () => {
  it("深链可解析带密码与邀请凭证的房间信息", () => {
    const invite = {
      host: "syncplay.pl",
      port: 8999,
      room: "周末听歌 房间",
      password: "secret 1",
      invite: "abc12345def6",
    };
    const params = new URLSearchParams({
      host: invite.host,
      port: String(invite.port),
      room: invite.room,
      password: invite.password,
      invite: invite.invite,
    });
    expect(parseSyncplayInvite(`biu://room?${params.toString()}`)).toEqual(invite);
  });

  it("服务器生成的分享页链接可解析，兼容旧版路径", () => {
    const params = new URLSearchParams({
      type: "room",
      host: "wss://biumusic.xyz",
      port: "443",
      room: "房间",
      invite: "0123456789abcdef",
    });
    expect(parseSyncplayInvite(`https://www.biumusic.xyz/share.html?${params.toString()}`)).toEqual({
      host: "wss://biumusic.xyz",
      port: 443,
      room: "房间",
      invite: "0123456789abcdef",
    });
    expect(
      parseSyncplayInvite(
        "https://xretia.github.io/biu/share.html?type=room&host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4",
      ),
    ).toEqual({ host: "syncplay.pl", port: 8999, room: "房间" });
    expect(parseSyncplayInvite("biu://room/?host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4")).toEqual({
      host: "syncplay.pl",
      port: 8999,
      room: "房间",
    });
  });

  it("支持 WebSocket 地址的房间深链与分享页链接", () => {
    const invite = { host: "wss://biumusic.xyz", port: 443, room: "房间" };
    expect(parseSyncplayInvite("biu://room?host=wss://biumusic.xyz&room=x")).toEqual({
      host: "wss://biumusic.xyz",
      port: 443,
      room: "x",
    });
    expect(parseSyncplayInvite("biu://room?host=wss://biumusic.xyz/path&port=443&room=x")).toBeNull();
    expect(
      parseSyncplayInvite(
        `https://www.biumusic.xyz/share.html?type=room&host=${encodeURIComponent(invite.host)}&port=443&room=${encodeURIComponent(invite.room)}`,
      ),
    ).toEqual(invite);
    expect(parseSyncplayInvite("biu://room?host=ws://103.91.208.41&port=43733&room=%E6%88%BF%E9%97%B4")).toEqual({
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
    expect(parseSyncplayInvite("biu://room?host=syncplay.pl&port=8999&room=x&invite=abc")).toBeNull();
    expect(parseSyncplayInvite("biu://room?host=syncplay.pl&port=8999&room=x&invite=bad!token")).toBeNull();
    expect(parseSyncplayInvite("biu://add?type=fav&id=123")).toBeNull();
    expect(parseSyncplayInvite("https://example.com/biu/share.html?type=room&host=a&port=1&room=x")).toBeNull();
  });
});
