import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import EditTab from "@/components/lyrics-search-modal/edit-tab";
import { applyEdits, editableRows } from "@/components/lyrics/edit-lyrics";
import { parseLrcToLines } from "@/components/lyrics/get-lyrics";
import { useVideoTask } from "@/components/lyrics/video/one-click";
import { usePlayProgress } from "@/store/play-progress";

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
  seek: vi.fn(),
  listeners: new Set<() => void>(),
  song: { id: "a", type: "mv", title: "第一首", bvid: "BVone", cid: "1" } as Record<string, string>,
}));
vi.mock("@/store/play-list", async () => {
  const { useSyncExternalStore } = await import("react");
  const state = { getPlayItem: () => mocks.song, seek: mocks.seek };
  const subscribe = (run: () => void) => {
    mocks.listeners.add(run);
    return () => mocks.listeners.delete(run);
  };
  return {
    usePlayList: Object.assign(
      (read: (s: typeof state) => unknown) => useSyncExternalStore(subscribe, () => read(state)),
      { getState: () => state },
    ),
  };
});
vi.mock("@heroui/react", () => ({
  addToast: mocks.toast,
  Button: ({ children, isDisabled, onPress }: PropsWithChildren<{ isDisabled?: boolean; onPress: () => void }>) => (
    <button type="button" disabled={isDisabled} onClick={onPress}>
      {children}
    </button>
  ),
}));

