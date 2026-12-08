import { beforeEach, describe, expect, test, vi } from "vitest";

import { getLyricsAuto, parseLrcToLines } from "@/components/lyrics/get-lyrics";
import {
  buildSearchQueries,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  orderCandidates,
  rankCandidates,
} from "@/components/lyrics/lyric-match";
import { getWebPlayerInfo } from "@/service/web-player";

vi.mock("@/service/web-player", () => ({
  getWebPlayerInfo: vi.fn(),
}));

vi.mock("@/service/ai-lyrics", () => ({
  getLyric: vi.fn(),
}));

const electronMock = {
  getNeteaseLyrics: vi.fn(),
  getStore: vi.fn(),
  searchLrclibLyrics: vi.fn(),
  searchNeteaseSongs: vi.fn(),
  setStore: vi.fn(),
  translateLyrics: vi.fn(),
};

const LRC = "[00:01.00]歌姬失格";

function candidate(partial: Partial<LyricsCandidate> & Pick<LyricsCandidate, "id" | "name">): LyricsCandidate {
  return {
    artists: [],
    duration: 300,
    query: partial.name,
    queryType: "original",
    source: "netease",
    ...partial,
  };
}

beforeEach(() => {
  (globalThis as any).window.electron = electronMock;
  vi.mocked(getWebPlayerInfo).mockResolvedValue({ data: { subtitle: { subtitles: [] } } } as any);
  electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: LRC } });
  electronMock.getStore.mockResolvedValue({});
  electronMock.searchLrclibLyrics.mockResolvedValue([]);
  electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
  electronMock.setStore.mockResolvedValue(undefined);
  electronMock.translateLyrics.mockResolvedValue([]);
});

describe("parseLrcToLines", () => {
  test("兼容网易云冒号分隔的毫秒时间戳", () => {
    const lines = parseLrcToLines("[00:00.00] 作词 : ピノキオピー\n[00:05:32]みなさん\n[00:07:03]突然ですが");

    expect(lines).toEqual([
      { time: 0, text: "作词 : ピノキオピー" },
      { time: 5320, text: "みなさん" },
      { time: 7030, text: "突然ですが" },
    ]);
  });

  test("兼容点号毫秒与一行多个时间戳", () => {
    const lines = parseLrcToLines("[00:01.50][00:03.25]重复行");

    expect(lines).toEqual([
      { time: 1500, text: "重复行" },
      { time: 3250, text: "重复行" },
    ]);
  });

  test("忽略空行与没有时间戳的行", () => {
    expect(parseLrcToLines("[ar:歌手]\n\n[00:01.00]有效\n纯文本")).toEqual([{ time: 1000, text: "有效" }]);
  });
});

