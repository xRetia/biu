import { beforeEach, describe, expect, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSpaceWbiArcSearch: vi.fn(),
  getWebInterfaceWbiSearchType: vi.fn(),
  loadTrustedSourceCandidates: vi.fn(),
}));

vi.mock("@/service/space-wbi-arc-search", () => ({
  getSpaceWbiArcSearch: mocks.getSpaceWbiArcSearch,
}));

vi.mock("@/service/web-interface-search-type", () => ({
  getWebInterfaceWbiSearchType: mocks.getWebInterfaceWbiSearchType,
}));

vi.mock("@/service/trusted-sources", () => ({
  loadTrustedSourceCandidates: mocks.loadTrustedSourceCandidates,
}));

async function loadMatch() {
  vi.resetModules();
  const mod = await import("@/service/external-playlist-match");
  return mod.matchExternalPlaylist;
}

beforeEach(() => {
  mocks.getSpaceWbiArcSearch.mockReset();
  mocks.getWebInterfaceWbiSearchType.mockReset();
  mocks.loadTrustedSourceCandidates.mockReset();
  mocks.loadTrustedSourceCandidates.mockResolvedValue([]);
  localStorage.clear();
});

describe("matchExternalPlaylist - B 站搜索限流", () => {
  test("全站搜索遇到 -352 风控时冷却重试并最终匹配成功", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType
        .mockResolvedValueOnce({ code: -352, message: "风控校验失败" })
        .mockResolvedValueOnce({
          code: 0,
          data: {
            result: [
              {
                bvid: "BV1xx",
                aid: 1,
                title: '<em class="keyword">夜曲</em>',
                author: "周杰伦",
                pic: "https://i0.hdslb.com/bfs/archive/cover.jpg",
              },
            ],
          },
        });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].source).toBe("bili-search");
      expect(result.matched[0].biliTitle).toBe("夜曲");
      expect(result.matched[0].cover).toBe("https://i0.hdslb.com/bfs/archive/cover.jpg");
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(2);
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledWith(
        expect.objectContaining({ page_size: 50, search_type: "video" }),
        expect.objectContaining({ skipGeetest: true }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("连续限流达到重试上限后标记为搜索失败", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({ code: -352, message: "风控校验失败" });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(0);
      expect(result.unmatched).toHaveLength(1);
      expect(result.unmatched[0].searchFailed).toBe(true);
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  test("B 站返回 code0 但只有 v_voucher 时按限流处理并重试", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType
        .mockResolvedValueOnce({ code: 0, message: "OK", data: { v_voucher: "voucher-token" } })
        .mockResolvedValueOnce({
          code: 0,
          message: "OK",
          data: { result: [{ bvid: "BVvoucher", aid: 1, title: "夜曲", author: "周杰伦", duration: "3:50" }] },
        });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
        directSearch: true,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].bvid).toBe("BVvoucher");
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test("Rhea 命中后不再请求全站搜索", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getSpaceWbiArcSearch.mockResolvedValue({
      code: 0,
      data: {
        list: {
          vlist: [{ bvid: "BVr", aid: 2, title: "夜曲 - 周杰伦", author: "Rhea_music", length: "3:20" }],
        },
      },
    });

    const result = await matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }]);

    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].source).toBe("rhea");
    expect(mocks.getWebInterfaceWbiSearchType).not.toHaveBeenCalled();
  });

  test("shouldStop 返回 true 时提前结束，不再继续后续歌曲的全站搜索，未完成歌曲不写入结果", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
    let searchCalls = 0;
    mocks.getWebInterfaceWbiSearchType.mockImplementation(async () => {
      searchCalls += 1;
      return {
        code: 0,
        data: { result: [{ bvid: "BVstop", aid: 1, title: "夜曲", author: "周杰伦", duration: "3:50" }] },
      };
    });

    const songs = [
      { title: "夜曲", artist: "周杰伦", duration: 230 },
      { title: "晴天", artist: "周杰伦", duration: 230 },
      { title: "稻香", artist: "周杰伦", duration: 230 },
    ];
    const result = await matchExternalPlaylist(songs, undefined, {
      directSearch: true,
      shouldStop: () => searchCalls >= 1,
    });

    expect(result.matched).toHaveLength(0);
    expect(result.unmatched).toHaveLength(0);
    expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);
  });

  test("shouldStop 在限流冷却期间返回 true 时立即中止重试，不抛未捕获错误", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      let searchCalls = 0;
      mocks.getWebInterfaceWbiSearchType.mockImplementation(async () => {
        searchCalls += 1;
        return { code: -352, message: "风控校验失败" };
      });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }], undefined, {
        directSearch: true,
        shouldStop: () => searchCalls >= 1,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(0);
      expect(result.unmatched).toHaveLength(0);
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("localCachedOnly 只读 Rhea 主页缓存，不拉全量投稿与高置信源", async () => {
    const matchExternalPlaylist = await loadMatch();
    localStorage.setItem(
      "external-playlist:rhea-archives:v1",
      JSON.stringify({
        fetchedAt: Date.now(),
        complete: true,
        archives: [{ bvid: "BVr", aid: 2, title: "夜曲 - 周杰伦", author: "Rhea_music", length: "3:20", play: 1 }],
      }),
    );

    const result = await matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }], undefined, {
      localCachedOnly: true,
    });

    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].source).toBe("rhea");
    expect(mocks.getSpaceWbiArcSearch).not.toHaveBeenCalled();
    expect(mocks.loadTrustedSourceCandidates).toHaveBeenCalledWith(undefined, { cachedOnly: true });
  });

  test("localOnly 快速模式只做本地匹配，未命中标记 pendingSearch 且不请求全站搜索", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getSpaceWbiArcSearch.mockResolvedValue({
      code: 0,
      data: {
        list: {
          vlist: [{ bvid: "BVr", aid: 2, title: "夜曲 - 周杰伦", author: "Rhea_music", length: "3:20" }],
        },
      },
    });

    const result = await matchExternalPlaylist(
      [
        { title: "夜曲", artist: "周杰伦" },
        { title: "稻香", artist: "周杰伦" },
      ],
      undefined,
      { localOnly: true },
    );

    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].source).toBe("rhea");
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0].song.title).toBe("稻香");
    expect(result.unmatched[0].pendingSearch).toBe(true);
    expect(mocks.getWebInterfaceWbiSearchType).not.toHaveBeenCalled();
  });
});

