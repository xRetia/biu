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
  parseExternalPlaylistLink,
  parseManualPlaylistText,
} from "@/common/utils/external-playlist";
import { fetchExternalPlaylist } from "@/service/external-playlist";

describe("parseExternalPlaylistLink", () => {
  test("解析网易云歌单链接", () => {
    expect(parseExternalPlaylistLink("https://music.163.com/#/playlist?id=3778678")).toEqual({
      source: "netease",
      id: "3778678",
    });
    expect(parseExternalPlaylistLink("https://music.163.com/playlist?id=123456")).toEqual({
      source: "netease",
      id: "123456",
    });
  });

  test("解析 QQ 音乐歌单链接", () => {
    expect(parseExternalPlaylistLink("https://y.qq.com/n/ryqq/playlist/8063700098")).toEqual({
      source: "qqmusic",
      id: "8063700098",
    });
  });

  test("解析酷狗歌单链接", () => {
    expect(parseExternalPlaylistLink("https://www.kugou.com/yy/special/single/2724766.html")).toEqual({
      source: "kugou",
      id: "2724766",
    });
  });

  test("解析酷狗移动版与分享长链接", () => {
    expect(parseExternalPlaylistLink("https://m.kugou.com/plist/list/2724766?json=true")).toEqual({
      source: "kugou",
      id: "2724766",
    });
    expect(
      parseExternalPlaylistLink("http://web.kugou.com/?action=single&share_type=special&id=2724766&isnew=1"),
    ).toEqual({
      source: "kugou",
      id: "2724766",
    });
  });

  test("解析酷狗收藏列表分享页链接（电脑版分享出的 gcid 链接）", () => {
    expect(
      parseExternalPlaylistLink(
        "https://m.kugou.com/songlist/gcid_3ztix2e6z2z0b7/?src_cid=3ztix2e6z2z0b7&uid=1551563446&chl=message&iszlist=1",
      ),
    ).toEqual({
      source: "kugou",
      id: "gcid_3ztix2e6z2z0b7",
    });
    expect(parseExternalPlaylistLink("https://m.kugou.com/songlist/gcid_3ztix2e6z2z0b7/")).toEqual({
      source: "kugou",
      id: "gcid_3ztix2e6z2z0b7",
    });
  });

  test("不把酷狗分享短链与单曲分享链接识别为歌单", () => {
    expect(parseExternalPlaylistLink("https://t4.kugou.com/song.html?id=6CMk356G8V2")).toBeNull();
    expect(parseExternalPlaylistLink("https://www.kugou.com/share/6CMk356G8V2.html?id=6CMk356G8V2")).toBeNull();
  });

  test("拒绝非歌单链接与空输入", () => {
    expect(parseExternalPlaylistLink("https://www.bilibili.com/video/BV1xx411c7mD")).toBeNull();
    expect(parseExternalPlaylistLink("https://example.com/playlist?id=1")).toBeNull();
    expect(parseExternalPlaylistLink("https://evil-kugou.com/yy/special/single/2724766.html")).toBeNull();
    expect(parseExternalPlaylistLink("https://notkugou.com/plist/list/2724766")).toBeNull();
    expect(parseExternalPlaylistLink("")).toBeNull();
  });
});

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

