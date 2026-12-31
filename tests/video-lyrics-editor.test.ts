import { expect, test } from "vitest";

import { clockLabel, mergeNext, moveVerse, splitAt, validVerses } from "@/components/lyrics/video/editor";
import { findVideoDownload } from "@/components/lyrics/video/media";
import { cleanCaption } from "@/components/lyrics/video/segments";

const lines = [
  { time: 1200, text: "门口的长椅", review: true },
  { time: 4000, text: "还在原地", review: false },
];

test("在光标处拆分时优先使用当前画面时间，越界时估计并标记，不产生重复时间", () => {
  const exact = splitAt(lines, 0, 3, 2272, 7850);
  expect(exact.map(l => [l.time, l.text])).toEqual([
    [1200, "门口的"],
    [2272, "长椅"],
    [4000, "还在原地"],
  ]);
  expect(mergeNext(exact, 0).map(l => l.text)).toEqual(lines.map(l => l.text));
  const guess = splitAt(lines, 0, 3, 1200, 7850);
  expect(guess[1].review).toBe(true);
  expect(validVerses(guess, 7850)).toBe(true);
  expect(splitAt(lines, 0, 0, 2300, 7850)).toBe(lines);
  expect(splitAt(lines, 0, 5, 2300, 7850)).toBe(lines);
  expect(splitAt([{ ...lines[0], text: "A🚌B" }], 0, 2, 2300, 7850)).toHaveLength(1);
});
test("调整时间不得越过视频、下一行或前一行，合并英文保留空格", () => {
  expect(moveVerse(lines, 0, -1, 5800)).toBe(lines);
  expect(moveVerse(lines, 0, 4000, 5800)).toBe(lines);
  expect(moveVerse(lines, 1, 1200, 5800)).toBe(lines);
  expect(moveVerse(lines, 1, 5800, 5800)).toBe(lines);
  expect(moveVerse(lines, 0, 0, 5800)[0].time).toBe(0);
  expect(
    mergeNext(
      [
        { ...lines[0], text: "Go" },
        { ...lines[1], text: "home" },
      ],
      0,
    )[0].text,
  ).toBe("Go home");
  expect(clockLabel(61003)).toBe("01:01.003");
  expect(lines[0].time).toBe(1200);
});
test("空行、注入时间戳和相邻的非递增时间不得写入缓存", () => {
  expect(validVerses([], 8000)).toBe(false);
  expect(validVerses([{ ...lines[0], text: "[01:02.12]" }], 8000)).toBe(false);
  expect(validVerses(lines.toReversed(), 8000)).toBe(false);
  expect(cleanCaption("门口\n[12:09.36]  <00:13.87> 长椅")).toBe("门口长椅");
});
test("仅使用已完成的当前视频同一分 P 的本地下载，拒绝网络路径和其他类型", () => {
  const ok: MediaDownloadTask = {
    id: "a",
    title: "test",
    outputFileType: "video",
    bvid: "BV_a",
    cid: 12,
    status: "completed",
    savePath: "C:\\Downloads\\a.mp4",
  };
  const others: MediaDownloadTask[] = [
    { ...ok, cid: 13 },
    { ...ok, bvid: "BV_b" },
    { ...ok, status: "failed" },
    { ...ok, outputFileType: "audio" },
    { ...ok, savePath: "https://example.invalid/test.mp4" },
    { ...ok, savePath: "\\\\server\\share\\test.mp4" },
    { ...ok, savePath: "C:\\a.txt" },
  ];
  expect(findVideoDownload(others, "BV_a", "12")).toBeUndefined();
  expect(findVideoDownload([...others, ok], "BV_a", "12")).toBe(ok);
  expect(findVideoDownload([ok], "BV_a", undefined)).toBeUndefined();
});