describe("matchExternalPlaylist - 高置信多源候选", () => {
  test("高置信候选命中时 source 为 season 并带 sourceLabel", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
    mocks.loadTrustedSourceCandidates.mockResolvedValue([
      {
        title: "【中字】视奸",
        bvid: "BVtrusted1",
        aid: 1,
        duration: 120,
        trusted: true,
        sourceLabel: "伊利亚合集",
      },
    ]);

    const result = await matchExternalPlaylist([{ title: "视奸", artist: "" }], undefined, { localOnly: true });

    expect(result.matched).toHaveLength(1);
    expect(result.matched[0].source).toBe("season");
    expect(result.matched[0].sourceLabel).toBe("伊利亚合集");
    expect(result.matched[0].bvid).toBe("BVtrusted1");
  });

  test("本地高置信源无候选时未命中标记 pendingSearch 且不请求全站搜索", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
    mocks.loadTrustedSourceCandidates.mockResolvedValue([]);

    const result = await matchExternalPlaylist([{ title: "青花瓷", artist: "" }], undefined, { localOnly: true });

    expect(result.matched).toHaveLength(0);
    expect(result.unmatched).toHaveLength(1);
    expect(result.unmatched[0].pendingSearch).toBe(true);
    expect(mocks.getWebInterfaceWbiSearchType).not.toHaveBeenCalled();
  });

  test("directSearch 直接全站搜索，不加载 Rhea 与高置信源本地索引", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
        code: 0,
        message: "OK",
        ttl: 1,
        data: {
          seid: "",
          page: 1,
          pagesize: 50,
          numResults: 1,
          numPages: 1,
          result: [{ bvid: "BVds1", aid: 1, title: "夜曲 周杰伦", author: "UP" }],
        },
      });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦" }], undefined, { directSearch: true });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].source).toBe("bili-search");
      expect(mocks.loadTrustedSourceCandidates).not.toHaveBeenCalled();
      expect(mocks.getSpaceWbiArcSearch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("matchExternalPlaylist - 搜索准确率与缓存优化", () => {
  test("「歌名 歌手」精准搜索未确认时回退纯歌名搜索并采用更优结果", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockImplementation(async (params: { keyword: string }) => {
        if (params.keyword === "夜曲 周杰伦") {
          return {
            code: 0,
            data: { result: [{ bvid: "BVwrong", aid: 1, title: "夜曲", author: "翻唱 UP", duration: "3:00" }] },
          };
        }
        if (params.keyword === "夜曲") {
          return {
            code: 0,
            data: {
              result: [{ bvid: "BVright", aid: 2, title: "周杰伦《夜曲》", author: "某 UP", duration: "3:50" }],
            },
          };
        }
        return { code: 0, data: { result: [] } };
      });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].bvid).toBe("BVright");
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls.map(call => call[0].keyword)).toEqual([
        "夜曲 周杰伦",
        "夜曲",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("有歌手时优先用「歌名 歌手」精准搜索，高置信命中后不再回退歌名搜索", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
        code: 0,
        data: {
          result: [{ bvid: "BVhit", aid: 1, title: "周杰伦 - 《夜曲》", author: "某 UP", duration: "3:50" }],
        },
      });

      const promise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched[0].bvid).toBe("BVhit");
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls[0][0]).toMatchObject({
        keyword: "夜曲 周杰伦",
        duration: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("歌手命中但标题相似度过低时不接受（防止「等晴天」命中「晴天」）", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
        code: 0,
        data: {
          result: [{ bvid: "BVweak", aid: 1, title: "等晴天", author: "周杰伦", duration: "4:29" }],
        },
      });

      const promise = matchExternalPlaylist([{ title: "晴天", artist: "周杰伦", duration: 269 }], undefined, {
        directSearch: true,
      });
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(0);
      expect(result.unmatched).toHaveLength(1);
      expect(result.unmatched[0].bvid).toBe("BVweak");
    } finally {
      vi.useRealTimers();
    }
  });

  test("翻译名参与评分，主搜索不带翻译名", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
        code: 0,
        data: {
          result: [{ bvid: "BVtranslated", aid: 1, title: "YOASOBI - 向夜晚奔去", author: "某 UP", duration: "4:21" }],
        },
      });

      const promise = matchExternalPlaylist([
        { title: "夜に駆ける", translatedTitle: "向夜晚奔去", artist: "YOASOBI", duration: 261 },
      ]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].bvid).toBe("BVtranslated");
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls[0][0]).toMatchObject({
        keyword: "夜に駆ける YOASOBI",
      });
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls[0][1]).toMatchObject({
        skipGeetest: true,
        skipCookie: true,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test("主搜索与歌名回退都无结果时用翻译名兜底搜索", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getWebInterfaceWbiSearchType.mockImplementation(async (params: { keyword: string }) => {
        if (params.keyword === "向夜晚奔去 YOASOBI") {
          return {
            code: 0,
            data: {
              result: [
                { bvid: "BVtranslated", aid: 1, title: "YOASOBI - 向夜晚奔去", author: "某 UP", duration: "4:21" },
              ],
            },
          };
        }
        return { code: 0, data: { result: [] } };
      });

      const promise = matchExternalPlaylist([
        { title: "夜に駆ける", translatedTitle: "向夜晚奔去", artist: "YOASOBI", duration: 261 },
      ]);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched[0].bvid).toBe("BVtranslated");
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls.map(call => call[0].keyword)).toEqual([
        "夜に駆ける YOASOBI",
        "夜に駆ける",
        "向夜晚奔去 YOASOBI",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("全站搜索结果写入持久化缓存，重载模块后相同关键词不再请求", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
        code: 0,
        data: {
          result: [{ bvid: "BVcache", aid: 1, title: "周杰伦 - 夜曲", author: "某 UP", duration: "3:50" }],
        },
      });

      const firstPromise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }]);
      await vi.runAllTimersAsync();
      const first = await firstPromise;
      expect(first.matched[0].bvid).toBe("BVcache");
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);

      const secondMatch = await loadMatch();
      mocks.loadTrustedSourceCandidates.mockClear();
      mocks.getSpaceWbiArcSearch.mockClear();
      const secondPromise = secondMatch([{ title: "夜曲", artist: "周杰伦", duration: 230 }]);
      await vi.runAllTimersAsync();
      const second = await secondPromise;
      expect(second.matched[0].bvid).toBe("BVcache");
      expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);
      expect(mocks.getSpaceWbiArcSearch).not.toHaveBeenCalled();
      expect(mocks.loadTrustedSourceCandidates).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("已确认匹配结果写入缓存，相同歌曲再次匹配时跳过全站搜索", async () => {
    const matchExternalPlaylist = await loadMatch();
    mocks.getWebInterfaceWbiSearchType.mockResolvedValue({
      code: 0,
      data: {
        result: [{ bvid: "BVmatch", aid: 1, title: "周杰伦 - 夜曲", author: "某 UP", duration: "3:50" }],
      },
    });

    const first = await matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
      directSearch: true,
    });
    expect(first.matched[0].bvid).toBe("BVmatch");
    expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("external-playlist:match-cache:v2")).toBeTruthy();

    localStorage.removeItem("external-playlist:search-cache:v2");
    const secondMatch = await loadMatch();
    const second = await secondMatch([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
      directSearch: true,
    });
    expect(second.matched[0].bvid).toBe("BVmatch");
    expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(1);

    const matchModule = await import("@/service/external-playlist-match");
    matchModule.forgetCachedMatch({ title: "夜曲", artist: "周杰伦", duration: 230 });
    const thirdMatch = await loadMatch();
    const thirdPromise = thirdMatch([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
      directSearch: true,
    });
    await thirdPromise;
    expect(mocks.getWebInterfaceWbiSearchType).toHaveBeenCalledTimes(2);
  });

  test("同一歌手待搜索 >=10 首时先搜歌手两页，高置信命中后跳过该首逐首搜索", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockImplementation(async (params: { keyword: string; page?: number }) => {
        if (params.keyword === "周杰伦" && params.page === 2) {
          return {
            code: 0,
            data: {
              result: [{ bvid: "BVgroup", aid: 1, title: "周杰伦 - 夜曲", author: "某 UP", duration: "3:50" }],
            },
          };
        }
        return { code: 0, data: { result: [] } };
      });

      const songs = [
        "夜曲",
        "晴天",
        "稻香",
        "七里香",
        "青花瓷",
        "简单爱",
        "发如雪",
        "东风破",
        "园游会",
        "告白气球",
      ].map(title => ({ title, artist: "周杰伦", duration: 230 }));
      const promise = matchExternalPlaylist(songs);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].bvid).toBe("BVgroup");
      const calls = mocks.getWebInterfaceWbiSearchType.mock.calls.map(call => call[0]);
      expect(calls[0]).toMatchObject({ keyword: "周杰伦", page: 1 });
      expect(calls[1]).toMatchObject({ keyword: "周杰伦", page: 2 });
      expect(calls.some(call => call.keyword === "夜曲")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test("分组候选缺少目标 Live 版本时不接受，回退逐首搜索找到 Live 版本", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockImplementation(async (params: { keyword: string; page?: number }) => {
        if (params.keyword === "刘宇宁" && params.page === 1) {
          return {
            code: 0,
            data: {
              result: [{ bvid: "BVstudio", aid: 1, title: "刘宇宁 - 座位", author: "某 UP", duration: "3:38" }],
            },
          };
        }
        if (params.keyword === "座位" && params.page === 1) {
          return {
            code: 0,
            data: {
              result: [{ bvid: "BVlive", aid: 2, title: "刘宇宁 - 座位 Live", author: "某 UP", duration: "3:38" }],
            },
          };
        }
        return { code: 0, data: { result: [] } };
      });

      const songs = [
        { title: "座位 (Live)", artist: "刘宇宁", duration: 218 },
        { title: "其实都没有", artist: "刘宇宁", duration: 218 },
        { title: "讲真的", artist: "刘宇宁", duration: 218 },
        { title: "天问", artist: "刘宇宁", duration: 218 },
        { title: "一爱如故", artist: "刘宇宁", duration: 218 },
      ];
      const promise = matchExternalPlaylist(songs);
      await vi.runAllTimersAsync();
      const result = await promise;

      expect(result.matched).toHaveLength(1);
      expect(result.matched[0].bvid).toBe("BVlive");
      expect(mocks.getWebInterfaceWbiSearchType.mock.calls[0][0]).toMatchObject({ keyword: "刘宇宁", page: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("无时长歌曲不触发歌手分组预搜索（分组命中必须通过时长校验）", async () => {
    vi.useFakeTimers();
    try {
      const matchExternalPlaylist = await loadMatch();
      mocks.getSpaceWbiArcSearch.mockResolvedValue({ code: 0, data: { list: { vlist: [] } } });
      mocks.getWebInterfaceWbiSearchType.mockResolvedValue({ code: 0, data: { result: [] } });

      const songs = ["夜曲", "晴天", "稻香", "七里香", "青花瓷"].map(title => ({ title, artist: "周杰伦" }));
      const promise = matchExternalPlaylist(songs);
      await vi.runAllTimersAsync();
      await promise;

      const calls = mocks.getWebInterfaceWbiSearchType.mock.calls.map(call => call[0]);
      expect(calls.some(call => call.keyword === "周杰伦")).toBe(false);
      expect(calls[0]).toMatchObject({ keyword: "夜曲 周杰伦" });
    } finally {
      vi.useRealTimers();
    }
  });

  test("Rhea 投稿分页被限流时缓存已拉到的部分，后续匹配不再重复请求", async () => {
    vi.useFakeTimers();
    try {
      const firstPage = Array.from({ length: 30 }, (_, index) => ({
        bvid: `BVr${index}`,
        aid: index + 1,
        title: index === 0 ? "在百万录音棚听 周杰伦《夜曲》" : `其他投稿${index}`,
        author: "Rhea_music",
        length: "3:50",
        play: 100,
      }));
      mocks.getSpaceWbiArcSearch
        .mockResolvedValueOnce({ code: 0, data: { list: { vlist: firstPage } } })
        .mockResolvedValueOnce({ code: -352, message: "风控校验失败" });

      const matchExternalPlaylist = await loadMatch();
      const firstPromise = matchExternalPlaylist([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
        localOnly: true,
      });
      await vi.runAllTimersAsync();
      const first = await firstPromise;
      expect(first.matched).toHaveLength(1);
      expect(first.matched[0].source).toBe("rhea");
      expect(mocks.getSpaceWbiArcSearch).toHaveBeenCalledTimes(2);

      const secondMatch = await loadMatch();
      const second = await secondMatch([{ title: "夜曲", artist: "周杰伦", duration: 230 }], undefined, {
        localOnly: true,
      });
      expect(second.matched).toHaveLength(1);
      expect(mocks.getSpaceWbiArcSearch).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