describe("getExternalSourceLabel", () => {
  test("各平台展示名", () => {
    expect(getExternalSourceLabel("netease")).toBe("网易云音乐");
    expect(getExternalSourceLabel("qqmusic")).toBe("QQ 音乐");
    expect(getExternalSourceLabel("kugou")).toBe("酷狗");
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

describe("fetchExternalPlaylist - 网易云曲目补齐", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("超长歌单只给部分 tracks 时按 trackIds 批量补齐并保持顺序", async () => {
    const trackIds = Array.from({ length: 450 }, (_, i) => ({ id: i + 1 }));
    const partialTracks = trackIds.slice(0, 10).map(({ id }) => ({
      id,
      name: `歌名${id}`,
      dt: 180000,
      ar: [{ name: `歌手${id}` }],
    }));
    const detailMock = vi.fn(async (ids: number[]) => ({
      code: 200,
      // 故意逆序返回，验证最终按 trackIds 顺序还原
      songs: [...ids].reverse().map(id => ({
        id,
        name: `歌名${id}`,
        duration: 180000,
        artists: [{ name: `歌手${id}` }],
      })),
    }));
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: { id: 1, name: "超长歌单", trackCount: 450, trackIds, tracks: partialTracks },
      })),
      fetchNeteaseSongsDetail: detailMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "netease", id: "1" });
      expect(playlist.itemCount).toBe(450);
      expect(playlist.totalCount).toBe(450);
      expect(playlist.items[0]).toEqual({ title: "歌名1", artist: "歌手1", duration: 180, sourceId: "1" });
      expect(playlist.items[10]).toEqual({ title: "歌名11", artist: "歌手11", duration: 180, sourceId: "11" });
      expect(playlist.items.at(-1)?.title).toBe("歌名450");
      // 450 首里前 10 首已有，剩 440 首按 200 一批 → 3 批（200、200、40）
      expect(detailMock).toHaveBeenCalledTimes(3);
    } finally {
      restore();
    }
  });

  test("部分歌曲未返回时不中断，itemCount 反映实际获取数", async () => {
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: {
          id: 1,
          name: "测试歌单",
          trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }],
          tracks: [{ id: 1, name: "歌1" }],
        },
      })),
      fetchNeteaseSongsDetail: vi.fn(async () => ({
        code: 200,
        songs: [{ id: 3, name: "歌3", artists: [{ name: "甲" }] }],
      })),
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "netease", id: "1" });
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌3"]);
      expect(playlist.itemCount).toBe(2);
      expect(playlist.totalCount).toBe(3);
    } finally {
      restore();
    }
  });

  test("小歌单 tracks 与 trackIds 一致时不额外请求批量详情", async () => {
    const detailMock = vi.fn();
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: {
          id: 1,
          name: "小歌单",
          trackIds: [{ id: 1 }, { id: 2 }],
          tracks: [
            { id: 1, name: "歌1", ar: [{ name: "甲" }] },
            { id: 2, name: "歌2", ar: [{ name: "乙" }] },
          ],
        },
      })),
      fetchNeteaseSongsDetail: detailMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "netease", id: "1" });
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌2"]);
      expect(detailMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test("网易云 tns 翻译名映射为 translatedTitle", async () => {
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: {
          id: 1,
          name: "翻译名歌单",
          trackIds: [{ id: 1 }],
          tracks: [
            {
              id: 1,
              name: "夜に駆ける",
              tns: ["向夜晚奔去"],
              alia: ["别名"],
              dt: 261000,
              ar: [{ name: "YOASOBI" }],
            },
          ],
        },
      })),
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "netease", id: "1" });
      expect(playlist.items[0]).toEqual({
        title: "夜に駆ける",
        translatedTitle: "向夜晚奔去",
        artist: "YOASOBI",
        duration: 261,
        sourceId: "1",
      });
    } finally {
      restore();
    }
  });

  test("网易云批量 song/detail 的 transNames/alias 也能映射为 translatedTitle", async () => {
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: {
          id: 1,
          name: "翻译名歌单",
          trackIds: [{ id: 1 }],
          tracks: [],
        },
      })),
      fetchNeteaseSongsDetail: vi.fn(async () => ({
        code: 200,
        songs: [
          {
            id: 1,
            name: "ヒバナ",
            transNames: ["火花"],
            alias: ["别名"],
            duration: 204573,
            artists: [{ name: "DECO*27" }],
          },
        ],
      })),
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "netease", id: "1" });
      expect(playlist.items[0]).toEqual({
        title: "ヒバナ",
        translatedTitle: "火花",
        artist: "DECO*27",
        duration: 205,
        sourceId: "1",
      });
    } finally {
      restore();
    }
  });
});