describe("查询词生成", () => {
  test("原始完整歌名永远是 q0，标签只影响兜底 query", () => {
    const title = "歌姬失格【Hi-res】在百万豪装录音棚大声听 4k画质 【本家投稿】[MV]";
    const queries = buildSearchQueries(title, "ピノキオピー");

    expect(queries[0]).toEqual({ query: title, type: "original" });
    expect(queries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(queries).toContainEqual({ query: "歌姬失格 ピノキオピー", type: "mainArtist" });
    expect(queries.some(query => query.type !== "original" && /Hi-res/i.test(query.query))).toBe(false);
    expect(queries.some(query => query.type !== "original" && /百万豪装|4k画质|本家投稿|MV/.test(query.query))).toBe(
      false,
    );
  });

  test("含 feat 或 prod 的标题保留去标签后的兜底词", () => {
    for (const credit of ["feat.", "prod."]) {
      const title = `【本家投稿】東京真中 - フォーモ ${credit} 重音テト`;
      expect(buildSearchQueries(title, "東京真中")).toContainEqual({
        query: `東京真中 - フォーモ ${credit} 重音テト`,
        type: "main",
      });
      expect(extractCoreTitle(title)).not.toContain("本家投稿");
    }
    expect(buildSearchQueries("【MV】AMV 主题曲")).toContainEqual({ query: "AMV 主题曲", type: "main" });
    expect(buildSearchQueries("【MV】歌名 AMV")).toContainEqual({ query: "歌名 AMV", type: "main" });
  });

  test("整首标题都是标签时，仍保留原始查询，不生成标签兜底词", () => {
    const title = "【Hi-res】在百万豪装录音棚大声听 4k画质 【本家投稿】[MV]";

    expect(buildSearchQueries(title, "歌手")).toEqual([{ query: title, type: "original" }]);
  });

  test("日推歌单 / 循环歌单作为标签过滤，不进入兜底 query", () => {
    const dailyQueries = buildSearchQueries("歌姬失格【日推歌单】", "歌手");
    expect(dailyQueries[0]).toEqual({ query: "歌姬失格【日推歌单】", type: "original" });
    expect(dailyQueries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(dailyQueries.some(query => query.type !== "original" && query.query.includes("日推歌单"))).toBe(false);

    const loopQueries = buildSearchQueries("歌姬失格 循环歌单", "歌手");
    expect(loopQueries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(loopQueries.some(query => query.type !== "original" && query.query.includes("循环歌单"))).toBe(false);
  });

  test("《正式别名》括号内容作为有效副标题优先", () => {
    expect(buildSearchQueries("《正式别名》")).toEqual([
      { query: "《正式别名》", type: "original" },
      { query: "正式别名", type: "bracket" },
    ]);
  });

  test("版本词不单独优先，但保留在去括号 query 里", () => {
    const queries = buildSearchQueries("歌姬失格（Live版）", "歌手");

    expect(queries.some(query => query.type === "bracket" && query.query.includes("Live"))).toBe(false);
    expect(queries.some(query => query.type === "unbracketed" && query.query.includes("Live"))).toBe(true);

    const accompanimentQueries = buildSearchQueries("歌姬失格（伴奏）", "歌手");
    expect(accompanimentQueries.some(query => query.type === "bracket" && query.query.includes("伴奏"))).toBe(false);
    expect(accompanimentQueries.some(query => query.type === "unbracketed" && query.query.includes("伴奏"))).toBe(true);
  });

  test("多个括号时正式书名号优先于【】标签", () => {
    const bracketQueries = buildSearchQueries("【初音ミク】《歌姬失格》")
      .filter(query => query.type === "bracket")
      .map(query => query.query);

    expect(bracketQueries[0]).toBe("歌姬失格");
  });

  test("歌名本身叫《4K》《MV》时不能被当标签过滤", () => {
    expect(extractCoreTitle("《4K》")).toBe("4k");
    expect(buildSearchQueries("《4K》")).toContainEqual({ query: "4K", type: "bracket" });

    expect(extractCoreTitle("《MV》")).toBe("mv");
    expect(buildSearchQueries("《MV》")).toContainEqual({ query: "MV", type: "bracket" });
  });

  test("主标题存在时，正式括号里的 4K/MV 仍按标签处理", () => {
    const queries = buildSearchQueries("歌姬失格《4K》[MV]");

    expect(queries[0]).toEqual({ query: "歌姬失格《4K》[MV]", type: "original" });
    expect(queries).toContainEqual({ query: "歌姬失格", type: "main" });
    expect(queries.some(query => query.type === "bracket")).toBe(false);
  });

  test("全角/半角、大小写与连字符归一化", () => {
    expect(extractCoreTitle("Ｈｉ－Ｒｅｓ")).toBe("hires");
    expect(extractCoreTitle("歌姬失格【Ｈｉ－Ｒｅｓ】")).toBe("歌姬失格");
    expect(extractCoreTitle("GEKIJOU SHIKKAKU")).toBe("gekijoushikkaku");
  });

  test("命中标签可记录到日志", () => {
    expect(getMatchedTags("【Hi-res】歌姬失格 4K 高清")).toEqual(expect.arrayContaining(["hi-res", "4k", "高清"]));
  });
});

describe("候选排序与时长选择", () => {
  test("候选第 1 个时长差大、第 3 个时长完全匹配时选第 3 个", () => {
    const candidates = [
      candidate({ id: 1, name: "歌姬失格", duration: 200 }),
      candidate({ id: 2, name: "歌姬失格", duration: 250 }),
      candidate({ id: 3, name: "歌姬失格", duration: 301 }),
      candidate({ id: 4, name: "歌姬失格", duration: 302 }),
    ];
    const scored = rankCandidates(candidates, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(3);
  });

  test("时长相同或非常接近时，歌名相似度更高者优先", () => {
    const title = "歌姬失格（正式别名）";
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 301 }),
      candidate({ id: 2, name: "歌姬失格（正式别名）", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(2);
  });

  test("多个候选时长相同，版本标签匹配者优先", () => {
    const title = "歌姬失格（Live版）";
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 301 }),
      candidate({ id: 2, name: "歌姬失格（Live版）", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(2);
  });

  test("全部已知时长都相差过大时先尝试无时长候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 500 }),
      candidate({ id: 2, name: "歌姬失格", duration: 100 }),
      candidate({ id: 3, name: "歌姬失格", duration: undefined }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    expect(orderCandidates(scored, 301).map(item => item.candidate.id)).toEqual([3, 1, 2]);
  });

  test("无时长候选优先于时长差过大的候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: undefined }),
      candidate({ id: 2, name: "歌姬失格", duration: 500 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(1);
  });

  test("LrcLib 缺少 id 时按歌名/歌手/时长去重，不误合并", () => {
    const first = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });
    const another = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "别的歌",
      source: "lrclib",
    });
    const duplicate = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });
    const differentDuration = candidate({
      artists: ["ピノキオピー"],
      duration: 280,
      id: 0,
      name: "歌姬失格",
      source: "lrclib",
    });

    expect(dedupeCandidates([first, another, duplicate, differentDuration])).toHaveLength(3);
  });

  test("有时长且有效的候选优先于无时长候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: undefined }),
      candidate({ id: 2, name: "歌姬失格", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([2, 1]);
  });

  test("时长差超过 30 秒的候选基本排除", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 100 }),
      candidate({ id: 2, name: "歌姬失格", duration: 280 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(2);
  });

  test("标签名候选不能因为命中标签就被当作歌名命中", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "MV" }), candidate({ id: 2, name: "录音棚" }), candidate({ id: 3, name: "歌姬失格" })],
      { title: "录音棚 歌姬失格" },
    );

    expect(scored.map(item => item.candidate.id)).toEqual([3]);
  });

  test("歌名自身带 feat. 时不能被标签过滤误杀", () => {
    const scored = rankCandidates(
      [
        candidate({
          artists: ["東京真中"],
          duration: 143,
          id: 3419957257,
          name: "フォーモ feat. 重音テト",
        }),
      ],
      { duration: 143, title: "【本家投稿】東京真中 - フォーモ feat. 重音テト" },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(3419957257);
  });

  test("歌名本身就叫 4K 时仍能命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "4K" })], { title: "《4K》" });

    expect(scored).toHaveLength(1);
  });

  test("全角歌名与半角候选可命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "abc" })], { title: "ＡＢＣ" });

    expect(scored).toHaveLength(1);
  });

  test("简繁字形歌名可命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "世界線", duration: 189 })], {
      duration: 189,
      title: "【本家投稿】世界线 - クワガタP feat. 初音ミク",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(1);
  });

  test("连字符歌名生成纯主歌名兜底查询", () => {
    expect(buildSearchQueries("力量 - 王力宏", "")).toContainEqual({ query: "力量", type: "main" });
    expect(buildSearchQueries("戏子浪花（抖音版）- 李章辉", "")).toContainEqual({ query: "戏子浪花", type: "main" });
    expect(buildSearchQueries("说话 feat. 周杰伦", "")).toContainEqual({ query: "说话", type: "main" });
    expect(buildSearchQueries("春兰菇凉（小妹 cover）- Habrtibt", "")).toContainEqual({
      query: "春兰菇凉",
      type: "main",
    });
  });

  test("时长 1 秒差候选在短歌时长内优先", () => {
    const candidates = [
      candidate({ id: 1, name: "歌姬失格", duration: 188 }),
      candidate({ id: 2, name: "歌姬失格", duration: 200 }),
      candidate({ id: 3, name: "歌姬失格", duration: 190 }),
    ];
    const scored = rankCandidates(candidates, { duration: 189, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 189);

    expect(ordered[0].candidate.id).toBe(1);
  });
});

