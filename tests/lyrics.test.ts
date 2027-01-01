import { beforeEach, describe, expect, test, vi } from "vitest";

import {
  decodeLyricEntities,
  ensureLyricsTranslation,
  getBiliMusicRatio,
  getExternalPlaylistBoundLyrics,
  getLyricsAuto,
  getLyricsByBili,
  parseLrcToLines,
} from "@/components/lyrics/get-lyrics";
import {
  buildSearchQueries,
  dedupeCandidates,
  extractCoreTitle,
  getMatchedTags,
  type LyricsCandidate,
  orderCandidates,
  rankCandidates,
  rankFallbackCandidates,
  stageOfQuery,
} from "@/components/lyrics/lyric-match";
import { getWebPlayerInfo } from "@/service/web-player";

vi.mock("@/service/web-player", () => ({
  getWebPlayerInfo: vi.fn(),
}));

vi.mock("@/service/ai-lyrics", () => ({
  getLyric: vi.fn(),
}));

const electronMock = {
  getKugouLyrics: vi.fn(),
  getNeteaseLyrics: vi.fn(),
  getQQMusicLyrics: vi.fn(),
  getLyricsCacheEntry: vi.fn(),
  searchKugouSongs: vi.fn(),
  searchNeteaseSongs: vi.fn(),
  searchQQMusicSongs: vi.fn(),
  setLyricsCacheEntry: vi.fn(),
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
  electronMock.getKugouLyrics.mockResolvedValue({});
  electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: LRC } });
  electronMock.getQQMusicLyrics.mockResolvedValue({});
  electronMock.getLyricsCacheEntry.mockResolvedValue(undefined);
  electronMock.searchKugouSongs.mockResolvedValue({ data: { lists: [] } });
  electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
  electronMock.searchQQMusicSongs.mockResolvedValue({ data: { song: { list: [] } } });
  electronMock.setLyricsCacheEntry.mockResolvedValue(undefined);
  electronMock.translateLyrics.mockResolvedValue([]);
});