describe("fetchExternalPlaylist - 酷狗收藏列表分享页", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("解析内嵌 window.$output：只取预览曲目并标记 previewOnly", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"encode_gic":"gcid_3ztix2e6z2z0b7","info":{"listinfo":{"name":"喜欢的音乐","count":191,"intro":""},"songs":[{"name":"周林枫 - 镜中渊","timelen":180000},{"name":"LBI利比 - 小城夏天}带花括号","timelen":200500}]}};</script></body></html>`;
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_3ztix2e6z2z0b7" });
      expect(playlist.title).toBe("喜欢的音乐");
      expect(playlist.itemCount).toBe(2);
      expect(playlist.totalCount).toBe(191);
      expect(playlist.previewOnly).toBe(true);
      expect(playlist.items).toEqual([
        { title: "镜中渊", artist: "周林枫", duration: 180 },
        { title: "小城夏天}带花括号", artist: "LBI利比", duration: 201 },
      ]);
    } finally {
      restore();
    }
  });

  test("收藏列表按名称枚举 collection 并分页拉取全量歌曲", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"喜欢的音乐","count":3,"list_create_userid":1551563446},"songs":[{"name":"歌手甲 - 预览歌","timelen":180000}]}};</script></body></html>`;
    const firstPageSongs = Array.from({ length: 200 }, (_, index) => ({
      name: `歌手 - 歌${index + 1}`,
      timelen: 180000,
    }));
    const collectionMock = vi.fn(async (gid: string, beginIdx: number, pagesize: number) => {
      if (gid === "collection_3_1551563446_1_0") {
        return { data: { list_info: { name: "默认收藏" }, count: 1, songs: [] } };
      }
      if (gid === "collection_3_1551563446_2_0") {
        if (pagesize === 2) {
          return { data: { list_info: { name: "喜欢的音乐" }, count: 201, songs: [] } };
        }
        if (beginIdx === 0) {
          return { data: { count: 201, songs: firstPageSongs } };
        }
        return { data: { count: 201, songs: [{ name: "歌手 - 最后一首", timelen: 60000 }] } };
      }
      return { data: {} };
    });
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_test" });
      expect(playlist.previewOnly).toBe(false);
      expect(playlist.itemCount).toBe(201);
      expect(playlist.totalCount).toBe(201);
      expect(playlist.items[0]).toEqual({ title: "歌1", artist: "歌手", duration: 180 });
      expect(playlist.items.at(-1)).toEqual({ title: "最后一首", artist: "歌手", duration: 60 });
      // 枚举 _1、_2 两次 + 全量分页两次（第二页 1 首 < 200 结束）
      expect(collectionMock).toHaveBeenCalledTimes(4);
    } finally {
      restore();
    }
  });

  test("枚举不到同名收藏列表时回退分享页预览", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"找不到的列表","count":191,"list_create_userid":1551563446},"songs":[{"name":"周林枫 - 镜中渊","timelen":180000}]}};</script></body></html>`;
    const collectionMock = vi.fn(async () => ({ data: {} }));
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_x" });
      expect(playlist.previewOnly).toBe(true);
      expect(playlist.itemCount).toBe(1);
      expect(playlist.totalCount).toBe(191);
      expect(playlist.items).toEqual([{ title: "镜中渊", artist: "周林枫", duration: 180 }]);
      // 连续 20 个空列表后停止枚举（列表序号存在空档）
      expect(collectionMock).toHaveBeenCalledTimes(20);
    } finally {
      restore();
    }
  });

  test("分享页带 global_collection_id 时直接拉全，不再枚举", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"歌单X","count":3,"list_create_userid":1,"global_collection_id":"collection_3_1_5_0"},"songs":[{"name":"甲 - 预览歌","timelen":180000}]}};</script></body></html>`;
    const collectionMock = vi.fn(async (gid: string, beginIdx: number, pagesize: number) => {
      if (gid !== "collection_3_1_5_0" || beginIdx !== 0) return { data: {} };
      if (pagesize === 2) {
        return { data: { list_info: { name: "歌单X" }, count: 3, songs: [] } };
      }
      return {
        data: {
          count: 3,
          songs: [
            { name: "甲 - 歌1", hash: "H1" },
            { name: "乙 - 歌2", hash: "H2" },
            { name: "丙 - 歌3", hash: "H3" },
          ],
        },
      };
    });
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_x" });
      expect(playlist.itemCount).toBe(3);
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌2", "歌3"]);
      // 直连探测一次 + 分页一次，没有走枚举
      expect(collectionMock).toHaveBeenCalledTimes(2);
      expect(collectionMock.mock.calls[0][0]).toBe("collection_3_1_5_0");
    } finally {
      restore();
    }
  });

  test("序号中间有空档仍能枚举到后面的列表", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"慢节奏","count":4,"list_create_userid":857095676},"songs":[{"name":"甲 - 预览","timelen":180000}]}};</script></body></html>`;
    const collectionMock = vi.fn(async (gid: string, beginIdx: number, pagesize: number) => {
      if (pagesize === 2) {
        if (gid === "collection_3_857095676_4_0") {
          return { data: { list_info: { name: "慢节奏" }, count: 4, songs: [] } };
        }
        return { data: {} };
      }
      if (gid === "collection_3_857095676_4_0" && beginIdx === 0) {
        return {
          data: {
            count: 4,
            songs: [
              { name: "甲 - 歌1", hash: "H1" },
              { name: "甲 - 歌2", hash: "H2" },
              { name: "甲 - 歌3", hash: "H3" },
              { name: "甲 - 歌4", hash: "H4" },
            ],
          },
        };
      }
      return { data: {} };
    });
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_slow" });
      expect(playlist.itemCount).toBe(4);
      expect(playlist.previewOnly).toBe(false);
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌2", "歌3", "歌4"]);
      // 探测 n=1、2、3 空 + n=4 命中 + 分页 1 次
      expect(collectionMock).toHaveBeenCalledTimes(5);
    } finally {
      restore();
    }
  });

  test("页面没有内嵌数据时返回空并抛出获取失败", async () => {
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => "<html><body>no data</body></html>"),
    });

    try {
      await expect(fetchExternalPlaylist({ source: "kugou", id: "gcid_bad" })).rejects.toThrow("未能获取酷狗歌单内容");
    } finally {
      restore();
    }
  });
});

describe("fetchExternalPlaylist - 网易云限流重试", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("批量详情遇到 406 操作频繁时等待重试并补齐缺失曲目", async () => {
    vi.useFakeTimers();
    const detailMock = vi
      .fn()
      .mockResolvedValueOnce({ code: 406, msg: "操作频繁，请稍候再试", songs: [] })
      .mockResolvedValueOnce({
        code: 200,
        songs: [
          { id: 2, name: "歌2", artists: [{ name: "乙" }] },
          { id: 3, name: "歌3", artists: [{ name: "丙" }] },
        ],
      });
    const restore = withElectronMock({
      fetchNeteasePlaylist: vi.fn(async () => ({
        code: 200,
        playlist: {
          id: 1,
          name: "限流歌单",
          trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }],
          tracks: [{ id: 1, name: "歌1" }],
        },
      })),
      fetchNeteaseSongsDetail: detailMock,
    });

    try {
      const promise = fetchExternalPlaylist({ source: "netease", id: "1" });
      await vi.runAllTimersAsync();
      const playlist = await promise;
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌2", "歌3"]);
      expect(playlist.itemCount).toBe(3);
      expect(detailMock).toHaveBeenCalledTimes(2);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });
});

describe("fetchExternalPlaylist - 酷狗去重与分页边界", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("接口返回重复歌曲与屏蔽空记录时去重并生成提示说明", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"收藏","count":4,"list_create_userid":1},"songs":[]}};</script></body></html>`;
    const collectionMock = vi.fn(async (_gid: string, beginIdx: number, pagesize: number) => {
      if (pagesize === 2) {
        return { data: { list_info: { name: "收藏" }, count: 4, songs: [] } };
      }
      if (beginIdx === 0) {
        return {
          data: {
            count: 4,
            songs: [
              { name: "甲 - 歌A", timelen: 1000, hash: "H1" },
              { name: "甲 - 歌A", timelen: 1000, hash: "H1" },
              { name: "乙 - 歌B", timelen: 2000, hash: "H2" },
              {},
            ],
          },
        };
      }
      return { data: { count: 4, songs: [] } };
    });
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_dup" });
      expect(playlist.items.map(item => item.title)).toEqual(["歌A", "歌B"]);
      expect(playlist.itemCount).toBe(2);
      expect(playlist.totalCount).toBe(2);
      expect(playlist.notice).toBe(
        "歌单共 4 条记录：1 首被酷狗屏蔽（接口不返回歌名，无法导入），1 首重复收藏已去重，实际可导入 2 首",
      );
    } finally {
      restore();
    }
  });

  test("某页返回不足 200 首但未到总数时继续翻页", async () => {
    const html = `<!doctype html><html><body><script>window.$output = {"info":{"listinfo":{"name":"短页歌单","count":4,"list_create_userid":1},"songs":[]}};</script></body></html>`;
    const collectionMock = vi.fn(async (_gid: string, beginIdx: number, pagesize: number) => {
      if (pagesize === 2) {
        return { data: { list_info: { name: "短页歌单" }, count: 4, songs: [] } };
      }
      if (beginIdx === 0) {
        return {
          data: {
            count: 4,
            songs: [
              { name: "甲 - 歌1", timelen: 1000, hash: "H1" },
              { name: "甲 - 歌2", timelen: 1000, hash: "H2" },
            ],
          },
        };
      }
      if (beginIdx === 200) {
        return {
          data: {
            count: 4,
            songs: [
              { name: "甲 - 歌3", timelen: 1000, hash: "H3" },
              { name: "甲 - 歌4", timelen: 1000, hash: "H4" },
            ],
          },
        };
      }
      return { data: { count: 4, songs: [] } };
    });
    const restore = withElectronMock({
      fetchKugouSongListPage: vi.fn(async () => html),
      fetchKugouCollectionPage: collectionMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "gcid_short" });
      expect(playlist.items.map(item => item.title)).toEqual(["歌1", "歌2", "歌3", "歌4"]);
      expect(playlist.itemCount).toBe(4);
    } finally {
      restore();
    }
  });
});

