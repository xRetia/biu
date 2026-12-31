import { describe, expect, test, vi } from "vitest";

import {
  buildBiliSearchUrl,
  buildExternalSearchKeyword,
  buildExternalSearchKeywordWithArtist,
  buildExternalSearchKeywordWithTranslatedTitle,
  createCandidateMatcher,
  MATCH_SCORE_THRESHOLD,
  normalizeTitle,
  pickBestMatch,
  pickBestMatchFromMatcher,
  scoreExternalSong,
  textSimilarity,
} from "@/common/utils/external-match";
import {
  getExternalSourceLabel,
  parseManualPlaylistText,
  parsePlaylistOutJson,
} from "@/common/utils/external-playlist";
import { checkKugouLoginQr, fetchExternalPlaylistFromLink, fetchKugouLoginQr } from "@/service/external-playlist";

describe("parseManualPlaylistText", () => {
  test("按「歌名 - 歌手」拆分并过滤空行", () => {
    expect(parseManualPlaylistText("夜曲 - 周杰伦\n\n稻香 - 周杰伦")).toEqual([
      { title: "夜曲", artist: "周杰伦" },
      { title: "稻香", artist: "周杰伦" },
    ]);
  });

  test("无歌手行整行作为歌名", () => {
    expect(parseManualPlaylistText("稻香")).toEqual([{ title: "稻香", artist: "" }]);
  });

  test("无空格分隔符也能拆分", () => {
    expect(parseManualPlaylistText("夜曲—周杰伦")).toEqual([{ title: "夜曲", artist: "周杰伦" }]);
  });
});

describe("parsePlaylistOutJson", () => {
  const sample = {
    generator: "PlaylistOut",
    exportedFrom: "PlaylistOutWeb",
    name: "华语流行经典精选",
    creator: "音乐咖啡馆",
    coverUrl: "https://example.com/cover.jpg",
    platform: "qqmusic",
    id: "773829104",
    trackCount: 3,
    description: "收录那些触动心灵的华语旋律",
    retrieval: { mode: "full" },
    tracks: [
      { index: 1, title: "晴天", artist: "周杰伦", id: "0039MnYb0qxYAc", durationMs: 269000 },
      { index: 2, title: "说好不哭", artist: "周杰伦, 阿信", id: 12345, durationMs: 222500 },
    ],
  };

  test("解析 PlaylistOut Canonical JSON 并映射歌单与曲目", () => {
    expect(parsePlaylistOutJson(JSON.stringify(sample))).toEqual({
      source: "qqmusic",
      id: "773829104",
      title: "华语流行经典精选",
      intro: "创建者：音乐咖啡馆",
      coverUrl: "https://example.com/cover.jpg",
      itemCount: 2,
      totalCount: 3,
      previewOnly: false,
      notice: undefined,
      items: [
        { title: "晴天", artist: "周杰伦", duration: 269, sourceId: "0039MnYb0qxYAc" },
        { title: "说好不哭", artist: "周杰伦, 阿信", duration: 223, sourceId: "12345" },
      ],
    });
  });

  test("兼容旧版 artists 数组与 duration 秒字段，未知平台回退手动来源", () => {
    const playlist = parsePlaylistOutJson(
      JSON.stringify({
        name: "",
        platform: "bilibili",
        tracks: [{ title: "夜曲", artists: ["周杰伦", "费玉清"], duration: 226 }],
      }),
    );
    expect(playlist.source).toBe("manual");
    expect(playlist.title).toBe("未命名歌单");
    expect(playlist.items).toEqual([{ title: "夜曲", artist: "周杰伦 / 费玉清", duration: 226, sourceId: undefined }]);
  });

  test("预览与部分导出标记透出提示", () => {
    const playlist = parsePlaylistOutJson(
      JSON.stringify({
        ...sample,
        isPartial: true,
        retrieval: { mode: "preview", message: "未登录仅能获取前 10 首预览" },
      }),
    );
    expect(playlist.previewOnly).toBe(true);
    expect(playlist.notice).toBe("未登录仅能获取前 10 首预览");

    const partial = parsePlaylistOutJson(JSON.stringify({ ...sample, isPartial: true, retrieval: undefined }));
    expect(partial.notice).toBe("该歌单为部分导出，可能缺少部分曲目");
  });

  test("非法 JSON、缺少 tracks 或空曲目时抛错", () => {
    expect(() => parsePlaylistOutJson("{oops")).toThrow("JSON 文件解析失败");
    expect(() => parsePlaylistOutJson("[]")).toThrow("JSON 格式不正确");
    expect(() => parsePlaylistOutJson(JSON.stringify({ name: "无曲目" }))).toThrow("缺少曲目列表");
    expect(() => parsePlaylistOutJson(JSON.stringify({ name: "空歌单", tracks: [{ artist: "无歌名" }] }))).toThrow(
      "没有可导入的歌曲",
    );
  });
});

