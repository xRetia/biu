import { describe, expect, test, vi } from "vitest";

import { decodeLyricFile, parseLyricFile, parseSrtToLines } from "@/components/lyrics/lyric-file";
import { getSubtitleTrackKind, pickAutoSubtitleTrack, sortSubtitleTracks } from "@/components/lyrics/subtitle-tracks";

vi.mock("@/service/web-player", () => ({ getWebPlayerInfo: vi.fn() }));
vi.mock("@/service/ai-lyrics", () => ({ getLyric: vi.fn() }));

const aiZh = { lan: "ai-zh", lan_doc: "中文", type: 1, ai_type: 0, subtitle_url: "//s/ai-zh.json" };
const aiEn = { lan: "ai-en", lan_doc: "English", type: 1, ai_type: 1, subtitle_url: "//s/ai-en.json" };
const manualEn = { lan: "en-US", lan_doc: "英语", type: 0, subtitle_url: "//s/en.json" };
const manualZh = { lan: "zh-CN", lan_doc: "中文（中国）", type: 0, subtitle_url: "//s/zh.json" };

describe("字幕轨分类与排序", () => {
  test("按 lan / type / ai_type 判断字幕来源", () => {
    expect(getSubtitleTrackKind(manualZh)).toBe("manual");
    expect(getSubtitleTrackKind(aiZh)).toBe("ai");
    expect(getSubtitleTrackKind(aiEn)).toBe("ai-translated");
    // 只有 lan 前缀、缺少 type 的旧数据也能识别为 AI
    expect(getSubtitleTrackKind({ lan: "ai-zh" })).toBe("ai");
  });

  test("UP 主上传在前，同类型中文优先，去掉没有地址的轨", () => {
    const sorted = sortSubtitleTracks([aiEn, aiZh, manualEn, { lan: "ai-ja", type: 1 }, manualZh]);

    expect(sorted.map(track => track.lan)).toEqual(["zh-CN", "en-US", "ai-zh", "ai-en"]);
  });

  test("自动选择跳过 AI 机翻；全是机翻时不选", () => {
    expect(pickAutoSubtitleTrack([aiEn, aiZh])?.lan).toBe("ai-zh");
    expect(pickAutoSubtitleTrack([aiZh, manualEn])?.lan).toBe("en-US");
    expect(pickAutoSubtitleTrack([aiEn])).toBeUndefined();
    expect(pickAutoSubtitleTrack(undefined)).toBeUndefined();
  });
});

describe("歌词文件解析", () => {
  test("SRT：取开始时间，多行合并，去掉样式标签", () => {
    const srt = [
      "1",
      "00:00:01,500 --> 00:00:03,000",
      "<i>第一句</i>",
      "",
      "2",
      "00:01:02,050 --> 00:01:05,000",
      "{\\an8}第二句",
      "第二行",
      "",
    ].join("\r\n");

    expect(parseSrtToLines(srt)).toEqual([
      { time: 1500, text: "第一句" },
      { time: 62050, text: "第二句 第二行" },
    ]);
  });

  test("WebVTT：跳过文件头，小时可省略", () => {
    const vtt = "WEBVTT\n\n00:05.000 --> 00:07.000\n你好\n\n01:00:00.250 --> 01:00:01.000\n再见\n";

    expect(parseLyricFile("song.vtt", vtt)).toEqual([
      { time: 5000, text: "你好" },
      { time: 3600250, text: "再见" },
    ]);
  });

  test("LRC 与 .txt：有时间标签按 LRC 解析，否则按 SRT 尝试", () => {
    expect(parseLyricFile("song.lrc", "[00:12.30]歌词")).toEqual([{ time: 12300, text: "歌词" }]);
    expect(parseLyricFile("song.txt", "[00:01.00]歌词")).toEqual([{ time: 1000, text: "歌词" }]);
    expect(parseLyricFile("song.txt", "1\n00:00:02,000 --> 00:00:03,000\n歌词\n")).toEqual([
      { time: 2000, text: "歌词" },
    ]);
    expect(parseLyricFile("song.lrc", "没有时间标签的纯文本")).toEqual([]);
  });

  test("解码：UTF-8（含 BOM）直接读取，非 UTF-8 按 GB18030 读取", () => {
    const utf8 = new TextEncoder().encode("﻿[00:01.00]中文");
    expect(parseLyricFile("a.lrc", decodeLyricFile(utf8.buffer))).toEqual([{ time: 1000, text: "中文" }]);

    // 「中文」的 GBK 编码
    const gbk = new Uint8Array([0x5b, 0x30, 0x30, 0x3a, 0x30, 0x31, 0x2e, 0x30, 0x30, 0x5d, 0xd6, 0xd0, 0xce, 0xc4]);
    expect(decodeLyricFile(gbk.buffer)).toBe("[00:01.00]中文");

    // 带 BOM 的 UTF-16LE（Windows 记事本「Unicode」）
    const text = "[00:01.00]中文";
    const utf16 = new Uint8Array(2 + text.length * 2);
    utf16.set([0xff, 0xfe]);
    for (let i = 0; i < text.length; i += 1) {
      utf16[2 + i * 2] = text.charCodeAt(i) & 0xff;
      utf16[3 + i * 2] = text.charCodeAt(i) >> 8;
    }
    expect(decodeLyricFile(utf16.buffer)).toBe(text);
  });

  test("还原 HTML 实体；增强型 LRC 的逐字时间解析成词时间", () => {
    expect(parseSrtToLines("1\n00:00:01,000 --> 00:00:02,000\nRock &amp; Roll &lt;3\n")).toEqual([
      { time: 1000, text: "Rock & Roll <3" },
    ]);
    expect(parseLyricFile("a.lrc", "[00:01.00]<00:01.00>逐<00:01.50>字")).toEqual([
      {
        time: 1000,
        text: "逐字",
        words: [
          { start: 1000, end: 1500, text: "逐" },
          // 最后一个词没有结束标签，顺延到行尾（没有下一行时最多 6 秒）
          { start: 1500, end: 7000, text: "字" },
        ],
      },
    ]);
  });

  test("未闭合的尖括号很长时也能很快解析完", () => {
    const line = "<".repeat(200000);
    const start = performance.now();
    parseSrtToLines(`1\n00:00:01,000 --> 00:00:02,000\n${line}\n`);

    expect(performance.now() - start).toBeLessThan(1000);
  });
});