describe("fetchExternalPlaylist - QQ 音乐歌单", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("旧接口返回 privacy error 时用 musicu aiDissInfo 兜底并分页拉全", async () => {
    const dissInfoMock = vi.fn(async (_id: string, begin: number) => {
      if (begin === 0) {
        return {
          req_0: {
            code: 0,
            data: {
              total_song_num: 1001,
              hasmore: 1,
              dirinfo: { title: "甜度爆表", desc: "简介", picurl: "https://img/cover.jpg" },
              songlist: Array.from({ length: 1000 }, (_, index) => ({
                name: `歌${index + 1}`,
                singer: [{ name: "歌手" }],
                interval: 100,
              })),
            },
          },
        };
      }
      return {
        req_0: {
          code: 0,
          data: {
            total_song_num: 1001,
            hasmore: 0,
            songlist: [
              { name: "最后一首", subtitle: "最终译名", singer: [{ name: "甲" }, { name: "乙" }], interval: 200 },
            ],
          },
        },
      };
    });
    const restore = withElectronMock({
      fetchQQMusicPlaylist: vi.fn(async () => ({ code: 0, subcode: 4000, msg: "check privacy error!" })),
      fetchQQMusicDissInfo: dissInfoMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "qqmusic", id: "7707261125" });
      expect(playlist.title).toBe("甜度爆表");
      expect(playlist.intro).toBe("简介");
      expect(playlist.coverUrl).toBe("https://img/cover.jpg");
      expect(playlist.itemCount).toBe(1001);
      expect(playlist.totalCount).toBe(1001);
      expect(playlist.items[0]).toEqual({ title: "歌1", artist: "歌手", duration: 100 });
      expect(playlist.items.at(-1)).toEqual({
        title: "最后一首",
        translatedTitle: "最终译名",
        artist: "甲 / 乙",
        duration: 200,
      });
      expect(dissInfoMock).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  test("旧接口正常返回时直接使用，不请求 aiDissInfo", async () => {
    const dissInfoMock = vi.fn();
    const restore = withElectronMock({
      fetchQQMusicPlaylist: vi.fn(async () => ({
        code: 0,
        cdlist: [
          {
            disstid: "8063700098",
            dissname: "测试歌单",
            songnum: 2,
            songlist: [
              { songname: "歌A", subtitle: "歌A译名", singer: [{ name: "甲" }], interval: 120 },
              { songname: "歌B", singer: [{ name: "乙" }], interval: 180 },
            ],
          },
        ],
      })),
      fetchQQMusicDissInfo: dissInfoMock,
    });

    try {
      const playlist = await fetchExternalPlaylist({ source: "qqmusic", id: "8063700098" });
      expect(playlist.title).toBe("测试歌单");
      expect(playlist.items.map(item => item.title)).toEqual(["歌A", "歌B"]);
      expect(playlist.items[0].translatedTitle).toBe("歌A译名");
      expect(playlist.itemCount).toBe(2);
      expect(dissInfoMock).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  test("旧接口与 aiDissInfo 均无数据时抛出获取失败", async () => {
    const restore = withElectronMock({
      fetchQQMusicPlaylist: vi.fn(async () => ({ code: 0, subcode: 4000 })),
      fetchQQMusicDissInfo: vi.fn(async () => ({ req_0: { code: 0, data: {} } })),
    });

    try {
      await expect(fetchExternalPlaylist({ source: "qqmusic", id: "bad" })).rejects.toThrow("未能获取 QQ 音乐歌单内容");
    } finally {
      restore();
    }
  });
});

describe("fetchExternalPlaylist - 酷狗公开歌单翻页边界", () => {
  const withElectronMock = (mock: Record<string, unknown>) => {
    const target = window as unknown as { electron: unknown };
    const original = target.electron;
    target.electron = mock;
    return () => {
      target.electron = original;
    };
  };

  test("pagesize=0 时按默认页大小计算页数且不会无限翻页", async () => {
    const pageMock = vi.fn(async (_id: string, page: number) => ({
      info: { specialname: "测试歌单" },
      list: {
        pagesize: 0,
        list: {
          total: 25,
          info: page === 1 ? [{ filename: "甲 - 歌1", duration: 100 }] : [],
        },
      },
    }));
    const restore = withElectronMock({ fetchKugouPlaylistPage: pageMock });
    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "123" });
      expect(playlist.items).toHaveLength(1);
      // 第 2 页返回空页后立即停止，不会按异常 pagesize 无限请求
      expect(pageMock).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });

  test("后续页返回空列表时停止翻页", async () => {
    const pageMock = vi.fn(async (_id: string, page: number) => ({
      info: { specialname: "测试歌单" },
      list: {
        pagesize: 10,
        list: {
          total: 100,
          info: page === 1 ? [{ filename: "甲 - 歌1", duration: 100 }] : [],
        },
      },
    }));
    const restore = withElectronMock({ fetchKugouPlaylistPage: pageMock });
    try {
      const playlist = await fetchExternalPlaylist({ source: "kugou", id: "123" });
      expect(playlist.items).toHaveLength(1);
      expect(pageMock).toHaveBeenCalledTimes(2);
    } finally {
      restore();
    }
  });
});