const first = { id: "a", type: "mv", title: "第一首", bvid: "BVone", cid: "1" };
const second = { id: "b", type: "mv", title: "第二首", bvid: "BVtwo", cid: "2" };
const entry: MusicLyrics = {
  lyrics: "[00:01.000]<00:01.000>鸣<00:01.400><00:01.400>鸣<00:02.000>\n[00:03.500]雨停了再走\n[00:06.000]多出来的字",
  tLyrics: "[00:01.000]woo\n[00:03.500]Wait for the rain",
  externalSource: "user",
  offset: 200,
  fontSize: 22,
};
let saved: Record<string, MusicLyrics>;
let host: HTMLDivElement;
let root: Root;
const onSaved = vi.fn();
const mount = () => act(async () => root.render(<EditTab onSaved={onSaved} />));
const input = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
const button = (name: string) => Array.from(host.querySelectorAll("button")).find(b => b.textContent === name)!;
const press = (name: string) => act(async () => button(name).click());
function type(label: string, value: string) {
  const el = input(label);
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  return act(async () => {
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const play = (song: Record<string, string>) =>
  act(async () => {
    mocks.song = song;
    mocks.listeners.forEach(run => run());
  });

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  saved = { "BVone-1": { ...entry }, "BVtwo-2": { lyrics: "[00:02.000]另一首", externalSource: "qqmusic" } };
  vi.stubGlobal("electron", {
    getLyricsCacheEntry: async (key: string) => structuredClone(saved[key]),
    setLyricsCacheEntry: async (key: string, value: MusicLyrics) => {
      saved[key] = value;
    },
  });
  mocks.song = first;
  useVideoTask.setState({}, true);
  usePlayProgress.setState({ currentTime: 0 });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  // 没保存的修改会跨窗口保留，逐个用例清掉。
  const discard = button("放弃修改");
  if (discard && !discard.disabled) await press("放弃修改");
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

test("只替换改过的字：字数不变时保留逐字时间，其余行、译文和时间原样不动", () => {
  const rows = editableRows(entry);
  expect(rows[0]).toEqual({ time: 1000, text: "鸣鸣", secondary: "woo" });
  expect(rows[1].secondary).toBe("Wait for the rain");
  expect(rows[2].secondary).toBeUndefined();

  const same = applyEdits(entry, rows.with(0, { ...rows[0], text: "呜呜" }))!;
  expect(parseLrcToLines(same.lyrics)[0].words).toEqual([
    { start: 1000, end: 1400, text: "呜" },
    { start: 1400, end: 2000, text: "呜" },
  ]);
  expect(same.tLyrics).toBe(entry.tLyrics);

  const longer = applyEdits(entry, rows.with(0, { ...rows[0], text: "呜呜呜" }))!;
  expect(parseLrcToLines(longer.lyrics)[0]).toEqual({ time: 1000, text: "呜呜呜" });
  expect(parseLrcToLines(longer.lyrics).map(line => line.time)).toEqual([1000, 3500, 6000]);

  const second = applyEdits(entry, rows.with(1, { ...rows[1], secondary: "Wait till it stops" }))!;
  expect(second.lyrics.split("\n")[1]).toBe("[00:03.500]雨停了再走");
  expect(second.tLyrics).toBe("[00:01.000]woo\n[00:03.500]Wait till it stops");
});

test("英文逐字歌词词尾带空格时，字数不变仍保留逐字时间", () => {
  const spaced = { lyrics: "[00:01.000]<00:01.000>Hello <00:01.400><00:01.400>world <00:02.000>" };
  const [row] = editableRows(spaced);
  expect(row.text).toBe("Hello world");
  const [line] = parseLrcToLines(applyEdits(spaced, [{ ...row, text: "Hallo  world".replace("  ", " ") }])!.lyrics);
  expect(line.words?.map(word => [word.start, word.end, word.text])).toEqual([
    [1000, 1400, "Hallo "],
    [1400, 2000, "world "],
  ]);
});

test("键入像时间戳的内容不会多出一句，也不会改变时间", () => {
  const rows = editableRows(entry);
  const text = "先停[1:00]再[0[1:00]:30]走 <00:09>";
  const result = applyEdits(entry, rows.with(1, { ...rows[1], text, secondary: "[00:08.00]stop" }))!;
  expect(parseLrcToLines(result.lyrics).map(line => [line.time, line.text])).toEqual([
    [1000, "鸣鸣"],
    [3500, "先停再走 <00:09>"],
    [6000, "多出来的字"],
  ]);
  expect(parseLrcToLines(result.tLyrics)[1]).toEqual({ time: 3500, text: "stop" });
});

test("修改期间歌词整体平移或补上逐字时间后，改过的字仍落在原来那一句", () => {
  const base = { lyrics: "[00:01.000]再来一遍\n[00:02.000]中间\n[00:03.000]再来一遍" };
  const rows = editableRows(base).map((row, i) => (i === 2 ? { ...row, text: "再来两遍" } : row));
  const moved = {
    lyrics: "[00:01.500]再来一遍\n[00:02.500]中间\n[00:03.500]<00:03.500>再来<00:03.800><00:03.800>一遍<00:04.200>",
    tLyrics: "[00:03.500]again",
  };
  const result = applyEdits(base, rows, moved)!;
  expect(parseLrcToLines(result.lyrics).map(line => [line.time, line.text])).toEqual([
    [1500, "再来一遍"],
    [2500, "中间"],
    [3500, "再来两遍"],
  ]);
  expect(parseLrcToLines(result.lyrics)[2].words).toHaveLength(2);
  expect(result.tLyrics).toBe("[00:03.500]again");
  // 少了一处重复的句子，就无法确定改的是哪一句。
  expect(applyEdits(base, rows, { lyrics: "[00:01.000]再来一遍\n[00:02.000]中间" })).toBeUndefined();
});

test("清空一句会连同译文删除，但不能全部清空", () => {
  const rows = editableRows(entry);
  const result = applyEdits(entry, rows.with(1, { ...rows[1], text: "  " }))!;
  expect(parseLrcToLines(result.lyrics).map(line => line.time)).toEqual([1000, 6000]);
  expect(result.tLyrics).toBe("[00:01.000]woo");
  const silent = rows.map(row => ({ ...row, text: "" }));
  expect(applyEdits(entry, silent)).toBeUndefined();
});

test("改错字后写进缓存并标记改过，偏移和字号不变，立即交给播放页显示", async () => {
  await mount();
  expect(button("保存").disabled).toBe(true);
  await type("第 1 句歌词", "呜呜");
  expect(host.textContent).toContain("1 句还没保存");
  await press("保存");
  expect(saved["BVone-1"]).toMatchObject({ edited: true, externalSource: "user", offset: 200, fontSize: 22 });
  expect(parseLrcToLines(saved["BVone-1"].lyrics).map(l => [l.time, l.text])).toEqual([
    [1000, "呜呜"],
    [3500, "雨停了再走"],
    [6000, "多出来的字"],
  ]);
  expect(onSaved).toHaveBeenCalledWith(saved["BVone-1"].lyrics, entry.tLyrics);
  expect(saved["BVtwo-2"].edited).toBeUndefined();
  // 保存后可以接着改下一处。
  expect(button("保存").disabled).toBe(true);
  await type("第 3 句歌词", "");
  await press("保存");
  expect(parseLrcToLines(saved["BVone-1"].lyrics)).toHaveLength(2);
});

test("高亮正在播放的一句，点时间跳过去听，两者都计入歌词偏移", async () => {
  usePlayProgress.setState({ currentTime: 3.4 });
  await mount();
  const highlighted = () => host.querySelector(".font-bold")?.getAttribute("aria-label");
  expect(highlighted()).toBe("播放第 2 句");
  await act(async () => usePlayProgress.setState({ currentTime: 5.9 }));
  expect(highlighted()).toBe("播放第 3 句");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放第 2 句"]')!.click());
  expect(mocks.seek).toHaveBeenLastCalledWith(3.3);
});

test("修改期间切歌或误关窗口都不丢修改，保存时只写回原来那首", async () => {
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  await play(second);
  expect(input("第 2 句歌词").value).toBe("雨停了就走");
  expect(host.textContent).toContain("正在改的仍是「第一首」");
  act(() => root.unmount());
  root = createRoot(host);
  await mount();
  expect(input("第 2 句歌词").value).toBe("雨停了就走");
  await press("保存");
  expect(parseLrcToLines(saved["BVone-1"].lyrics)[1].text).toBe("雨停了就走");
  expect(saved["BVtwo-2"]).toEqual({ lyrics: "[00:02.000]另一首", externalSource: "qqmusic" });
  expect(onSaved).not.toHaveBeenCalled();
  // 存好以后回到正在播放的歌。
  expect(input("第 1 句歌词").value).toBe("另一首");
});

test("把改动又改回原样后，不再停在上一首", async () => {
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  expect(useVideoTask.getState().editing).toBe("BVone-1");
  await play(second);
  await type("第 2 句歌词", "雨停了再走");
  expect(useVideoTask.getState().editing).toBeUndefined();
  expect(input("第 1 句歌词").value).toBe("另一首");
});

test("没有修改时跟随切歌；没有歌词的歌给出提示", async () => {
  await mount();
  await play(second);
  expect(input("第 1 句歌词").value).toBe("另一首");
  await play({ ...second, cid: "3" });
  expect(host.textContent).toContain("这首歌还没有歌词");
});

test("修改期间歌词被换掉时不保存旧版本，刚补上的译文则保留", async () => {
  saved["BVone-1"] = { ...entry, tLyrics: undefined };
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  saved["BVone-1"].tLyrics = "[00:03.500]translated";
  await press("保存");
  expect(saved["BVone-1"].tLyrics).toBe("[00:03.500]translated");

  await type("第 2 句歌词", "雨停了别走");
  saved["BVone-1"] = { lyrics: "[00:09.000]新选的版本", externalSource: "user" };
  await press("保存");
  expect(saved["BVone-1"].lyrics).toBe("[00:09.000]新选的版本");
  expect(mocks.toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "歌词已经换成另一份，没有保存" }));
  await press("放弃修改");
  expect(input("第 1 句歌词").value).toBe("新选的版本");
});

test("播放页显示的 B 站字幕没有缓存，也能直接改并存下来", async () => {
  delete saved["BVone-1"];
  let shown = { key: "", lyrics: "", tLyrics: undefined as string | undefined };
  const show = () => act(async () => root.render(<EditTab shown={() => shown} offset={200} onSaved={onSaved} />));
  await show();
  expect(host.textContent).toContain("这首歌还没有歌词");
  // 切歌后上一首的歌词还没撤下时，不能拿来当这一首的。
  shown = { key: "BVtwo-2", lyrics: "[00:02.000]另一首", tLyrics: undefined };
  await show();
  expect(host.textContent).toContain("这首歌还没有歌词");
  shown = { key: "BVone-1", lyrics: "[00:01.000]出门带散\n[00:03.000]记得关灯", tLyrics: "[00:01.000]umbrella" };
  await show();
  await type("第 1 句歌词", "出门带伞");
  await press("保存");
  expect(saved["BVone-1"]).toMatchObject({
    lyrics: "[00:01.000]出门带伞\n[00:03.000]记得关灯",
    tLyrics: "[00:01.000]umbrella",
    externalSource: "user",
    edited: true,
  });
});

test("改到一半时歌词被整体平移，时间跟着变，改的字还在", async () => {
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  saved["BVone-1"] = {
    ...entry,
    lyrics: "[00:02.000]鸣鸣\n[00:04.500]雨停了再走\n[00:07.000]多出来的字",
    offset: 0,
  };
  await act(async () => useVideoTask.setState({ change: { key: "BVone-1" } }));
  expect(input("第 2 句歌词").value).toBe("雨停了就走");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放第 2 句"]')!.click());
  expect(mocks.seek).toHaveBeenLastCalledWith(4.5);
  await press("保存");
  expect(parseLrcToLines(saved["BVone-1"].lyrics)[1]).toMatchObject({ time: 4500, text: "雨停了就走" });
});

test("正在保存时不能继续输入", async () => {
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  let finish = () => {};
  const save = window.electron.setLyricsCacheEntry;
  vi.stubGlobal("electron", {
    ...window.electron,
    setLyricsCacheEntry: async (...args: Parameters<typeof save>) => {
      await new Promise<void>(done => (finish = done));
      return save(...args);
    },
  });
  await press("保存");
  expect(input("第 1 句歌词").readOnly).toBe(true);
  await act(async () => finish());
  expect(input("第 1 句歌词").readOnly).toBe(false);
  expect(saved["BVone-1"].edited).toBe(true);
});

test("正在提取这首歌时不能保存，以免两边互相覆盖", async () => {
  await mount();
  await type("第 2 句歌词", "雨停了就走");
  const pending = { key: "BVone-1", name: "第一首", abort: new AbortController(), label: "识别", fraction: 0.5 };
  await act(async () => useVideoTask.setState({ pending }));
  expect(button("保存").disabled).toBe(true);
  expect(host.textContent).toContain("完成后再保存");
});