describe("getExternalSourceLabel", () => {
  test("各平台展示名", () => {
    expect(getExternalSourceLabel("netease")).toBe("网易云音乐");
    expect(getExternalSourceLabel("qqmusic")).toBe("QQ 音乐");
    expect(getExternalSourceLabel("kugou")).toBe("酷狗");
    expect(getExternalSourceLabel("kuwo")).toBe("酷我音乐");
    expect(getExternalSourceLabel("qishui")).toBe("汽水音乐");
    expect(getExternalSourceLabel("migu")).toBe("咪咕音乐");
    expect(getExternalSourceLabel("spotify")).toBe("Spotify");
    expect(getExternalSourceLabel("applemusic")).toBe("Apple Music");
    expect(getExternalSourceLabel("ytmusic")).toBe("YouTube Music");
    expect(getExternalSourceLabel("manual")).toBe("手动输入");
  });
});

describe("normalizeTitle", () => {
  test("去标点空格并转小写", () => {
    expect(normalizeTitle("《夜 曲》-")).toBe("夜曲");
    expect(normalizeTitle("Love Song")).toBe("lovesong");
  });

  test("全角转半角", () => {
    expect(normalizeTitle("ＡＢＣ１２３")).toBe("abc123");
  });

  test("去除 B 站搜索高亮标签", () => {
    expect(normalizeTitle('<em class="keyword">キレキャリオン</em> - DECO*27')).toBe("キレキャリオンdeco27");
  });
});

describe("textSimilarity", () => {
  test("一方完整包含另一方且多余部分是版本/歌手等噪声时给满分", () => {
    expect(textSimilarity("夜曲", "夜曲现场版")).toBe(1);
    expect(textSimilarity("稻香 - 周杰伦", "稻香")).toBe(1);
  });

  test("包含但多余部分是有效歌名内容时不给满分", () => {
    expect(textSimilarity("那天下雨了", "下雨了")).toBeLessThan(1);
    expect(textSimilarity("晴天", "等晴天")).toBeLessThan(1);
    expect(textSimilarity("晴天", "在晴天")).toBeLessThan(1);
    expect(textSimilarity("夜曲", "降b小调夜曲")).toBeLessThan(1);
  });

  test("完全相同时给满分", () => {
    expect(textSimilarity("稻香", "稻香")).toBe(1);
  });

  test("带高亮标签的标题仍能识别包含关系", () => {
    expect(textSimilarity("キレキャリオン", '<em class="keyword">キレキャリオン</em> / 初音ミク')).toBe(1);
  });

  test("单字歌名不因包含关系直接满分", () => {
    expect(textSimilarity("2", "星野源 - 2nd Album")).toBeLessThan(1);
    expect(textSimilarity("2", "2")).toBe(1);
  });

  test("不同标题相似度低", () => {
    expect(textSimilarity("稻香", "青花瓷")).toBe(0);
    expect(textSimilarity("", "稻香")).toBe(0);
  });
});