describe("B 站字幕音乐占位过滤", () => {
  test("按占位文本判定音乐段（按时间占比）", () => {
    const ratio = getBiliMusicRatio([
      { content: "音乐", from: 0, to: 60 },
      { content: "歌词一句", from: 60, to: 90 },
    ]);

    // 音乐 60s / 总 90s
    expect(ratio).toBeCloseTo(60 / 90, 5);
  });

  test("正常歌词的 music 置信度再高也不算音乐", () => {
    // 关键回归：body[].music 是置信度，正常歌词也接近 1，不能当音乐概率用
    const ratio = getBiliMusicRatio([
      { content: "歌姬失格", from: 0, to: 100, music: 0.9999999 } as any,
      { content: "作词 : ピノキオピー", from: 100, to: 200, music: 0.9999999 } as any,
    ]);

    expect(ratio).toBe(0);
  });

  test("没有括号和标点时也能识别占位文本", () => {
    const ratio = getBiliMusicRatio([
      { content: "♪♪♪", from: 0, to: 30 },
      { content: "（音乐）", from: 30, to: 50 },
      { content: "[BGM]", from: 50, to: 60 },
      { content: "歌姬失格", from: 60, to: 100 },
    ]);

    expect(ratio).toBeCloseTo(60 / 100, 5);
  });

  test("缺时间戳的音乐行不会被漏判", () => {
    // 整段都是音乐但没有 from/to：按行数判断，比例应为 1
    const ratio = getBiliMusicRatio([{ content: "音乐" }, { content: "纯音乐" }]);

    expect(ratio).toBe(1);
  });

  test("缺时间戳的行按平均行时长参与比例", () => {
    const ratio = getBiliMusicRatio([
      { content: "歌词", from: 0, to: 20 },
      { content: "音乐" }, // 无时间戳，按 20s 折算
    ]);

    expect(ratio).toBeCloseTo(20 / 40, 5);
  });

  test("多语言占位词都能识别", () => {
    const placeholders = [
      "音乐",
      "純音樂",
      "音楽",
      "음악",
      "Music",
      "Background Music",
      "Instrumental",
      "Musique",
      "Musik",
      "Música",
      "Muziek",
      "Музыка",
      "Nhạc",
      "เพลง",
      "Soundtrack",
      "（音乐）",
      "[Music]",
      "♪♪♪",
    ];

    for (const content of placeholders) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(1);
    }
  });

  test("含音乐词根的正常歌词不被误判", () => {
    const lyrics = ["音乐响起的瞬间", "I love this music", "Musical chairs", "音楽を聴く", "뮤지컬 배우"];

    for (const content of lyrics) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(0);
    }
  });

  test("各种音乐符号都算占位", () => {
    const symbols = ["♫", "♫♫♫", "♫ ♫", "（♫）", "[♫]", "♪", "♪♪♪", "♬", "♩", "🎵", "🎶", "🎼", "♭", "♯", "𝄞"];

    for (const content of symbols) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(1);
    }

    // 符号夹着占位词也算
    expect(getBiliMusicRatio([{ content: "♫ 音乐 ♫", from: 0, to: 10 }])).toBe(1);
    expect(getBiliMusicRatio([{ content: "♫BGM♫", from: 0, to: 10 }])).toBe(1);
  });

  test("整段都是音乐时比例为 1", () => {
    const ratio = getBiliMusicRatio([
      { content: "音乐", from: 0, to: 30 },
      { content: "纯音乐", from: 30, to: 70 },
    ]);

    expect(ratio).toBe(1);
  });

  test("正常歌词夹一句音乐时低于 40%", () => {
    const ratio = getBiliMusicRatio([
      { content: "音乐", from: 0, to: 10 },
      { content: "歌姬失格", from: 10, to: 30 },
      { content: "作词 : ピノキオピー", from: 30, to: 50 },
      { content: "突然ですが", from: 50, to: 70 },
    ]);

    expect(ratio).toBeLessThan(0.4);
  });

  test("含「音乐」字样的正常歌词不算占位", () => {
    const ratio = getBiliMusicRatio([
      { content: "音乐响起的瞬间", from: 0, to: 30 },
      { content: "音乐是我的全部", from: 30, to: 60 },
    ]);

    expect(ratio).toBe(0);
  });

  test("整句纯音乐说明也判定为占位", () => {
    // B 站 AI 字幕整首没词时常写整句说明，而不是只写「音乐」
    const statements = [
      "此歌曲为没有填词的纯音乐，请您欣赏",
      "此歌曲为没有填词的纯音乐,请您欣赏",
      "本歌曲为纯音乐，请欣赏",
      "纯音乐，请欣赏",
      "该歌曲为纯音乐",
      "以下为纯音乐",
      "纯音乐，无歌词",
      "暂无歌词",
      "无歌词",
    ];

    for (const content of statements) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(1);
    }
  });

  test("占位词拼接与中英混写也能识别", () => {
    const mixed = ["音乐 Music", "Music 音乐", "BGM：音乐", "Instrumental Music", "♪ 音乐 ♪ 纯音乐"];

    for (const content of mixed) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(1);
    }
  });

  test("正常歌词里的音乐词与系动词不误判", () => {
    const lyrics = ["音乐响起的瞬间", "纯音乐的夜晚", "I love this music", "音乐是我的全部"];

    for (const content of lyrics) {
      expect(getBiliMusicRatio([{ content, from: 0, to: 10 }])).toBe(0);
    }
  });

  test("音乐占比超过 40% 时 getLyricsByBili 返回 null", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: { subtitle: { subtitles: [{ subtitle_url: "//subtitle.test/a.json" }] } },
    } as any);

    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({
      body: [
        { content: "音乐", from: 0, to: 40 },
        { content: "音乐", from: 40, to: 80 },
        { content: "歌姬失格", from: 80, to: 90 },
      ],
    } as any);

    await expect(getLyricsByBili({ cid: 1 })).resolves.toBeNull();
  });

  test("正常歌词字幕仍然采用，音乐段不作为歌词行", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: { subtitle: { subtitles: [{ subtitle_url: "//subtitle.test/a.json" }] } },
    } as any);

    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({
      body: [
        { content: "音乐", from: 0, to: 5 },
        { content: "歌姬失格", from: 5, to: 10 },
        { content: "作词 : ピノキオピー", from: 10, to: 30 },
      ],
    } as any);

    const result = await getLyricsByBili({ cid: 1 });

    expect(result).toEqual([
      { time: 5000, text: "歌姬失格" },
      { time: 10000, text: "作词 : ピノキオピー" },
    ]);
  });

  test("有 UP 主上传字幕时优先采用，不取排在前面的 AI 字幕", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: {
        subtitle: {
          subtitles: [
            { lan: "ai-zh", type: 1, ai_type: 0, subtitle_url: "//subtitle.test/ai-zh.json" },
            { lan: "zh-CN", type: 0, subtitle_url: "//subtitle.test/manual.json" },
          ],
        },
      },
    } as any);

    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({ body: [{ content: "歌姬失格", from: 1, to: 3 }] } as any);

    await getLyricsByBili({ cid: 1 });

    expect(getLyric).toHaveBeenCalledWith("//subtitle.test/manual.json");
  });

  test("只有 AI 字幕时取识别原文，不取 AI 机翻", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: {
        subtitle: {
          subtitles: [
            { lan: "ai-en", type: 1, ai_type: 1, subtitle_url: "//subtitle.test/ai-en.json" },
            { lan: "ai-zh", type: 1, ai_type: 0, subtitle_url: "", subtitle_url_v2: "//subtitle.test/ai-zh.json" },
          ],
        },
      },
    } as any);

    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({ body: [{ content: "歌姬失格", from: 1, to: 3 }] } as any);

    await getLyricsByBili({ cid: 1 });

    expect(getLyric).toHaveBeenCalledWith("//subtitle.test/ai-zh.json");
  });

  test("只剩 AI 机翻字幕时不采用，交给音乐平台", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: {
        subtitle: {
          subtitles: [{ lan: "ai-en", type: 1, ai_type: 1, subtitle_url: "//subtitle.test/ai-en.json" }],
        },
      },
    } as any);

    const { getLyric } = await import("@/service/ai-lyrics");

    await expect(getLyricsByBili({ cid: 1 })).resolves.toBeNull();
    expect(getLyric).not.toHaveBeenCalled();
  });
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
  test("查询词按四阶段归属：完整标题 / 括号内 / 去括号正文 / 分隔符两边", () => {
    expect(stageOfQuery("original")).toBe(1);
    expect(stageOfQuery("bracket")).toBe(2);
    expect(stageOfQuery("main")).toBe(3);
    expect(stageOfQuery("unbracketed")).toBe(3);
    expect(stageOfQuery("mainArtist")).toBe(3);
    expect(stageOfQuery("slashSplit")).toBe(4);
  });

  test("B 站标题带括号时补一条 UP 主名查询，找回只有平台原名的歌曲", () => {
    const queries = buildSearchQueries("【初音ミク】你听见了吗。？(ねえ。？) / 【本家投稿】", "Nemuinu_official");

    expect(queries).toContainEqual({ query: "Nemuinu", type: "mainArtist" });
  });

  test("“/” 分隔符两边生成第四阶段查询词", () => {
    // 歌手已知时，分隔符另一边是歌手名就跳过，避免搜出歌手全部作品
    const withArtist = buildSearchQueries("オーソドキシー / 無來【本家投稿】", "無來");
    expect(withArtist).toContainEqual({ query: "オーソドキシー", type: "slashSplit" });
    expect(withArtist.some(query => query.type === "slashSplit" && query.query === "無來")).toBe(false);

    // 歌手未知时两边都搜
    const withoutArtist = buildSearchQueries("オーソドキシー / 無來【本家投稿】");
    expect(withoutArtist).toContainEqual({ query: "オーソドキシー", type: "slashSplit" });
    expect(withoutArtist).toContainEqual({ query: "無來", type: "slashSplit" });
  });

  test("全角 ／ 也能拆分", () => {
    const queries = buildSearchQueries("歌名Ａ／歌名Ｂ");

    expect(queries).toContainEqual({ query: "歌名Ａ", type: "slashSplit" });
    expect(queries).toContainEqual({ query: "歌名Ｂ", type: "slashSplit" });
  });

  test("没有空格的半角 / 不拆，避免拆坏 AC/DC 这类名字", () => {
    const queries = buildSearchQueries("AC/DC Thunderstruck");

    expect(queries.some(query => query.type === "slashSplit")).toBe(false);
  });

  test("分隔符两边是标签或版本词时不单独搜索", () => {
    const queries = buildSearchQueries("歌名 / 伴奏", "歌手");

    expect(queries.some(query => query.type === "slashSplit" && query.query === "伴奏")).toBe(false);
  });

  test("拆分片段必须出现在候选歌名开头，避免搜歌姬名命中别人的歌", () => {
    const candidate = (name: string, query: string): LyricsCandidate => ({
      artists: [],
      duration: 200,
      id: name.length,
      name,
      query,
      queryType: "slashSplit",
      source: "netease",
    });

    // 真实误判：`0好感度 / 重音テト` 用歌姬名搜到了同歌姬的另一首歌
    const wrong = rankCandidates([candidate("スプリットダンス / 初音ミク・重音テト", "重音テト")], {
      artist: "sasaki__official",
      duration: 136,
      title: "【官方投稿】0好感度〈Full ver.〉/重音テト",
    });
    expect(wrong).toHaveLength(0);

    // 歌名在开头的拆分片段正常通过
    const right = rankCandidates([candidate("オーソドキシー", "オーソドキシー")], {
      artist: "mopi_official",
      duration: 194,
      title: "オーソドキシー / 無來【本家投稿】",
    });
    expect(right).toHaveLength(1);
  });

  test("〖〗〔〕括号按标签处理，不污染主标题", () => {
    const queries = buildSearchQueries("〖本家投稿〗MOONSTRAY - クワガタP feat. 重音テト", "クワガタP");
    const mainQueries = queries.filter(query => query.type === "main").map(query => query.query);

    expect(mainQueries).toContain("MOONSTRAY");
    expect(queries.some(query => query.type !== "original" && query.query.includes("本家投稿"))).toBe(false);
  });

  test("参与标注无空格 / 全角空格也能剥离", () => {
    const noSpace = buildSearchQueries("［官方投稿］求＆影　ft.重音テト").map(query => query.query);
    expect(noSpace).toContain("求＆影");

    const featuring = buildSearchQueries("歌名 featuring 某人").map(query => query.query);
    expect(featuring).toContain("歌名");
  });

  test("分隔段各自剥离参与标注后才参与相似度比较", () => {
    const ranked = rankCandidates(
      [{ artists: [], duration: 179.4, id: 1, name: "ゆめ", query: "x", queryType: "main", source: "netease" }],
      { duration: 180, title: "【纸绘MV】d0tc0mmie - ゆめ feat 重音テト, 重音テトSV" },
    );

    expect(ranked).toHaveLength(1);
    expect(ranked[0].nameSimilarity).toBe(1);
  });

  test("单字 CJK 标题生成查询，单字符拉丁不生成", () => {
    const cjk = buildSearchQueries("心", "歌手A");
    expect(cjk[0]).toEqual({ query: "心", type: "original" });
    expect(cjk).toContainEqual({ query: "心 歌手A", type: "mainArtist" });

    const latin = buildSearchQueries("A");
    expect(latin).toHaveLength(0);
  });

  test("括号查询命中的候选，用查询词参与相似度判定", () => {
    // 真实案例：歌名在【】里，主标题是「第一季片头曲完整版」这类描述
    const ranked = rankCandidates(
      [
        {
          artists: ["白鲨JAWS"],
          duration: 174.4,
          id: 1,
          name: "Dive Back In Time",
          query: "Dive Back In Time",
          queryType: "bracket",
          source: "netease",
        },
      ],
      { duration: 172, title: "《时光代理人》第一季片头曲完整版【Dive Back In Time】-白鲨JAWS【Hi-Res无损】" },
    );

    expect(ranked).toHaveLength(1);
    expect(ranked[0].nameSimilarity).toBe(1);
  });

  test("括号查询词只是描述词时不算命中（不在候选名开头）", () => {
    const ranked = rankCandidates(
      [
        {
          artists: [],
          duration: 194,
          id: 2,
          name: "叛",
          query: "原创曲",
          queryType: "bracket",
          source: "netease",
        },
      ],
      { duration: 194, title: "【原创曲】某首歌" },
    );

    expect(ranked).toHaveLength(0);
  });

  test("目标不是伴奏版时排除纯伴奏候选", () => {
    const instrumental: LyricsCandidate = {
      artists: [],
      duration: 181,
      id: 3,
      name: "OverThink (伴奏)",
      query: "OverThink",
      queryType: "bracket",
      source: "netease",
    };
    const normal: LyricsCandidate = { ...instrumental, id: 4, name: "OverThink" };

    const ranked = rankCandidates([instrumental, normal], { duration: 182, title: "【OverThink】-饭卡" });

    expect(ranked.map(item => item.candidate.id)).toEqual([4]);

    // 目标本身要伴奏版时不排除
    const wantsInstrumental = rankCandidates([instrumental], { duration: 182, title: "【OverThink】伴奏" });
    expect(wantsInstrumental).toHaveLength(1);
  });

  test("「原创」作为投稿描述词被过滤", () => {
    const queries = buildSearchQueries("【洛天依原创】回避症候群");
    expect(queries.some(query => query.type === "bracket" && query.query.includes("原创"))).toBe(false);
    expect(queries.map(query => query.query)).toContain("回避症候群");
  });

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

  test("书名号里的歌名与演唱者同名时仍作为歌名查询", () => {
    // 真实案例：歌名就叫《Miku》，但 miku 也是演唱者名，不能因此被过滤掉
    const title = "【4k 120fps HDR Hi-Res】超丝滑！超高清！《Miku》补帧！";

    expect(buildSearchQueries(title)).toContainEqual({ query: "Miku", type: "bracket" });
    expect(extractCoreTitle(title)).toContain("miku");

    // 其他括号里的演唱者名仍被排除
    expect(buildSearchQueries("【初音ミク】你听见了吗").some(query => query.query === "初音ミク")).toBe(false);
  });

  test("标题里没有别的歌名时，与演唱者同名的括号仍作为歌名查询兜底", () => {
    expect(buildSearchQueries("【Miku】")).toContainEqual({ query: "Miku", type: "bracket" });
    expect(buildSearchQueries("【初音ミク】")).toContainEqual({ query: "初音ミク", type: "bracket" });

    // 有别的歌名可搜时照旧把演唱者括号剔除，避免搜出歌手的其他歌
    const withOtherName = buildSearchQueries("【初音ミク】《歌姬失格》");
    expect(withOtherName).toContainEqual({ query: "歌姬失格", type: "bracket" });
    expect(withOtherName.some(query => query.query === "初音ミク")).toBe(false);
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
  test("「歌手 - 歌名」和「歌名 - 歌手」两个方向都生成查询", () => {
    // 方向相反的两种真实标题都必须能搜到
    const artistFirst = buildSearchQueries("【本家投稿】 [MV] Noir - SUP3RN0V4 / 重音テトSV", "Noir_诺亚尔");
    expect(artistFirst).toContainEqual({ query: "SUP3RN0V4 / 重音テトSV", type: "main" });

    const songFirst = buildSearchQueries(
      "【本家】月が綺麗ねと言われたい！ - 初音ミク【カササギ】",
      "カササギ_柿崎ユウタ",
    );
    expect(songFirst).toContainEqual({ query: "月が綺麗ねと言われたい！", type: "main" });

    // 演唱者段不会被当成歌名查询
    expect(songFirst.some(query => query.query === "初音ミク")).toBe(false);
  });

  test("单段标题不会被额外拆出重复查询", () => {
    // 只应保留原始查询和去标签后的主查询，不应因为连字符逻辑多出无关查询
    const queries = buildSearchQueries("歌姬失格");
    expect(queries[0]).toEqual({ query: "歌姬失格", type: "original" });
    // 归一化后都是同一个歌名（大小写/符号差异不算新查询）
    expect(queries.map(query => query.query.replace(/\s+/g, ""))).toEqual(expect.arrayContaining(["歌姬失格"]));
  });

  test("NFD 假名与数学字母标题能对上平台 NFC 歌名", () => {
    // B 站标题 `月が綺麗ね` 是 NFD（か + U+3099），平台是 NFC `月が綺麗ね`
    expect(extractCoreTitle("月が綺麗ねと言われたい！")).toBe(extractCoreTitle("月が綺麗ねと言われたい！"));
    // 数学字母 𝟰𝗞 归一化后应被当成 4K 标签
    expect(getMatchedTags("【𝟰𝗞𝟲𝟬𝗛𝗶𝗥𝗲𝘀】千本樱")).toEqual(expect.arrayContaining(["4k"]));
  });

  test("日文新字体与简体标题可以互相命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "千本桜", duration: 252.5 })], {
      title: "千本樱 初音ミク",
      duration: 253,
    });

    expect(scored[0]?.nameSimilarity).toBe(1);
  });

  test("日文新字体「姫」与简体「姬」互相命中", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "歌姫失格", duration: 301 })], {
      duration: 301,
      title: "歌姬失格",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].nameSimilarity).toBe(1);
  });

  test("长标题用首段歌名参与匹配", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "千本桜", duration: 252.5 })], {
      title: "【𝟰𝗞𝟲𝟬𝗛𝗶𝗥𝗲𝘀】千本樱 初音ミク 中日双语附罗马音 黒うさP 初音未来 20110917",
      duration: 253,
    });

    expect(scored[0]?.nameSimilarity).toBe(1);
  });

  test("演唱者名不会被当成歌名或查询词", () => {
    const queries = buildSearchQueries("【初音ミク】你听见了吗。？(ねえ。？) / 【本家投稿】", "Nemuinu_official");

    expect(queries.some(query => query.query === "初音ミク")).toBe(false);

    const scored = rankCandidates([candidate({ id: 1, name: "初音ミクの消失", duration: 289 })], {
      title: "【本家投稿】×××イド/初音ミク",
      artist: "ならしの-Narashino-",
      duration: 117,
    });
    expect(scored).toEqual([]);
  });

  test("Official Video 这类标签不再被当成歌名查询", () => {
    const queries = buildSearchQueries("風の名前 (风之名) / MIMI feat. ヰ世界情緒【Official Video】", "MIMI_music");

    expect(queries.some(query => query.query === "Official Video")).toBe(false);
  });

  test("UP 主名去掉 _official 后缀后参与歌手查询", () => {
    const queries = buildSearchQueries("0好感度〈Full ver.〉/重音テト", "sasaki__official");

    expect(queries).toContainEqual({ query: "0好感度 sasaki", type: "mainArtist" });
  });

  test("同歌手 + 时长一致时，跨语言译名也能被兜底选中", () => {
    const scored = rankFallbackCandidates(
      [
        candidate({
          id: 1,
          name: "0ハート (feat. 重音テト) [Full Ver.]",
          artists: ["sasaki", "重音テト"],
          duration: 135.6,
        }),
      ],
      { title: "【官方投稿】0好感度〈Full ver.〉/重音テト", artist: "sasaki__official", duration: 136 },
    );

    expect(scored[0]?.candidate.id).toBe(1);
  });

  test("同歌手同时长的无关歌曲不会被兜底误选", () => {
    const scored = rankFallbackCandidates(
      [
        candidate({ id: 1, name: "MALEFICE.618", artists: ["sasaki"], duration: 136 }),
        candidate({ id: 2, name: "0ハート (feat. 重音テト) [Full Ver.]", artists: ["sasaki"], duration: 135.6 }),
      ],
      { title: "【官方投稿】0好感度〈Full ver.〉/重音テト", artist: "sasaki__official", duration: 136 },
    );

    expect(scored.map(item => item.candidate.id)).toEqual([2]);
  });

  test("低置信兜底优先尝试歌手匹配的候选", () => {
    const wrong = candidate({ artists: ["别人"], duration: 200, id: 1, name: "Test Song" });
    const right = candidate({ artists: ["Singer"], duration: 200, id: 2, name: "Test Song Extended" });
    const ranked = rankFallbackCandidates([wrong, right], { artist: "Singer", duration: 200, title: "Test Song" });

    expect(ranked.map(item => item.candidate.id)).toEqual([2, 1]);
  });

  test("翻唱 / 中文填词版本不会被选为原曲歌词", () => {
    const scored = rankCandidates(
      [
        candidate({ id: 1, name: "处刑鼓掌（中文填词）", duration: 194 }),
        candidate({ id: 2, name: "处刑鼓掌", duration: 191 }),
      ],
      { title: "【本家投稿】处刑鼓掌 / Kasane teto", duration: 192 },
    );

    expect(scored.map(item => item.candidate.id)).toEqual([2]);
  });

  test("所有候选只有署名/纯音乐占位时，采用置信度最高的一份展示，不写缓存也不机翻", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "歌姬失格", artists: [{ name: "某人" }], duration: 301_000 }] },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:00.00] 作曲 : ZUN\n[00:01.00] 编曲 : 玄女柳娟\n[00:05.00]纯音乐，请欣赏" },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics).toEqual([
      { time: 0, text: "作曲 : ZUN" },
      { time: 1000, text: "编曲 : 玄女柳娟" },
      { time: 5000, text: "纯音乐，请欣赏" },
    ]);
    expect(result?.tLyrics).toEqual([]);
    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("占位候选优先跳过，后面有真歌词的候选仍被选中", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "歌姬失格", artists: [{ name: "某人" }], duration: 301_000 },
          { id: 2, name: "歌姬失格", artists: [{ name: "某人" }], duration: 302_000 },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => ({
      lrc: { lyric: id === 1 ? "[00:00.00] 作曲 : ZUN\n[00:05.00]纯音乐，请欣赏" : LRC },
    }));

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("多个占位候选时取时长最接近的", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "歌姬失格", artists: [{ name: "某人" }], duration: 200_000 },
          { id: 2, name: "歌姬失格", artists: [{ name: "某人" }], duration: 301_000 },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => ({
      lrc: { lyric: `[00:00.00] 作曲 : ${id === 1 ? "旧的" : "新头"}\n[00:05.00]纯音乐，请欣赏` },
    }));

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(result?.lyrics[0]).toEqual({ time: 0, text: "作曲 : 新头" });
  });

  test("低置信兜底池里的纯音乐占位不展示，避免同名不同歌误显示", async () => {
    // 真实案例：DECO*27 - Gesture feat. 初音未来 正常阶段没有合格候选，
    // 低置信兜底里混进 yandoo 的同名纯音乐 Gesture（时长差 20s、歌手不匹配）
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ id: 1, name: "Alpha Song", artists: [{ name: "别人" }], duration: 260_000 }],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:05.00]纯音乐，请欣赏" },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Alpha Song",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    expect(result).toBeNull();
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("英文标题可通过翻译匹配平台条目的中文译名，拿到真实歌词", async () => {
    // 真实案例：B 站标题 DECO*27 - Gesture feat. 初音未来，
    // 网易云条目是 ジェスチャ (feat. 初音ミク)，transNames 为 ["手势"]
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "Gesture", artists: [{ name: "yandoo" }], duration: 181_090 },
          {
            id: 2,
            name: "ジェスチャ (feat. 初音ミク)",
            artists: [{ name: "DECO*27" }, { name: "初音ミク" }],
            duration: 158_293,
            transNames: ["手势"],
          },
        ],
      },
    });
    electronMock.translateLyrics.mockImplementation(async (texts: string[]) =>
      texts.map(text =>
        text.includes("Gesture") && !text.includes("初音") ? text.replaceAll("Gesture", "手势") : text,
      ),
    );
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => ({
      lrc: { lyric: id === 2 ? "[00:01.00]ガンガン鳴らせ" : "[00:05.00]纯音乐，请欣赏" },
    }));

    const result = await getLyricsAuto({
      params: { cid: 43905582263 },
      keyword: "DECO*27 - Gesture feat. 初音未来",
      bvid: "BV1vKyBzZEsL",
      cid: "43905582263",
      duration: 161,
      artist: "DECO27_Official",
    });

    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 2 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "ガンガン鳴らせ" }]);
  });

  test("歌手名写在标题里时，原曲优先于翻唱版本", () => {
    const original = candidate({
      id: 1,
      name: "妄想感傷代償連盟",
      artists: ["DECO*27", "初音ミク"],
      duration: 270.048,
    });
    const cover = candidate({
      id: 2,
      name: "妄想感傷代償連盟 (feat. 宵崎奏&東雲絵名&初音ミク)",
      artists: ["25時、ナイトコードで。", "初音ミク"],
      duration: 267.5,
    });
    const hints = { artist: "阿赫official", duration: 268, title: "【初音ミク】妄想感傷代償連盟【DECO*27】" };
    const scored = rankCandidates([cover, original], hints);

    expect(scored.map(item => item.candidate.id)).toEqual([1, 2]);
    expect(orderCandidates(scored, 268)[0].candidate.id).toBe(1);
  });

  test("歌名完全命中且歌手匹配时，允许 15~30 秒时长差", () => {
    const correct = candidate({ id: 1, name: "ワンダー", artists: ["r-906", "初音ミク"], duration: 180 });
    const wrong = candidate({
      id: 2,
      name: "トンデモワンダーズ",
      artists: ["sasakure.UK", "初音ミク", "KAITO"],
      duration: 195.822,
    });
    const hints = { artist: "r-906_arukuremu", duration: 198, title: "【本家投稿】ワンダー / r-906 feat. 初音ミク" };
    const scored = rankCandidates([wrong, correct], hints);

    expect(orderCandidates(scored, 198)[0].candidate.id).toBe(1);
  });

  test("候选括号里的版本标签参与比较，Remix 条目不被原版别名抢走", () => {
    const remix = candidate({
      id: 1,
      name: "モニタリング (Best Friend Remix)(feat. 初音ミク)",
      artists: ["DECO*27", "初音ミク"],
      duration: 178.382,
      aliases: ["誓见"],
    });
    const original = candidate({
      id: 2,
      name: "モニタリング(feat. 初音ミク)",
      artists: ["DECO*27"],
      duration: 176.96,
      aliases: ["Monitoring"],
    });
    const hints = {
      artist: "DECO27_Official",
      duration: 183,
      title: "DECO*27 - Monitoring (Best Friend Remix) feat. Hatsune Miku",
    };
    const scored = rankCandidates([original, remix], hints);

    expect(orderCandidates(scored, 183)[0].candidate.id).toBe(1);
  });

  test("平台别名与标题括号里的译名精确相等时命中", () => {
    const scored = rankCandidates(
      [
        candidate({
          id: 1,
          name: "病名は愛だった",
          artists: ["Neru", "鏡音レン", "鏡音リン"],
          duration: 231.88,
          aliases: ["病名为爱"],
        }),
      ],
      {
        artist: "不会特效の点缀星空",
        duration: 233,
        title: "【病名为爱】就连缓缓逼近的死期 也错看成终幕的绚烂【老曲新译#17】",
      },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].nameSimilarity).toBe(1);
  });

  test("驼峰格式的歌手名按首字母缩写匹配标题", () => {
    const scored = rankCandidates(
      [
        candidate({
          id: 1,
          name: "ヤラララ(YARARARA)",
          artists: ["AnythingBecomeMoe"],
          duration: 147.24,
        }),
      ],
      {
        artist: "苏维埃冰棺中的伊利亚",
        duration: 157,
        title: "【中译版】[MV] ABM - '[呀啦啦啦]ヤラララ' (YARARARA) feat. 重音テト",
      },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].artistMatch).toBe(true);
  });

  test("标题同时列出多位演唱者时，声部齐全的候选视为歌手匹配", () => {
    const scored = rankCandidates(
      [
        candidate({
          id: 1,
          name: "神のまにまに",
          artists: ["初音ミク", "鏡音リン", "GUMI", "れるりり"],
          duration: 256.386,
        }),
      ],
      {
        artist: "adamsmiles",
        duration: 255,
        title: "原版《神的随波逐流》中文字幕【初音ミク、鏡音リン、GUMI】 神のまにまに 随神之侧",
      },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].artistMatch).toBe(true);
  });

  test("书名号里的歌名不会当作制作人匹配同名歌手", () => {
    const wrong = candidate({ id: 1, name: "Summer love", artists: ["Sucker"], duration: 166.053 });
    const correct = candidate({ id: 2, name: "Sucker", artists: ["Jonas Brothers"], duration: 181.026 });
    const scored = rankCandidates([wrong, correct], {
      artist: "橘子不是青柠",
      duration: 180,
      title: "“优雅的反派女主登场啦”||《Sucker》",
    });

    expect(scored.map(item => item.candidate.id)).toEqual([2]);
  });

  test("【】标签括号里的制作人仍能与外文歌名匹配", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "Pixel Down", artists: ["NONEP"], duration: 140.2 })], {
      artist: "青杉折扇",
      duration: 142,
      title: "【官中CC字幕】【重音テトSV】『像素下坠』【NONEP】",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].nameSimilarity).toBeGreaterThanOrEqual(0.8);
  });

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

  test("时长全部超限时只保留时长未知的候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 500 }),
      candidate({ id: 2, name: "歌姬失格", duration: 100 }),
      candidate({ id: 3, name: "歌姬失格", duration: undefined }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    // 超限的候选不参与选择，只留「时长未知」的，交给下一阶段
    expect(orderCandidates(scored, 301).map(item => item.candidate.id)).toEqual([3]);
  });

  test("无时长候选优先于时长差超过上限的候选", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: undefined }),
      candidate({ id: 2, name: "歌姬失格", duration: 500 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([1]);
  });

  test("时长超限不兜底，交给下一阶段", () => {
    // 时长对不上时不放宽，避免选错版本；由阶段回退交给别的阶段处理
    const scored = rankCandidates(
      [candidate({ id: 1, name: "回る空うさぎ - Arrange ver. -", artists: ["まふまふ"], duration: 175 })],
      { artist: "まふまふ", duration: 260, title: "回る空うさぎ - Arrange ver. - ／まふまふ【歌ってみた】" },
    );
    const ordered = orderCandidates(scored, 260);

    expect(ordered.map(item => item.candidate.id)).toEqual([]);
  });

  test("同名但时差很大的候选不挤占正确候选的名额", () => {
    // 多平台合并后同名候选变多，Top5 若按命中次数截断，时差很大的同名候选
    // 会把时差匹配的原曲挤出正常选择；时长先收敛再截断应选到正确候选。
    const sameNameMany = Array.from({ length: 4 }, (_, index) =>
      candidate({ id: index + 1, name: "歌姬失格", duration: 400 - index * 10 }),
    );
    const good = candidate({ id: 5, name: "歌姬失格", duration: 301 });
    const scored = rankCandidates([...sameNameMany, good], { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered[0].candidate.id).toBe(5);
  });

  test("歌名部分匹配且歌手对不上时不接受大时差", () => {
    const hints = {
      artist: "sasaki__official",
      duration: 136,
      title: "【官方投稿】0好感度〈Full ver.〉/重音テト",
    };
    const wrong = candidate({ artists: ["别人"], duration: 121, id: 1, name: "好感度 (I need you)" });
    const scored = rankCandidates([wrong], hints);

    expect(scored).toHaveLength(1);
    expect(scored[0].artistMatch).toBe(false);
    expect(scored[0].nameSimilarity).toBeLessThan(1);
    expect(orderCandidates(scored, 136)).toEqual([]);
  });

  test("多平台候选很多时，正常选择最多尝试 10 个候选", () => {
    const candidates = Array.from({ length: 30 }, (_, index) =>
      candidate({ id: index + 1, name: "歌姬失格", duration: 301 + (index % 5) }),
    );
    const scored = rankCandidates(candidates, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.length).toBeLessThanOrEqual(10);
  });

  test("歌名勉强过线时不因时长兜底而放宽", () => {
    // Happy 只有 0.843 相似度，时长差 94 秒，必须继续拒绝
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
  });

  test("候选缺少稳定 id 时按歌名/歌手/时长去重，不误合并", () => {
    const first = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: "",
      name: "歌姬失格",
      source: "kugou",
    });
    const another = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: "",
      name: "别的歌",
      source: "kugou",
    });
    const duplicate = candidate({
      artists: ["ピノキオピー"],
      duration: 301,
      id: "",
      name: "歌姬失格",
      source: "kugou",
    });
    const differentDuration = candidate({
      artists: ["ピノキオピー"],
      duration: 280,
      id: "",
      name: "歌姬失格",
      source: "kugou",
    });

    expect(dedupeCandidates([first, another, duplicate, differentDuration])).toHaveLength(3);
  });

  test("QQ 音乐 mid 与酷狗 hash 作为候选稳定标识去重", () => {
    const qqMusic = candidate({ id: "QQMID123", name: "歌姬失格", source: "qqmusic" });
    const qqMusicDuplicate = candidate({ id: "QQMID123", name: "歌姬失格", source: "qqmusic" });
    const kugou = candidate({ id: "KUGOUHASH", name: "歌姬失格", source: "kugou" });
    const deduped = dedupeCandidates([qqMusic, qqMusicDuplicate, kugou]);

    expect(deduped).toHaveLength(2);
    expect(deduped.find(item => item.source === "qqmusic")?.hitCount).toBe(2);
  });

  test("重复候选累计命中次数，命中多的候选排序更靠前", () => {
    const hitOnce = candidate({ duration: 301, id: 1, name: "歌姬失格" });
    const hitTwice = candidate({ duration: 301, id: 2, name: "歌姬失格" });
    const deduped = dedupeCandidates([hitOnce, hitTwice, { ...hitTwice }]);

    expect(deduped.map(item => [item.id, item.hitCount])).toEqual([
      [1, 1],
      [2, 2],
    ]);

    // 两个候选歌名/时长完全相同，唯一差别是命中次数 → 命中多的必须排前面
    const scored = rankCandidates(deduped, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([2, 1]);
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

  test("时长差超过 15 秒的候选被排除", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 100 }),
      candidate({ id: 2, name: "歌姬失格", duration: 280 }),
      candidate({ id: 3, name: "歌姬失格", duration: 310 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([3]);
  });

  test("15 秒以内的候选保留，按最接近时长优先", () => {
    const catalog = [
      candidate({ id: 1, name: "歌姬失格", duration: 288 }),
      candidate({ id: 2, name: "歌姬失格", duration: 301 }),
    ];
    const scored = rankCandidates(catalog, { duration: 301, title: "歌姬失格" });
    const ordered = orderCandidates(scored, 301);

    expect(ordered.map(item => item.candidate.id)).toEqual([2, 1]);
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

  test("短歌名 + feat. 长标注仍能命中", () => {
    // 千本桜(3 字) 对 千本桜feat初音ミク(10 字) 时，占比不足 1/3，
    // 需要先剥离 feat. 标注再比较，否则会被相似度门槛挡掉
    const scored = rankCandidates([candidate({ id: 1, name: "千本桜", duration: 252.5 })], {
      artist: "黒うさP",
      duration: 252.5,
      title: "【本家投稿】千本桜 feat. 初音ミク",
    });

    expect(scored).toHaveLength(1);
    expect(scored[0].candidate.id).toBe(1);
  });

  test("剥离 feat. 标注不会放过短英文词", () => {
    // 反向确认：提取歌名写法不能把 HAPPY SABUN 变成 Happy 的命中依据
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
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

  test("比较歌名时忽略方括号演唱者与圆括号译名", () => {
    // 【GUMI】是演唱者、（便携化妆镜）是中文译名，都不该稀释歌名本体
    const scored = rankCandidates(
      [candidate({ id: 1, name: "コンパクトミラー", artists: ["kiwano"], duration: 201 })],
      { artist: "GUMI", duration: 200, title: "【GUMI】コンパクトミラ（便携化妆镜）" },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].nameSimilarity).toBeGreaterThan(0.9);
  });

  test("「歌手 - 歌名」里的歌名部分单独参与比较", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "ウレシイ差分", artists: ["ゆーり(Yuri)"], duration: 169.5 })],
      {
        artist: "ゆーり(Yuri)",
        duration: 170,
        title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
      },
    );

    expect(scored).toHaveLength(1);
    expect(scored[0].artistMatch).toBe(true);
  });

  test("短英文词不能靠长标题里的子串拿到命中分", () => {
    const scored = rankCandidates([candidate({ id: 1, name: "Happy", duration: 75.6 })], {
      artist: "ゆーり(Yuri)",
      duration: 170,
      title: "【官方MV】ゆーり(Yuri) - ウレシイ差分（HAPPY SABUN）",
    });

    expect(scored).toHaveLength(0);
  });

  test("单字歌名不能被长度过滤掉", () => {
    for (const title of ["【MV】Ado - 唱", "【MV】唱", "唱"]) {
      const scored = rankCandidates([candidate({ id: 1, name: "唱", artists: ["Ado"] })], {
        artist: "Ado",
        duration: 200,
        title,
      });

      expect(scored, title).toHaveLength(1);
    }
  });

  test("歌手名本身不能当成歌名参与比较", () => {
    const scored = rankCandidates(
      [candidate({ id: 1, name: "唱", artists: ["Ado"] }), candidate({ id: 2, name: "Ado", artists: ["某人"] })],
      { artist: "Ado", duration: 200, title: "【MV】Ado - 唱" },
    );

    expect(scored[0].candidate.name).toBe("唱");
  });

  test("圆括号里的英文原名可作为别名，但需要歌手对得上", () => {
    const title = "【原创】晴天 (Sunny Day)";

    const withArtist = rankCandidates([candidate({ id: 1, name: "Sunny Day", artists: ["某人"] })], {
      artist: "某人",
      duration: 200,
      title,
    });
    expect(withArtist).toHaveLength(1);

    // 歌手对不上时，不能靠括号里的译名/原名拿满分（避免 AI 翻唱版抢走原曲）
    const withoutArtist = rankCandidates([candidate({ id: 1, name: "【AI爱莉】便携化妆镜" })], {
      artist: "GUMI",
      duration: 200,
      title: "【GUMI】コンパクトミラ（便携化妆镜）",
    });
    expect(withoutArtist).toHaveLength(0);
  });

  test("拉丁标签按整词匹配，单词歌名不会被 feat/prod/live/cover 子串误判", () => {
    for (const title of ["【本家投稿】Feather", "【本家投稿】Producer", "【本家投稿】Prodigy"]) {
      expect(buildSearchQueries(title, "UP主").filter(query => query.type !== "original")).not.toHaveLength(0);
    }

    expect(getMatchedTags("【本家投稿】Alive")).not.toContain("live");
    expect(getMatchedTags("【本家投稿】Recover")).not.toContain("cover");
    expect(getMatchedTags("【本家投稿】Demons")).not.toContain("demo");
    expect(getMatchedTags("【本家投稿】Undercover")).not.toContain("cover");
  });

  test("拉丁标签仍能命中真正的独立标签", () => {
    expect(getMatchedTags("歌姬失格【Hi-res】[MV]")).toEqual(expect.arrayContaining(["hi-res", "mv"]));
    expect(getMatchedTags("歌姬失格 4K 高清")).toEqual(expect.arrayContaining(["4k", "高清"]));
    expect(buildSearchQueries("歌姬失格（Live版）", "歌手").some(query => query.type === "unbracketed")).toBe(true);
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
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("第一阶段命中歌手不匹配时继续比较后续查询，最终选原曲", async () => {
    const cover = { id: 1, name: "勾指起誓", artists: [{ name: "文宇香香" }], duration: 183_584 };
    const original = {
      id: 2,
      name: "勾指起誓",
      artists: [{ name: "洛天依Official" }, { name: "ilem" }],
      duration: 183_536,
    };
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) => ({
      result: { songs: s === "勾指起誓" ? [original] : [cover] },
    }));
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => ({
      lrc: { lyric: id === 2 ? "[00:01.00]原曲歌词" : "[00:01.00]翻唱歌词" },
    }));

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "洛天依，原创《勾指起誓》",
      bvid: "BV1",
      cid: "1",
      duration: 184,
      artist: "ilem",
    });

    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 2 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "原曲歌词" }]);
  });

  test("后续阶段命中次数更多时不会盖过第一阶段的正确候选", async () => {
    const original = {
      id: 1,
      name: "うそつきマカロン (feat. 重音テト)",
      artists: [{ name: "暴飲暴食P" }, { name: "重音テト" }],
      duration: 169_000,
    };
    const other = {
      id: 2,
      name: "うそつきマカロン (feat. 重音テト)",
      artists: [{ name: "乐乐仔" }, { name: "暴飲暴食P" }, { name: "重音テト" }],
      duration: 176_000,
    };
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === "【暴飲暴食P】本家投稿《说谎的马卡龙/うそつきマカロン》feat. 重音テト"
        ? { result: { songs: [original] } }
        : { result: { songs: [other, original] } },
    );
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => ({
      lrc: { lyric: id === 1 ? "[00:01.00]原曲歌词" : "[00:01.00]其他条目" },
    }));

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "【暴飲暴食P】本家投稿《说谎的马卡龙/うそつきマカロン》feat. 重音テト",
      bvid: "BV1",
      cid: "1",
      duration: 170,
      artist: "暴飲暴食P_official",
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "原曲歌词" }]);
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

  test("歌名写在书名号里且与演唱者同名时能搜到歌词", async () => {
    const title = "【4k 120fps HDR Hi-Res】超丝滑！超高清！《Miku》补帧！";
    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === "Miku"
        ? { result: { songs: [{ id: 31, name: "Miku", artists: [{ name: "某人" }], duration: 200_000 }] } }
        : { result: { songs: [] } },
    );

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({ s: "Miku", type: 1, limit: 20, offset: 0 });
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

  test("前面阶段都无结果时，第四阶段用 “/” 分隔符左边单独搜索", async () => {
    const title = "オーソドキシー / 無來【本家投稿】";

    electronMock.searchNeteaseSongs.mockImplementation(async ({ s }: { s: string }) =>
      s === "オーソドキシー"
        ? { result: { songs: [{ id: 21, name: "オーソドキシー", duration: 240_000 }] } }
        : { result: { songs: [] } },
    );

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: title,
      bvid: "BV1",
      cid: "1",
      duration: 240,
      artist: "無來",
    });

    expect(electronMock.searchNeteaseSongs).toHaveBeenCalledWith({
      s: "オーソドキシー",
      type: 1,
      limit: 20,
      offset: 0,
    });
    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 21 });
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

  test("网易云无结果时回退 QQ 音乐并获取歌词", async () => {
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [
            {
              album: { name: "专辑" },
              interval: 301,
              mid: "QQMID123",
              name: "歌姬失格",
              singer: [{ name: "ピノキオピー" }],
            },
          ],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({ lyric: "[00:01.00]歌姬失格 &apos;test&apos;" });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.searchQQMusicSongs).toHaveBeenCalledWith({ keyword: "歌姬失格", limit: 20, page: 1 });
    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledWith({ mid: "QQMID123" });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格 'test'" }]);
  });

  test("网易云候选拉不到歌词时继续尝试 QQ 音乐候选", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "歌姬失格", artists: [{ name: "ピノキオピー" }], duration: 301_000 }] },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({});
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [{ interval: 301, mid: "QQMID456", name: "歌姬失格", singer: [{ name: "ピノキオピー" }] }],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({ lyric: LRC });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 1 });
    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledWith({ mid: "QQMID456" });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("网易云和 QQ 音乐无结果时回退酷狗并获取歌词", async () => {
    electronMock.searchKugouSongs.mockResolvedValue({
      data: {
        lists: [
          {
            AlbumName: "专辑",
            Duration: 301,
            FileHash: "KUGOUHASH",
            FileName: "某人 - 歌姬失格",
            SingerName: "ピノキオピー",
            SongName: "歌姬失格",
          },
        ],
      },
    });
    electronMock.getKugouLyrics.mockResolvedValue({ lyric: LRC });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.searchKugouSongs).toHaveBeenCalledWith({ keyword: "歌姬失格", limit: 20, page: 1 });
    expect(electronMock.getKugouLyrics).toHaveBeenCalledWith({
      duration: 301,
      hash: "KUGOUHASH",
      keyword: "歌姬失格",
    });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("QQ 音乐自带翻译时直接使用，不调用机器翻译", async () => {
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [{ interval: 200, mid: "QQMID789", name: "Hello world", singer: [{ name: "Singer" }] }],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({
      lyric: "[00:01.00]Hello world",
      trans: "[00:01.00]官方翻译",
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Hello world",
      bvid: "BV1",
      cid: "1",
      duration: 200,
      artist: "Singer",
    });

    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledWith({ mid: "QQMID789" });
    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
    expect(result?.lyrics).toEqual([{ time: 1000, text: "Hello world" }]);
    expect(result?.tLyrics).toEqual([{ time: 1000, text: "官方翻译" }]);
  });

  test("decodeLyricEntities 还原十进制与十六进制实体，且不二次解码", () => {
    expect(decodeLyricEntities("Don&apos;t &quot;test&quot; &#x27;a&#x27; &amp;lt; &lt;")).toBe(
      "Don't \"test\" 'a' &lt; <",
    );
  });

  test("QQ 音乐空歌名候选会被过滤，不进入歌词拉取", async () => {
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [
            { interval: 301, mid: "QQ_EMPTY", singer: [{ name: "ピノキオピー" }] },
            { interval: 301, mid: "QQ_GOOD", name: "歌姬失格", singer: [{ name: "ピノキオピー" }], title: "歌姬失格" },
          ],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({ lyric: LRC });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledTimes(1);
    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledWith({ mid: "QQ_GOOD" });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("QQ 音乐候选使用完整 title，带 Cover 标记的版本被过滤", async () => {
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [
            {
              interval: 301,
              mid: "QQMID_COVER",
              name: "歌姬失格",
              singer: [{ name: "ピノキオピー" }],
              title: "歌姬失格 (Cover)",
            },
            {
              interval: 301,
              mid: "QQMID_GOOD",
              name: "歌姬失格",
              singer: [{ name: "ピノキオピー" }],
              title: "歌姬失格",
            },
          ],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({ lyric: LRC });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
      artist: "ピノキオピー",
    });

    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledTimes(1);
    expect(electronMock.getQQMusicLyrics).toHaveBeenCalledWith({ mid: "QQMID_GOOD" });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });
});

