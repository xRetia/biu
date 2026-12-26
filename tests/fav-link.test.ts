import { describe, expect, test } from "vitest";

import {
  getBbpPlaylistShareLink,
  getBiuDeepLink,
  getBiuShareLink,
  getFavFolderShareLink,
  parseBiuLink,
  parseFavFolderLink,
} from "@/common/utils/fav-link";

describe("parseFavFolderLink", () => {
  test("解析新版空间收藏夹链接（fid 已是完整 mlid）", () => {
    expect(
      parseFavFolderLink("https://space.bilibili.com/3546677721958724/favlist?fid=3178861924&ftype=create"),
    ).toEqual({
      source: "bilibili",
      mediaId: 3178861924,
      mid: 3546677721958724,
    });
  });

  test("解析 B 站空间收藏夹链接，用 mid 尾号补全完整 mlid", () => {
    expect(parseFavFolderLink("https://space.bilibili.com/5/favlist?fid=793774")).toEqual({
      source: "bilibili",
      mediaId: 79377405,
      fid: 793774,
      mid: 5,
    });
  });

  test("解析 B 站 /list/ml 收藏夹链接", () => {
    expect(parseFavFolderLink("https://www.bilibili.com/list/ml79377405?spm_id_from=333.1007.0.0")).toEqual({
      source: "bilibili",
      mediaId: 79377405,
    });
  });

  test("解析 medialist/detail 链接", () => {
    expect(parseFavFolderLink("https://www.bilibili.com/medialist/detail/ml2242824203?spm=1")).toEqual({
      source: "bilibili",
      mediaId: 2242824203,
    });
  });

  test("解析纯 mlid 和 media_id 参数", () => {
    expect(parseFavFolderLink("ml79377405")).toEqual({ source: "bilibili", mediaId: 79377405 });
    expect(parseFavFolderLink("79377405")).toEqual({ source: "bilibili", mediaId: 79377405 });
    expect(parseFavFolderLink("https://api.bilibili.com/x/v3/fav/folder/info?media_id=79377405")).toEqual({
      source: "bilibili",
      mediaId: 79377405,
    });
  });

  test("解析 BBPlayer 歌单分享链接", () => {
    expect(parseFavFolderLink("https://be.bbplayer.roitium.com/playlists/abc123/preview")).toEqual({
      source: "bbplayer",
      playlistId: "abc123",
    });
  });

  test("拒绝非收藏夹链接", () => {
    expect(parseFavFolderLink("https://www.bilibili.com/video/BV1xx411c7mD")).toBeNull();
    expect(parseFavFolderLink("https://example.com/favlist?fid=123")).toBeNull();
    expect(parseFavFolderLink("")).toBeNull();
  });
});

describe("getFavFolderShareLink", () => {
  test("有 mid 时生成空间收藏夹链接，否则生成 medialist 链接", () => {
    expect(getFavFolderShareLink({ id: 79377405, fid: 793774, mid: 5 })).toBe(
      "https://space.bilibili.com/5/favlist?fid=793774",
    );
    expect(getFavFolderShareLink({ id: 2242824203 })).toBe("https://www.bilibili.com/medialist/detail/ml2242824203");
    expect(getFavFolderShareLink({})).toBe("");
  });

  test("BBPlayer 歌单分享链接", () => {
    expect(getBbpPlaylistShareLink("abc123")).toBe("https://be.bbplayer.roitium.com/playlists/abc123/preview");
  });
});

describe("Biu 分享页链接与深链", () => {
  test("生成收藏夹与歌单分享页链接并可解析", () => {
    const favLink = getBiuShareLink({ type: "fav", id: 79377405, title: "力酱和柚酱" });
    const favUrl = new URL(favLink);
    expect(favLink.startsWith("https://www.biumusic.xyz/share.html?")).toBe(true);
    expect(favUrl.searchParams.get("type")).toBe("fav");
    expect(favUrl.searchParams.get("id")).toBe("79377405");
    expect(favUrl.searchParams.get("title")).toBe("力酱和柚酱");
    expect(parseBiuLink(favLink)).toEqual({ type: "fav", id: 79377405, title: "力酱和柚酱" });

    const bbpLink = getBiuShareLink({ type: "bbp", id: "abc_123" });
    expect(parseBiuLink(bbpLink)).toEqual({ type: "bbp", id: "abc_123", title: undefined });
  });

  test("兼容解析旧版 GitHub Pages 分享页链接", () => {
    expect(parseBiuLink("https://xretia.github.io/biu/share.html?type=fav&id=79377405&title=x")).toEqual({
      type: "fav",
      id: 79377405,
      title: "x",
    });
    expect(parseFavFolderLink("https://xretia.github.io/biu/share.html?type=bbp&id=abc_123")).toEqual({
      source: "bbplayer",
      playlistId: "abc_123",
    });
  });

  test("生成并解析 biu:// 深链", () => {
    expect(getBiuDeepLink({ type: "fav", id: 123456 })).toBe("biu://add?type=fav&id=123456");
    expect(getBiuDeepLink({ type: "bbp", id: "pl-1" })).toBe("biu://add?type=bbp&id=pl-1");
    expect(parseBiuLink("biu://add?type=fav&id=123456")).toEqual({ type: "fav", id: 123456, title: undefined });
    expect(parseBiuLink("biu://add/?type=fav&id=123456")).toEqual({ type: "fav", id: 123456, title: undefined });
    expect(parseBiuLink("biu://add?type=bbp&id=pl-1")).toEqual({ type: "bbp", id: "pl-1", title: undefined });
  });

  test("通过链接添加收藏夹时支持 Biu 深链与分享页链接", () => {
    expect(parseFavFolderLink("biu://add?type=fav&id=123456")).toEqual({ source: "bilibili", mediaId: 123456 });
    expect(parseFavFolderLink("biu://add?type=bbp&id=pl-1")).toEqual({ source: "bbplayer", playlistId: "pl-1" });
    expect(parseFavFolderLink(getBiuShareLink({ type: "fav", id: 123456 }))).toEqual({
      source: "bilibili",
      mediaId: 123456,
    });
  });

  test("拒绝非法 Biu 链接", () => {
    expect(parseBiuLink("")).toBeNull();
    expect(parseBiuLink("https://example.com/share.html?type=fav&id=1")).toBeNull();
    expect(parseBiuLink("biu://open?type=fav&id=1")).toBeNull();
    expect(parseBiuLink("biu://add?type=fav&id=abc")).toBeNull();
    expect(parseBiuLink("biu://add?type=fav&id=0")).toBeNull();
    expect(parseBiuLink("biu://add?type=bbp&id=abc%20def")).toBeNull();
    expect(parseBiuLink("biu://add?type=unknown&id=1")).toBeNull();
    expect(parseBiuLink("biu://add?type=fav")).toBeNull();
  });
});