describe("scoreExternalSong", () => {
  test("歌名与歌手都命中时为满分", () => {
    expect(scoreExternalSong({ title: "夜曲", artist: "周杰伦" }, { title: "夜曲 周杰伦", artist: "周杰伦" })).toBe(1);
  });

  test("歌名命中但候选投稿者不含歌手时按标题权重计分", () => {
    const score = scoreExternalSong({ title: "夜曲", artist: "周杰伦" }, { title: "夜曲", artist: "Rhea_music" });
    expect(score).toBeCloseTo(0.7, 5);
    expect(score).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
  });

  test("候选标题带 HTML 高亮标签时仍能按歌名满分", () => {
    const score = scoreExternalSong(
      { title: "キレキャリオン", artist: "DECO*27" },
      { title: '<em class="keyword">キレキャリオン</em>', artist: "某 UP 主" },
    );
    expect(score).toBeCloseTo(0.7, 5);
    expect(score).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
  });

  test("歌名不匹配时低于阈值", () => {
    const score = scoreExternalSong({ title: "稻香", artist: "周杰伦" }, { title: "青花瓷", artist: "周杰伦" });
    // 歌名不匹配只拿到歌手命中的 0.3 权重分
    expect(score).toBeCloseTo(0.3, 5);
    expect(score).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("候选是伴奏/翻唱等版本时降权到阈值以下", () => {
    const score = scoreExternalSong({ title: "夜曲", artist: "周杰伦" }, { title: "夜曲（伴奏版）" });
    expect(score).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("多歌手中任一命中即算歌手命中", () => {
    expect(
      scoreExternalSong({ title: "夜曲", artist: "周杰伦 / 费玉清" }, { title: "夜曲 周杰伦", artist: "某 UP 主" }),
    ).toBe(1);
  });

  test("歌名带 feat 括号时用核心标题匹配", () => {
    expect(
      scoreExternalSong(
        { title: "愛言葉V (feat. 初音ミク)", artist: "DECO*27 / 初音ミク" },
        { title: "愛言葉V / DECO*27", artist: "Rhea_music" },
      ),
    ).toBe(1);
  });

  test("目标本身是伴奏版时匹配原版不额外惩罚", () => {
    const score = scoreExternalSong(
      { title: "彩色复活券 (伴奏)", artist: "黄龄" },
      { title: "彩色复活券", artist: "某 UP 主" },
    );
    expect(score).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
  });

  test("目标版本标签优先匹配同样版本的候选", () => {
    const result = pickBestMatch({ title: "座位 (Live)", artist: "刘宇宁、姚晓棠", duration: 218 }, [
      { title: "刘宇宁 - 座位", artist: "某 UP", duration: 218, bvid: "BVstudio" },
      { title: "刘宇宁 - 座位 Live", artist: "某 UP", duration: 218, bvid: "BVlive" },
    ]);
    expect(result?.candidate.bvid).toBe("BVlive");
    expect(result?.versionComplete).toBe(true);
  });

  test("括号里的烟嗓版/戏腔版不作为歌名别名参与匹配", () => {
    expect(
      scoreExternalSong(
        { title: "勉为其难 (烟嗓版)", artist: "半吨兄弟", duration: 178 },
        { title: "半吨兄弟 - 泪海（烟嗓版）", artist: "某 UP", duration: 180 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "八千里路明月照 (戏腔版)", artist: "泽国同学", duration: 174 },
        { title: "泽国同学 - 另一首歌（戏腔版）", artist: "某 UP", duration: 174 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "踏雪", artist: "邓寓君(等什么君)", duration: 210 },
        { title: "踏雪 (赛事版) - 邓寓君", artist: "某 UP", duration: 211 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("trusted 高置信候选跳过版本标签降权", () => {
    const normalScore = scoreExternalSong({ title: "夜曲" }, { title: "夜曲（翻唱）" });
    const trustedScore = scoreExternalSong({ title: "夜曲" }, { title: "夜曲（翻唱）", trusted: true });
    expect(normalScore).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(trustedScore).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
  });

  test("候选时长与歌曲时长差距过大时降权", () => {
    const score = scoreExternalSong({ title: "夜曲", duration: 210 }, { title: "夜曲", duration: 600 });
    expect(score).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("同名但多出有效字词的候选不给满分（防止「那天下雨了」命中「下雨了」）", () => {
    expect(
      scoreExternalSong(
        { title: "那天下雨了", artist: "周杰伦", duration: 223 },
        { title: "下雨了", artist: "某 UP", duration: 223 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "等晴天", artist: "某 UP", duration: 269 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "夜曲", artist: "周杰伦", duration: 226 },
        { title: "肖邦《降b小调夜曲》", artist: "某钢琴", duration: 226 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("候选括号里的版本词不作为歌名别名参与匹配", () => {
    expect(
      scoreExternalSong(
        { title: "伴奏", artist: "", duration: 180 },
        { title: "夜曲（伴奏）", artist: "某 UP", duration: 180 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "Live", artist: "", duration: 240 },
        { title: "夜曲 (Live)", artist: "某 UP", duration: 240 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("标题尾部「XX版」按版本标签处理，不当作原版命中", () => {
    expect(
      scoreExternalSong(
        { title: "晴天", artist: "周杰伦", duration: 269 },
        { title: "晴天版", artist: "某 UP", duration: 269 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("翻译标题参与歌名匹配（跨语言歌名）", () => {
    expect(
      scoreExternalSong(
        { title: "夜に駆ける", translatedTitle: "向夜晚奔去", artist: "YOASOBI", duration: 261 },
        { title: "YOASOBI - 向夜晚奔去", artist: "某 UP", duration: 261 },
      ),
    ).toBe(1);
  });

  test("中日文歌手别名（初音ミク/初音未来、純白/纯白）不触发歌手冲突", () => {
    expect(
      scoreExternalSong(
        { title: "未来的低音", artist: "初音ミク / Soda纯白", duration: 244 },
        { title: "【初音未来V4C】未来的低音【原创曲pv付】", artist: "純白", duration: 246 },
      ),
    ).toBe(1);
  });

  test("B 站黑名单分区（翻唱/现场等）同分时降级", () => {
    expect(
      pickBestMatch({ title: "夜曲", artist: "周杰伦", duration: 226 }, [
        { title: "周杰伦 - 夜曲", artist: "某 UP", duration: 226, bvid: "BVblack", typeid: "31" },
        { title: "周杰伦 - 夜曲", artist: "某 UP", duration: 226, bvid: "BVnormal", typeid: "999" },
      ])?.candidate.bvid,
    ).toBe("BVnormal");
  });

  test("候选标题含画质/字幕等装饰词时仍能满分匹配", () => {
    expect(
      scoreExternalSong(
        { title: "夜曲", artist: "周杰伦", duration: 226 },
        { title: "【4K修复】周杰伦 - 夜曲 MV 2160P修复版", artist: "某 UP", duration: 232 },
      ),
    ).toBe(1);
  });

  test("候选标题带明确的其他歌手时降权", () => {
    const mismatch = scoreExternalSong(
      { title: "无人之岛", artist: "赵偲旖", duration: 284 },
      { title: "在百万录音棚听 任然《无人之岛》", artist: "Rhea_music", duration: 284 },
    );
    const match = scoreExternalSong(
      { title: "无人之岛", artist: "任然", duration: 284 },
      { title: "在百万录音棚听 任然《无人之岛》", artist: "Rhea_music", duration: 284 },
    );
    expect(mismatch).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(match).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "无人之岛", artist: "赵偲旖", duration: 284 },
        { title: "在百万录音棚听 任然《无人之岛》", artist: "Rhea_music", duration: 284, trusted: true },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("英文标题里的普通短词不会被当作其他歌手线索", () => {
    expect(
      scoreExternalSong(
        { title: "Love Story", artist: "Taylor Swift", duration: 235 },
        { title: "Love Story", artist: "Rhea_music", duration: 235 },
      ),
    ).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
    expect(
      pickBestMatch({ title: "Stay With Me", artist: "Sam Smith", duration: 220 }, [
        { title: "Stay With Me", artist: "Rhea_music", duration: 220, bvid: "BVstay" },
      ])?.candidate.bvid,
    ).toBe("BVstay");
  });

  test("明确「署名 + 歌名」位置仍作为歌手线索，普通中文短分词不误判", () => {
    const mismatch = scoreExternalSong(
      { title: "大约在冬季", artist: "齐秦", duration: 228 },
      { title: "珍爱版本｜王杰 大约在冬季", artist: "某 UP", duration: 228 },
    );
    const match = scoreExternalSong(
      { title: "大约在冬季", artist: "王杰", duration: 228 },
      { title: "珍爱版本｜王杰 大约在冬季", artist: "某 UP", duration: 228 },
    );
    const plainWords = scoreExternalSong(
      { title: "夜曲", artist: "周杰伦", duration: 226 },
      { title: "夜曲 钢琴", artist: "某 UP", duration: 226 },
    );
    expect(mismatch).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(match).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
    // 无歌手署名结构的精确歌名标题不因歌手未命中被冲突因子二次降权
    expect(
      scoreExternalSong(
        { title: "大约在冬季", artist: "齐秦", duration: 228 },
        { title: "大约在冬季", artist: "某 UP", duration: 228 },
      ),
    ).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
    // 混入普通词「钢琴」（非「钢琴版/指弹」版本标签）只按标题相似度计 0.7，不再乘 0.6 歌手冲突因子
    expect(plainWords).toBeCloseTo(0.7, 5);
  });

  test("歌手未命中时要求时长贴合（无歌手佐证不轻易接受同名翻唱）", () => {
    const far = scoreExternalSong(
      { title: "花田错", artist: "王力宏", duration: 228 },
      { title: "花田错", artist: "某 UP", duration: 254 },
    );
    const close = scoreExternalSong(
      { title: "花田错", artist: "王力宏", duration: 228 },
      { title: "花田错", artist: "某 UP", duration: 230 },
    );
    expect(far).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(close).toBeGreaterThanOrEqual(MATCH_SCORE_THRESHOLD);
  });

  test("扩展版本标签：Live / 乐器独奏 / 升 Key / 8D 环绕 / AI 等降权到阈值以下", () => {
    const song = { title: "有何不可", artist: "许嵩", duration: 241 };
    expect(scoreExternalSong(song, { title: "有何不可 Live", artist: "许嵩", duration: 241 })).toBeLessThan(
      MATCH_SCORE_THRESHOLD,
    );
    expect(
      scoreExternalSong(song, { title: "【吉他独奏】有何不可（许嵩）", artist: "某 UP", duration: 241 }),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(scoreExternalSong(song, { title: "【AI许嵩】有何不可 +4Key", artist: "某 UP", duration: 241 })).toBeLessThan(
      MATCH_SCORE_THRESHOLD,
    );
    expect(
      scoreExternalSong(
        { title: "座位", artist: "于冬然", duration: 209 },
        { title: "座位 8D环绕完整版", artist: "某 UP", duration: 209 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
    expect(
      scoreExternalSong(
        { title: "相信自己", artist: "零点乐队", duration: 214 },
        { title: "相信自己【零点乐队】动态鼓谱", artist: "某 UP", duration: 214 },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });

  test("歌手未命中且标题混入大段歌词文案时降权", () => {
    expect(
      scoreExternalSong(
        { title: "不如", artist: "也可", duration: 178 },
        {
          title: "‘‘不如我们拥抱后分手，不如眼泪有空偷偷流，不如这次就还你自由，不如擦肩而过别回头’’——《不如》",
          artist: "某 UP",
          duration: 180,
        },
      ),
    ).toBeLessThan(MATCH_SCORE_THRESHOLD);
  });
});

describe("buildExternalSearchKeyword", () => {
  test("去括号版本信息且不带歌手名（避免搜索范围过窄）", () => {
    expect(buildExternalSearchKeyword({ title: "愛言葉V (feat. 初音ミク)", artist: "DECO*27 / 初音ミク" })).toBe(
      "愛言葉V",
    );
    expect(buildExternalSearchKeyword({ title: "夜曲", artist: "周杰伦、费玉清" })).toBe("夜曲");
    expect(buildExternalSearchKeyword({ title: "夜曲" })).toBe("夜曲");
  });

  test("去掉书名号包装", () => {
    expect(buildExternalSearchKeyword({ title: "《夜曲》", artist: "周杰伦" })).toBe("夜曲");
  });

  test("翻译名不拼入主搜索关键词（避免扩词降低 B 站排序）", () => {
    expect(buildExternalSearchKeyword({ title: "夜に駆ける", artist: "YOASOBI" })).toBe("夜に駆ける");
  });
});

describe("buildExternalSearchKeywordWithArtist", () => {
  test("追加主歌手并去括号版本信息", () => {
    expect(buildExternalSearchKeywordWithArtist({ title: "夜曲 (Live)", artist: "周杰伦 / 费玉清" })).toBe(
      "夜曲 周杰伦",
    );
    expect(
      buildExternalSearchKeywordWithArtist({ title: "愛言葉V (feat. 初音ミク)", artist: "DECO*27 / 初音ミク" }),
    ).toBe("愛言葉V DECO*27");
    expect(buildExternalSearchKeywordWithArtist({ title: "小城夏天", artist: "LBI利比（时柏尘）" })).toBe(
      "小城夏天 LBI利比",
    );
  });

  test("无歌手或歌手与歌名相同时不重复追加", () => {
    expect(buildExternalSearchKeywordWithArtist({ title: "稻香" })).toBe("稻香");
    expect(buildExternalSearchKeywordWithArtist({ title: "夜曲", artist: "夜曲" })).toBe("夜曲");
  });

  test("不会把含 with 的英文乐队名拆错", () => {
    expect(buildExternalSearchKeywordWithArtist({ title: "Paradise", artist: "Within Temptation" })).toBe(
      "Paradise Within Temptation",
    );
  });

  test("翻译名不拼入精准搜索关键词", () => {
    expect(
      buildExternalSearchKeywordWithArtist({
        title: "夜に駆ける",
        artist: "YOASOBI",
      }),
    ).toBe("夜に駆ける YOASOBI");
  });
});

describe("buildExternalSearchKeywordWithTranslatedTitle", () => {
  test("翻译名作为兜底关键词并带主歌手", () => {
    expect(
      buildExternalSearchKeywordWithTranslatedTitle({
        title: "夜に駆ける",
        translatedTitle: "向夜晚奔去",
        artist: "YOASOBI",
      }),
    ).toBe("向夜晚奔去 YOASOBI");
  });

  test("无翻译名或翻译名与原名相同时返回空", () => {
    expect(buildExternalSearchKeywordWithTranslatedTitle({ title: "夜曲", artist: "周杰伦" })).toBe("");
    expect(
      buildExternalSearchKeywordWithTranslatedTitle({ title: "夜曲", translatedTitle: "夜曲", artist: "周杰伦" }),
    ).toBe("");
  });
});

describe("pickBestMatch", () => {
  test("优先选择时长更接近的候选", () => {
    const result = pickBestMatch({ title: "夜曲", artist: "周杰伦", duration: 210 }, [
      { title: "夜曲", artist: "Rhea_music", duration: 500 },
      { title: "夜曲", artist: "Rhea_music", duration: 212 },
    ]);
    expect(result?.candidate.duration).toBe(212);
  });

  test("倒排索引匹配与全量匹配结果一致", () => {
    const candidates = [
      { title: "在百万录音棚听 薛之谦《下雨了》", artist: "Rhea_music", bvid: "BV1", duration: 304 },
      { title: "在百万录音棚听 周杰伦《那天下雨了》", artist: "Rhea_music", bvid: "BV2", duration: 224 },
      { title: "在百万录音棚听 任然《无人之岛》", artist: "Rhea_music", bvid: "BV3", duration: 284 },
    ];
    const matcher = createCandidateMatcher(candidates);
    const song = { title: "那天下雨了", artist: "周杰伦", duration: 223 };
    expect(pickBestMatchFromMatcher(song, matcher)?.candidate.bvid).toBe("BV2");
    expect(pickBestMatchFromMatcher(song, matcher)?.candidate.bvid).toBe(
      pickBestMatch(song, candidates)?.candidate.bvid,
    );
  });
});

describe("buildBiliSearchUrl", () => {
  test("生成 B 站搜索链接并编码关键词", () => {
    expect(buildBiliSearchUrl("稻香", "周杰伦")).toBe(
      "https://search.bilibili.com/all?keyword=%E7%A8%BB%E9%A6%99%20%E5%91%A8%E6%9D%B0%E4%BC%A6",
    );
    expect(buildBiliSearchUrl("稻香")).toBe("https://search.bilibili.com/all?keyword=%E7%A8%BB%E9%A6%99");
  });
});

describe("fetchExternalPlaylistFromLink - PlaylistOut 解析", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  const resolvePlaylist = (overrides: Partial<PlaylistOutPlaylistResult> = {}, platform = "qishui") => ({
    success: true,
    data: {
      kind: "playlist" as const,
      platform,
      result: {
        platform,
        id: "123",
        name: "汽水歌单",
        creator: "某人",
        coverUrl: "https://example.com/cover.jpg",
        trackCount: 2,
        tracks: [
          { index: 1, title: "歌一", artist: "歌手一", id: "t1", durationMs: 185500 },
          { index: 2, title: "歌二", artist: "歌手二", id: "t2", durationMs: 240000 },
        ],
        ...overrides,
      },
    },
  });

  test("所有外部歌单链接统一交给 PlaylistOut 解析并映射曲目", async () => {
    const playlistOutMock = vi.fn(async () => resolvePlaylist());
    const restore = withElectronMock({ fetchPlaylistOutPlaylist: playlistOutMock });
    try {
      const playlist = await fetchExternalPlaylistFromLink("https://qishui.douyin.com/s/abc/");
      expect(playlistOutMock).toHaveBeenCalledWith("https://qishui.douyin.com/s/abc/");
      expect(playlist).toEqual({
        source: "qishui",
        id: "123",
        title: "汽水歌单",
        intro: "创建者：某人",
        coverUrl: "https://example.com/cover.jpg",
        itemCount: 2,
        totalCount: 2,
        previewOnly: false,
        notice: undefined,
        items: [
          { title: "歌一", artist: "歌手一", duration: 186, sourceId: "t1" },
          { title: "歌二", artist: "歌手二", duration: 240, sourceId: "t2" },
        ],
      });
    } finally {
      restore();
    }
  });

  test("网易云 / QQ 音乐 / 酷狗链接不再走本地接口，直接请求 PlaylistOut", async () => {
    const playlistOutMock = vi.fn(async () =>
      resolvePlaylist(
        {
          tracks: [{ title: "直接解析", artist: "歌手", id: "3472139655", durationMs: 188823 }],
        },
        "netease",
      ),
    );
    const restore = withElectronMock({ fetchPlaylistOutPlaylist: playlistOutMock });
    try {
      const playlist = await fetchExternalPlaylistFromLink("https://music.163.com/#/playlist?id=3778678");
      expect(playlistOutMock).toHaveBeenCalledWith("https://music.163.com/#/playlist?id=3778678");
      expect(playlist.source).toBe("netease");
      expect(playlist.items).toEqual([{ title: "直接解析", artist: "歌手", duration: 189, sourceId: "3472139655" }]);
    } finally {
      restore();
    }
  });

  test("传入酷狗登录凭证时透传给 PlaylistOut", async () => {
    const playlistOutMock = vi.fn(async () => resolvePlaylist({}, "kugou"));
    const restore = withElectronMock({ fetchPlaylistOutPlaylist: playlistOutMock });
    try {
      await fetchExternalPlaylistFromLink("https://www.kugou.com/yy/special/single/2724766.html", {
        token: "kugou-token",
        userid: "123456",
      });
      expect(playlistOutMock).toHaveBeenCalledWith("https://www.kugou.com/yy/special/single/2724766.html", {
        token: "kugou-token",
        userid: "123456",
      });
    } finally {
      restore();
    }
  });

  test("空输入不发请求", async () => {
    const playlistOutMock = vi.fn();
    const restore = withElectronMock({ fetchPlaylistOutPlaylist: playlistOutMock });
    try {
      await expect(fetchExternalPlaylistFromLink("   ")).rejects.toThrow("请输入歌单链接");
      expect(playlistOutMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test("PlaylistOut 预览模式标记 previewOnly 并透出 retrieval.message", async () => {
    const restore = withElectronMock({
      fetchPlaylistOutPlaylist: vi.fn(async () =>
        resolvePlaylist(
          {
            platform: "kugou",
            trackCount: 417,
            tracks: [{ title: "预览曲", artist: "歌手", id: "hash1", durationMs: 100000 }],
            retrieval: { mode: "preview", reason: "auth_required", message: "未登录仅能获取前 10 首预览" },
          },
          "kugou",
        ),
      ),
    });
    try {
      const playlist = await fetchExternalPlaylistFromLink("分享歌单 https://www.kugou.com/songlist/gcid_abc/ 快来听");
      expect(playlist.source).toBe("kugou");
      expect(playlist.previewOnly).toBe(true);
      expect(playlist.totalCount).toBe(417);
      expect(playlist.notice).toBe("未登录仅能获取前 10 首预览");
    } finally {
      restore();
    }
  });

  test("PlaylistOut 返回错误信封时转成中文错误提示", async () => {
    const restore = withElectronMock({
      fetchPlaylistOutPlaylist: vi.fn(async () => ({
        success: false,
        error: { code: "UNSUPPORTED_URL", message: "Unsupported URL" },
      })),
    });
    try {
      await expect(fetchExternalPlaylistFromLink("https://example.com/abc")).rejects.toThrow("无法识别该歌单链接");
    } finally {
      restore();
    }
  });

  test("PlaylistOut 返回用户歌单集合时提示暂不支持", async () => {
    const restore = withElectronMock({
      fetchPlaylistOutPlaylist: vi.fn(async () => ({
        success: true,
        data: { kind: "user_playlists", platform: "netease", result: {} },
      })),
    });
    try {
      await expect(fetchExternalPlaylistFromLink("https://example.com/user")).rejects.toThrow(
        "暂不支持导入用户全部歌单",
      );
    } finally {
      restore();
    }
  });
});

describe("酷狗扫码登录", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("获取二维码并查询扫码状态", async () => {
    const qrMock = vi.fn(async () => ({
      success: true,
      data: { qrcode: "qr-123", qrcodeImg: "data:image/png;base64,abc", loginUrl: "https://example.com" },
    }));
    const checkMock = vi.fn(async () => ({
      success: true,
      data: { status: "success", token: "kugou-token", userid: "123456" },
    }));
    const restore = withElectronMock({ fetchKugouLoginQr: qrMock, checkKugouLoginQr: checkMock });
    try {
      await expect(fetchKugouLoginQr()).resolves.toMatchObject({ qrcode: "qr-123" });
      await expect(checkKugouLoginQr("qr-123")).resolves.toMatchObject({
        status: "success",
        token: "kugou-token",
        userid: "123456",
      });
      expect(checkMock).toHaveBeenCalledWith("qr-123");
    } finally {
      restore();
    }
  });

  test("二维码接口限流时转成中文提示", async () => {
    const restore = withElectronMock({
      fetchKugouLoginQr: vi.fn(async () => ({
        success: false,
        error: { code: "RATE_LIMITED", message: "Too many requests" },
      })),
    });
    try {
      await expect(fetchKugouLoginQr()).rejects.toThrow("请求过于频繁");
    } finally {
      restore();
    }
  });
});