describe("低置信兜底", () => {
  test("所有候选都超时长上限时，取置信度最高的而不是无歌词", async () => {
    // 真实案例：B 站特别版 334s，平台只有 277s 的原曲，时长差 57s
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          {
            id: 3360814177,
            name: "Still Shining (feat. 重音テト)",
            artists: [{ name: "Mayonazy" }],
            duration: 277_000,
          },
        ],
      },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "【本家投稿】Mayonazy - Still Shining feat. 重音テト【哔哩哔哩特别版】",
      bvid: "BV1",
      cid: "1",
      duration: 334,
      artist: "Mayonazy",
    });

    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 3360814177 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("没有歌名过线的候选时，也取相似度最高的", async () => {
    const fetchedIds: number[] = [];
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          { id: 1, name: "Alpha Song", artists: [{ name: "某人" }], duration: 200_000 },
          { id: 2, name: "Beta Song", artists: [{ name: "某人" }], duration: 200_000 },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => {
      fetchedIds.push(id);

      return { lrc: { lyric: LRC } };
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Alpha Song",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    // Alpha 相似度 1.0，Beta 只有部分重合，兜底应选 Alpha
    expect(fetchedIds).toEqual([1]);
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("低置信兜底尝试更多候选，能覆盖排在后面的候选", async () => {
    const fetchedIds: number[] = [];
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: Array.from({ length: 5 }, (_, index) => ({
          id: index + 1,
          name: "歌姬失格",
          artists: [{ name: "某人" }],
          duration: (200 + (index + 1) * 10) * 1000,
        })),
      },
    });
    electronMock.getNeteaseLyrics.mockImplementation(async ({ id }: { id: number }) => {
      fetchedIds.push(id);

      return id === 5 ? { lrc: { lyric: LRC } } : {};
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    // 按时长差升序排，前 4 个候选拉不到歌词，第 5 个才有歌词
    expect(fetchedIds).toEqual([1, 2, 3, 4, 5]);
    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
  });

  test("歌手匹配的跨语言候选优先于部分匹配且歌手不匹配的近似候选", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [
          {
            id: 1,
            name: "0ハート (feat. 重音テト) [Full Ver.]",
            artists: [{ name: "sasaki" }, { name: "重音テト" }],
            duration: 135_600,
          },
        ],
      },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]正しい歌詞" } });
    electronMock.searchQQMusicSongs.mockResolvedValue({
      data: {
        song: {
          list: [
            {
              interval: 121,
              mid: "QQ_GOOD",
              name: "好感度 (I need you)",
              singer: [{ name: "别人" }],
              title: "好感度 (I need you)",
            },
          ],
        },
      },
    });
    electronMock.getQQMusicLyrics.mockResolvedValue({ lyric: "[00:01.00]間違った歌詞" });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "【官方投稿】0好感度〈Full ver.〉/重音テト",
      bvid: "BV1",
      cid: "1",
      duration: 136,
      artist: "sasaki__official",
    });

    expect(electronMock.getQQMusicLyrics).not.toHaveBeenCalled();
    expect(result?.lyrics).toEqual([{ time: 1000, text: "正しい歌詞" }]);
  });

  test("低置信兜底结果不写入缓存，下次播放会重新搜索", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      // 歌名对得上但时长差 60 秒：正常阶段被时长门槛拒掉，只能走兜底
      result: { songs: [{ id: 1, name: "Beta Song feat. 某人", artists: [{ name: "某人" }], duration: 260_000 }] },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Beta Song",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "歌姬失格" }]);
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });

  test("只剩伴奏候选时仍返回无歌词", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: {
        songs: [{ id: 1, name: "Alpha Song (Instrumental)", artists: [{ name: "某人" }], duration: 200_000 }],
      },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Alpha Song",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    expect(result).toBeNull();
  });

  test("完全没有相似候选时仍返回无歌词", async () => {
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 1, name: "完全无关", artists: [{ name: "别人" }], duration: 200_000 }] },
    });

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "Alpha Song",
      bvid: "BV1",
      cid: "1",
      duration: 200,
    });

    expect(result).toBeNull();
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
    expect(electronMock.setLyricsCacheEntry).toHaveBeenCalledWith(
      "BV1-1",
      expect.objectContaining({ tLyrics: "[00:01.000]你好世界\n[00:03.000]再见" }),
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

  test("日语歌词含大量汉字也触发机器翻译，不被误判为中文", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: {
        lyric: "[00:01.00]早い早い早い早い早い\n[00:03.00]憎い憎い憎い憎い憎い\n[00:05.00]追いつけないよ",
      },
    });
    electronMock.translateLyrics.mockResolvedValue(["快 快 快 快 快", "讨厌 讨厌 讨厌 讨厌 讨厌", "追不上啊"]);

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "歌姬失格",
      bvid: "BV1",
      cid: "1",
      duration: 301,
    });

    expect(electronMock.translateLyrics).toHaveBeenCalledWith([
      "早い早い早い早い早い",
      "憎い憎い憎い憎い憎い",
      "追いつけないよ",
    ]);
    expect(result?.tLyrics).toEqual([
      { time: 1000, text: "快 快 快 快 快" },
      { time: 3000, text: "讨厌 讨厌 讨厌 讨厌 讨厌" },
      { time: 5000, text: "追不上啊" },
    ]);
  });

  test("B 站日语字幕原文没有自带翻译时走机器翻译兜底", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: {
        subtitle: { subtitles: [{ lan: "ai-ja", type: 1, ai_type: 0, subtitle_url: "//subtitle.test/ja.json" }] },
      },
    } as any);
    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({
      body: [
        { content: "あぁ 遠い夢を追いかけてさ", from: 1, to: 3 },
        { content: "許されないの", from: 3, to: 5 },
      ],
    } as any);
    electronMock.translateLyrics.mockResolvedValue(["啊啊 追逐遥远的梦想吧", "无法被原谅啊"]);

    const result = await getLyricsAuto({
      params: { cid: 1 },
      keyword: "少女A",
      bvid: "BV1",
      cid: "1",
      duration: 242,
    });

    expect(result?.tLyrics).toEqual([
      { time: 1000, text: "啊啊 追逐遥远的梦想吧" },
      { time: 3000, text: "无法被原谅啊" },
    ]);
  });

  test("中文为主的歌词（含少量英文/标点）仍不触发机器翻译", async () => {
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]早知如此，何必当初（oh baby）\n[00:03.00]把回忆留在昨天" },
    });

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
});

