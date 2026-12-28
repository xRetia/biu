import { describe, expect, test } from "vitest";

import { canReuseCachedLyrics, getLyricBindingKey } from "@/common/utils/lyrics-binding";

const binding: ExternalPlaylistLyricBinding = {
  source: "qqmusic",
  sourceId: "MID1",
  title: "原曲",
  artist: "歌手",
  duration: 200,
};

describe("外部绑定歌词缓存身份", () => {
  test("同平台不同歌曲或不同 ID 的绑定缓存不能互相复用", () => {
    const keyA = getLyricBindingKey(binding);
    const keyB = getLyricBindingKey({ ...binding, sourceId: "MID2" });
    expect(keyA).not.toBe(keyB);

    const cached: MusicLyrics = { lyrics: "[00:01.00]歌", externalSource: "qqmusic", externalBindingKey: keyA };
    expect(canReuseCachedLyrics(cached, keyA)).toBe(true);
    expect(canReuseCachedLyrics(cached, keyB)).toBe(false);
  });

  test("bilibili 兜底缓存也绑定到对应原曲身份，换绑定后不复用", () => {
    const keyA = getLyricBindingKey(binding);
    const cached: MusicLyrics = { lyrics: "[00:01.00]字幕", externalSource: "bilibili", externalBindingKey: keyA };
    expect(canReuseCachedLyrics(cached, keyA)).toBe(true);
    expect(canReuseCachedLyrics(cached, getLyricBindingKey({ ...binding, source: "netease" }))).toBe(false);
  });

  test("用户手动采用的歌词始终优先，旧无标记缓存在有绑定时不用", () => {
    const keyA = getLyricBindingKey(binding);
    expect(canReuseCachedLyrics({ lyrics: "[00:01.00]手动", externalSource: "user" }, keyA)).toBe(true);
    expect(canReuseCachedLyrics({ lyrics: "[00:01.00]旧字幕" }, keyA)).toBe(false);
    expect(canReuseCachedLyrics({ lyrics: "[00:01.00]普通缓存" }, undefined)).toBe(true);
  });
});
