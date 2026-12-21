import { describe, expect, test } from "vitest";

import { getBbpPlaylistShareLink, getFavFolderShareLink, parseFavFolderLink } from "@/common/utils/fav-link";
import { buildQqShareUrl, parseQqGroupTarget } from "@/common/utils/qq";

describe("parseFavFolderLink", () => {
  test("解析 B 站空间收藏夹链接，用 mid 尾号补全完整 mlid", () => {
    expect(parseFavFolderLink("https://space.bilibili.com/5/favlist?fid=793774")).toEqual({
      source: "bilibili",
      mediaId: 79377405,
      fid: 793774,
      mid: 5,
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

describe("QQ 群与分享", () => {
  test("群号生成 QQ 客户端加群 Scheme", () => {
    const target = parseQqGroupTarget("123456789");
    expect(target?.kind).toBe("number");
    expect(target?.openUrl).toContain("mqqapi://card/show_pslcard");
    expect(target?.openUrl).toContain("uin=123456789");
    expect(target?.openUrl).toContain("card_type=group");
  });

  test("直接支持加群链接", () => {
    const target = parseQqGroupTarget("mqqapi://card/show_pslcard?uin=123456&card_type=group");
    expect(target?.kind).toBe("link");
  });

  test("空值或非法内容返回 null", () => {
    expect(parseQqGroupTarget("")).toBeNull();
    expect(parseQqGroupTarget("abc")).toBeNull();
  });

  test("生成 QQ 分享页地址", () => {
    const url = buildQqShareUrl({
      url: "https://space.bilibili.com/5/favlist?fid=793774",
      title: "力酱和柚酱",
      description: "desc",
      image: "https://i0.hdslb.com/cover.jpg",
    });
    expect(url).toContain("connect.qq.com/widget/shareqq/index.html");
    expect(url).toContain(encodeURIComponent("https://space.bilibili.com/5/favlist?fid=793774"));
    expect(url).toContain(encodeURIComponent("力酱和柚酱"));
  });
});