describe("getLyricsAuto 搜索流程", () => {
  test("q0 高置信命中时不再执行兜底搜索", async () => {
    const title = "【Hi-res】《歌姬失格》[MV] 在百万豪装录音棚大声听 4k画质";
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "歌姬失格", duration: 301_000 }] },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledTimes(1);
    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchLrclibLyrics).not.toHaveBeenCalled();
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 结果歌名带 feat. 时不会被过滤误杀", async () => {
    const title = "【本家投稿】東京真中 - フォーモ feat. 重音テト";

    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          {
            id: 3419957257,
            name: "フォーモ feat. 重音テト",
            artists: [{ name: "東京真中" }],
            duration: 143_000,
          },
        ],
      },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 143,
      artist: "東京真中",
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledTimes(1);
    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 3419957257 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 无结果后，优先使用括号内歌名 q1", async () => {
    const title = "【Hi-res】《歌姬失格》[MV] 在百万豪装录音棚大声听 4k画质";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === title ? { result: { songs: [] } } : { result: { songs: [{ id: 2, name: "歌姬失格", duration: 301_000 }] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, bvid: "BV1", cid: "1", duration: 301 });

    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(1, {
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(2, {
      s: "歌姬失格",
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("含 feat 的原始查询无结果时使用去标签查询", async () => {
    const title = "【本家投稿】東京真中 - フォーモ feat. 重音テト";
    const fallback = "東京真中 - フォーモ feat. 重音テト";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === fallback
        ? { result: { songs: [{ id: 7, name: "フォーモ feat. 重音テト", duration: 143_000 }] } }
        : { result: { songs: [] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, duration: 143, artist: "東京真中" });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({ s: fallback, type: 1, limit: 20, offset: 0 });
    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 7 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 只有低置信结果时继续用兜底 query", async () => {
    const title = "歌姬失格 4K";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === title
        ? { result: { songs: [{ id: 1, name: "完全无关", duration: 301_000 }] } }
        : { result: { songs: [{ id: 2, name: "歌姬失格", duration: 301_000 }] } },
    );

    const result = await getLyricsAuto({ params: { cid: 1 }, keyword: title, bvid: "BV1", cid: "1", duration: 301 });

    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(1, {
      s: title,
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.searchNeteaseSongs).toHaveBeenNthCalledWith(2, {
      s: "歌姬失格",
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("网易云 q0 无结果时使用 LrcLib q0", async () => {
    electronMock.searchLrclibLyrics.mockResolvedValue([
      { artistName: "ピノキオピー", duration: 301, id: 9, syncedLyrics: LRC, trackName: "歌姬失格" },
    ]);

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("q0 多个候选中选时长最接近的", async () => {
    const fetchedIds: number[] = [];
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "歌姬失格", duration: 200_000 },
          { id: 2, name: "歌姬失格", duration: 250_000 },
          { id: 3, name: "歌姬失格", duration: 301_000 },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => {
      fetchedIds.push(id);

      return { lrc: { lyric: LRC } };
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(fetchedIds).toEqual([3]);
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });
});

describe("机器翻译兜底", () => {
  beforeEach(() => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "歌姬失格", duration: 301_000 }] },
    });
  });

  test("源歌词无自带翻译且原文非中文时，逐行机器翻译并缓存", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]Hello world\n[00:03.00]Goodbye" } });
    electronMock.translateLyrics.mockResolvedValue(["你好世界", "再见"]);

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(electronMock.translateLyrics).toHaveBeenCalledWith(["Hello world", "Goodbye"]);
    expect(result?.tLyrics).toEqual([
      { time: 1000, text: "你好世界" },
      { time: 3000, text: "再见" },
    ]);
    expect(electronMock.setStore).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        "BV1-1": expect.objectContaining({ tLyrics: "[00:01.000]你好世界\n[00:03.000]再见" }),
      }),
    );
  });

  test("自带翻译时优先使用官方翻译，不调用机器翻译", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]Hello world" },
      tlyric: { lyric: "[00:01.00]官方翻译" },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
    expect(result?.tLyrics).toEqual([{ time: 1000, text: "官方翻译" }]);
  });

  test("中文歌词不触发机器翻译", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: LRC } });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
    expect(result?.tLyrics).toEqual([]);
  });

  test("机器翻译失败时歌词照常返回，翻译为空", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]Hello world" } });
    electronMock.translateLyrics.mockRejectedValue(new Error("network down"));

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "Hello world" }]);
    expect(result?.tLyrics).toEqual([]);
  });
});
