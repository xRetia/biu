import { beforeEach, describe, expect, test, vi } from "vitest";

import { getSeriesArchives } from "@/service/series-archives";
import { filterSourceTitles, hasValidTrustedSourceCache, loadTrustedSourceCandidates } from "@/service/trusted-sources";
import { getUserVideoArchivesList } from "@/service/user-video-archives-list";

vi.mock("@/service/user-video-archives-list", () => ({
  getUserVideoArchivesList: vi.fn(),
}));

vi.mock("@/service/series-archives", () => ({
  getSeriesArchives: vi.fn(),
}));

describe("filterSourceTitles", () => {
  const items = [
    { title: "【中字】视奸", bvid: "BV1", aid: 1 },
    { title: "【中译版】快乐合成器", bvid: "BV2", aid: 2 },
    { title: "授权代发 某曲", bvid: "BV3", aid: 3 },
    { title: "【中文字幕】另一首", bvid: "BV4", aid: 4 },
    { title: "【动画】视奸 但本人旁听", bvid: "BV5", aid: 5 },
  ];

  test("配置了关键词时只保留包含关键词的标题（「中文字幕」不含「中字」）", () => {
    const filtered = filterSourceTitles(items, ["中译版", "中字", "授权代发"]);
    expect(filtered.map(item => item.bvid)).toEqual(["BV1", "BV2", "BV3"]);
  });

  test("未配置关键词时全部保留", () => {
    expect(filterSourceTitles(items)).toHaveLength(5);
  });
});

describe("高置信多源主页缓存", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(getUserVideoArchivesList).mockReset();
    vi.mocked(getSeriesArchives).mockReset();
  });

  test("有效缓存时 cachedOnly 直接返回缓存候选且不请求接口", async () => {
    localStorage.setItem(
      "external-playlist:trusted-sources:v2",
      JSON.stringify({
        fetchedAt: Date.now(),
        complete: true,
        items: [{ title: "夜曲 - 周杰伦", bvid: "BVcached", aid: 1, duration: 226, label: "测试高置信源" }],
      }),
    );

    expect(hasValidTrustedSourceCache()).toBe(true);
    const candidates = await loadTrustedSourceCandidates(undefined, { cachedOnly: true });

    expect(candidates[0]).toMatchObject({
      bvid: "BVcached",
      sourceLabel: "测试高置信源",
      trusted: true,
    });
    expect(getUserVideoArchivesList).not.toHaveBeenCalled();
    expect(getSeriesArchives).not.toHaveBeenCalled();
  });

  test("无有效缓存时 cachedOnly 返回空且不请求接口", async () => {
    expect(hasValidTrustedSourceCache()).toBe(false);
    await expect(loadTrustedSourceCandidates(undefined, { cachedOnly: true })).resolves.toEqual([]);
    expect(getUserVideoArchivesList).not.toHaveBeenCalled();
    expect(getSeriesArchives).not.toHaveBeenCalled();
  });
});

describe("loadTrustedSourceCandidates（自定义源，不走缓存）", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.mocked(getUserVideoArchivesList).mockReset();
    vi.mocked(getSeriesArchives).mockReset();
  });

  test("season 源按关键词过滤并标记 trusted 与 sourceLabel", async () => {
    vi.mocked(getUserVideoArchivesList).mockResolvedValueOnce({
      code: 0,
      message: "",
      ttl: 1,
      data: {
        info: {
          id: 2948816,
          season_type: 1,
          title: "测试合集",
          cover: "",
          upper: { mid: 1, name: "UP" },
          cnt_info: { collect: 0, play: 0, danmaku: 0, vt: 0 },
          media_count: 2,
          intro: "",
          enable_vt: 0,
        },
        medias: [
          {
            id: 10,
            title: "【中字】视奸",
            cover: "",
            duration: 120,
            pubtime: 0,
            bvid: "BV1",
            upper: { mid: 1, name: "UP" },
            cnt_info: { collect: 0, play: 0, danmaku: 0, vt: 0 },
            enable_vt: 0,
            vt_display: "",
            is_self_view: false,
          },
          {
            id: 11,
            title: "【动画】无关键词条目",
            cover: "",
            duration: 100,
            pubtime: 0,
            bvid: "BV2",
            upper: { mid: 1, name: "UP" },
            cnt_info: { collect: 0, play: 0, danmaku: 0, vt: 0 },
            enable_vt: 0,
            vt_display: "",
            is_self_view: false,
          },
        ],
      },
    });

    const candidates = await loadTrustedSourceCandidates([
      { type: "season", id: 2948816, label: "伊利亚合集", keywords: ["中译版", "中字", "授权代发"] },
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0].bvid).toBe("BV1");
    expect(candidates[0].trusted).toBe(true);
    expect(candidates[0].sourceLabel).toBe("伊利亚合集");
  });

  test("series 源通过 getSeriesArchives 分页拉取并映射 bvid/aid", async () => {
    vi.mocked(getSeriesArchives).mockResolvedValueOnce({
      code: 0,
      message: "",
      ttl: 1,
      data: {
        aids: [100],
        page: { num: 1, size: 30, total: 1 },
        archives: [
          {
            aid: 100,
            bvid: "BVseries",
            ctime: 0,
            duration: 180,
            enable_vt: false,
            interactive_video: false,
            pic: "",
            playback_position: 0,
            pubdate: 0,
            stat: { view: 0, vt: 0 },
            state: 0,
            title: "KARENT特辑曲",
            ugc_pay: 0,
            vt_display: "",
          },
        ],
      },
    });

    const candidates = await loadTrustedSourceCandidates([
      { type: "series", id: 1213059, mid: 399918500, label: "初音未来特辑" },
    ]);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]).toMatchObject({
      bvid: "BVseries",
      aid: 100,
      sourceLabel: "初音未来特辑",
      duration: 180,
    });
  });
});