describe("外部歌单歌词绑定", () => {
  test("有原平台 ID 时直接按 ID 拉取歌词，并写入带来源标记的缓存", async () => {
    const store: Record<string, any> = {};
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => store[key]);
    electronMock.setLyricsCacheEntry.mockImplementation(async (key: string, entry: Record<string, any>) => {
      store[key] = entry;
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({
      lrc: { lyric: "[00:01.00]原平台歌词" },
      tlyric: { lyric: "[00:01.00]官方翻译" },
    });

    const result = await getExternalPlaylistBoundLyrics({
      binding: { source: "netease", sourceId: "123", title: "原曲", artist: "歌手", duration: 200 },
      params: { cid: 1 },
      keyword: "B 站标题",
      bvid: "BV1",
      cid: "1",
    });

    expect(electronMock.getNeteaseLyrics).toHaveBeenCalledWith({ id: 123 });
    expect(result?.lyrics).toEqual([{ time: 1000, text: "原平台歌词" }]);
    expect(result?.tLyrics).toEqual([{ time: 1000, text: "官方翻译" }]);
    expect(store["BV1-1"]?.externalSource).toBe("netease");
    expect(store["BV1-1"]?.lyrics).toContain("原平台歌词");
  });

  test("没有原平台 ID 时按原歌名搜索，且不先取 B 站字幕", async () => {
    vi.mocked(getWebPlayerInfo).mockClear();
    electronMock.searchNeteaseSongs.mockResolvedValue({
      result: { songs: [{ id: 9, name: "原曲", artists: [{ name: "歌手" }], duration: 200_000 }] },
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:01.00]搜索到的歌词" } });

    const result = await getExternalPlaylistBoundLyrics({
      binding: { source: "qqmusic", title: "原曲", artist: "歌手", duration: 200 },
      params: { cid: 2 },
      keyword: "B 站标题",
      bvid: "BV2",
      cid: "2",
    });

    expect(result?.lyrics).toEqual([{ time: 1000, text: "搜索到的歌词" }]);
    expect(getWebPlayerInfo).not.toHaveBeenCalled();
  });

  test("B 站字幕兜底同样返回机器翻译，且不继承上一份来源的翻译", async () => {
    vi.mocked(getWebPlayerInfo).mockResolvedValue({
      data: { subtitle: { subtitles: [{ subtitle_url: "//subtitle.test/a.json" }] } },
    } as any);
    const { getLyric } = await import("@/service/ai-lyrics");
    vi.mocked(getLyric).mockResolvedValue({ body: [{ content: "Hello bili", from: 1, to: 3 }] } as any);
    electronMock.translateLyrics.mockResolvedValue(["你好B站"]);
    const store: Record<string, any> = {
      "BV9-9": { lyrics: "[00:01.00]旧歌词", tLyrics: "[00:01.00]旧翻译", externalSource: "netease" },
    };
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => store[key]);
    electronMock.setLyricsCacheEntry.mockImplementation(async (key: string, entry: Record<string, any>) => {
      store[key] = entry;
    });
    electronMock.searchNeteaseSongs.mockResolvedValue({ result: { songs: [] } });
    electronMock.searchQQMusicSongs.mockResolvedValue({ data: { song: { list: [] } } });
    electronMock.searchKugouSongs.mockResolvedValue({ data: { lists: [] } });

    const result = await getExternalPlaylistBoundLyrics({
      binding: { source: "kugou", sourceId: "HASH1", title: "Hello bili", artist: "歌手", duration: 200 },
      params: { cid: 9 },
      keyword: "Hello bili",
      bvid: "BV9",
      cid: "9",
    });

    expect(result?.tLyrics).toEqual([{ time: 1000, text: "你好B站" }]);
    expect(store["BV9-9"].tLyrics).toBe("[00:01.000]你好B站");
    expect(store["BV9-9"].tLyrics).not.toContain("旧翻译");
    expect(store["BV9-9"].externalSource).toBe("bilibili");
  });

  test("自动结果不会覆盖用户手动采用的歌词", async () => {
    const store: Record<string, any> = {
      "BV8-8": { lyrics: LRC, tLyrics: "", externalSource: "user" },
    };
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => store[key]);
    electronMock.setLyricsCacheEntry.mockImplementation(async (key: string, entry: Record<string, any>) => {
      store[key] = entry;
    });
    electronMock.getNeteaseLyrics.mockResolvedValue({ lrc: { lyric: "[00:02.00]新的原平台歌词" } });

    await getExternalPlaylistBoundLyrics({
      binding: { source: "netease", sourceId: "123", title: "原曲", artist: "歌手", duration: 200 },
      params: { cid: 8 },
      keyword: "原曲",
      bvid: "BV8",
      cid: "8",
    });

    expect(store["BV8-8"].lyrics).toBe(LRC);
    expect(store["BV8-8"].externalSource).toBe("user");
  });
});

