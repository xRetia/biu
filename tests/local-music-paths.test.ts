import path from "node:path";
import { describe, expect, test } from "vitest";

import { coverCandidatesFor, lrcCandidatesFor } from "../electron/ipc/local-music-paths";

const join = (...parts: string[]) => path.join(...parts);

describe("本地音频伴随文件匹配规则", () => {
  describe("lrcCandidatesFor", () => {
    test("优先同名 .lrc，其次元数据标题 .lrc", () => {
      const candidates = lrcCandidatesFor("D:/music/track01.flac", "海阔天空");
      expect(candidates[0]).toBe(join("D:/music", "track01.lrc"));
      expect(candidates).toContain(join("D:/music", "海阔天空.lrc"));
    });

    test("标题与文件名相同时不产生重复候选", () => {
      const candidates = lrcCandidatesFor("D:/music/海阔天空.mp3", "海阔天空");
      expect(candidates).toEqual([join("D:/music", "海阔天空.lrc")]);
    });

    test("标题含 Windows 非法字符时补替换后的候选", () => {
      const candidates = lrcCandidatesFor("D:/music/a.mp3", 'AC/DC: "Best"');
      expect(candidates).toContain(join("D:/music", "AC_DC_ _Best_.lrc"));
    });

    test("大小写不同的候选按路径去重", () => {
      const candidates = lrcCandidatesFor("D:/Music/Song.mp3", "Song");
      expect(candidates).toHaveLength(1);
    });
  });

  describe("coverCandidatesFor", () => {
    test("同名封面优先于通用命名", () => {
      const candidates = coverCandidatesFor("D:/music/track01.flac");
      expect(candidates[0]).toBe(join("D:/music", "track01.jpg"));
      expect(candidates.indexOf(join("D:/music", "cover.jpg"))).toBeGreaterThan(
        candidates.indexOf(join("D:/music", "track01.webp")),
      );
    });

    test("覆盖 jpg/jpeg/png/webp 与 cover/folder/front/album 命名", () => {
      const candidates = coverCandidatesFor("D:/music/song.mp3");
      for (const ext of [".jpg", ".jpeg", ".png", ".webp"]) {
        expect(candidates).toContain(join("D:/music", `song${ext}`));
        expect(candidates).toContain(join("D:/music", `cover${ext}`));
        expect(candidates).toContain(join("D:/music", `folder${ext}`));
      }
    });
  });
});