describe("跨窗口单飞补翻 ensureLyricsTranslation", () => {
  const lines: LyricLine[] = [
    { time: 1000, text: "早い早い早い早い" },
    { time: 3000, text: "追いつけないよ" },
  ];

  test("两个窗口同时请求同一首补翻时只调一次翻译接口，结果写回缓存并广播刷新", async () => {
    const store: Record<string, any> = {
      "BV1-1": { lyrics: "[00:01.000]早い早い早い早い\n[00:03.000]追いつけないよ", externalSource: "netease" },
    };
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => store[key]);
    electronMock.setLyricsCacheEntry.mockImplementation(async (key: string, entry: Record<string, any>) => {
      store[key] = entry;
    });
    electronMock.translateLyrics.mockImplementation(async (texts: string[]) => {
      await new Promise(r => setTimeout(r, 20));
      return texts.map(t => `译:${t}`);
    });

    const [a, b] = await Promise.all([
      ensureLyricsTranslation("BV1-1", lines, { bvid: "BV1" }),
      ensureLyricsTranslation("BV1-1", lines, { bvid: "BV1" }),
    ]);

    expect(a).toHaveLength(2);
    expect(b).toEqual(a);
    expect(electronMock.translateLyrics).toHaveBeenCalledTimes(1);
    expect(store["BV1-1"].tLyrics).toContain("译:早い早い早い早い");
    expect(store["BV1-1"].lyrics).toBe("[00:01.000]早い早い早い早い\n[00:03.000]追いつけないよ");

    // 之后再来请求直接命中缓存里的译文，不再请求翻译接口
    const again = await ensureLyricsTranslation("BV1-1", lines, { bvid: "BV1" });
    expect(again).toEqual(a);
    expect(electronMock.translateLyrics).toHaveBeenCalledTimes(1);
  });

  test("缓存已有官方译文时直接返回缓存译文，不调用机器翻译", async () => {
    const store: Record<string, any> = {
      "BV1-2": {
        lyrics: "[00:01.000]早い早い早い早い\n[00:03.000]追いつけないよ",
        tLyrics: "[00:01.000]官方快\n[00:03.000]官方追不上",
      },
    };
    electronMock.getLyricsCacheEntry.mockImplementation(async (key: string) => store[key]);
    electronMock.translateLyrics.mockResolvedValue(["机翻不应出现"]);

    const result = await ensureLyricsTranslation("BV1-2", lines, { bvid: "BV1" });

    expect(result).toEqual([
      { time: 1000, text: "官方快" },
      { time: 3000, text: "官方追不上" },
    ]);
    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
  });

  test("中文歌词直接返回空数组，不请求也不写缓存", async () => {
    const chinese: LyricLine[] = [{ time: 1000, text: "歌姬失格" }];
    const result = await ensureLyricsTranslation("BV1-3", chinese, { bvid: "BV1" });

    expect(result).toEqual([]);
    expect(electronMock.translateLyrics).not.toHaveBeenCalled();
    expect(electronMock.setLyricsCacheEntry).not.toHaveBeenCalled();
  });
});
