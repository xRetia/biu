import { act, type PropsWithChildren, useState } from "react";
import { createRoot } from "react-dom/client";

import { afterEach, expect, test, vi } from "vitest";

import { CollectionType } from "@/common/constants/collection";
import Operations from "@/pages/video-collection/operation";

vi.mock("@/pages/video-collection/operation/menu", () => ({ default: () => null }));
vi.mock("@/components/icon-button", () => ({
  default: ({ onPress, tooltip }: { onPress: () => void; tooltip: string }) => (
    <button type="button" onClick={onPress}>
      {tooltip}
    </button>
  ),
}));
vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: PropsWithChildren) => children,
  motion: { div: ({ children }: PropsWithChildren) => <div>{children}</div> },
}));
vi.mock("@heroui/react", () => ({
  Button: ({ children, onPress, "aria-label": label }) => (
    <button type="button" onClick={onPress}>
      {label || children}
    </button>
  ),
  Input: ({ onValueChange, onClear, onKeyDown, value }) => (
    <>
      <input value={value} onInput={event => onValueChange(event.currentTarget.value)} onKeyDown={onKeyDown} />
      <button
        type="button"
        onClick={() => {
          onValueChange("");
          onClear?.();
        }}
      >
        清除
      </button>
    </>
  ),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function renderSearch(type: CollectionType) {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const search = vi.fn();
  const play = vi.fn();
  const append = vi.fn();
  function Page() {
    const [keyword, setKeyword] = useState("");
    return (
      <Operations
        type={type}
        isCreatedBySelf
        onKeywordSearch={value => {
          search(value);
          setKeyword(value);
        }}
        onPlayAll={() => play(keyword)}
        onAddToPlayList={() => append(keyword)}
      />
    );
  }
  act(() => root.render(<Page />));
  const click = (label: string) =>
    act(() =>
      Array.from(container.querySelectorAll("button"))
        .find(button => button.textContent === label)!
        .click(),
    );
  click("搜索");
  const input = container.querySelector("input")!;
  const typeText = (value: string) => {
    input.value = value;
    act(() => {
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  return { click, input, typeText, search, play, append, unmount: () => act(() => root.unmount()) };
}

test("系列输入和清除后可立即按当前条件播放或追加，回车不会重复发出搜索", () => {
  const page = renderSearch(CollectionType.VideoSeries);
  try {
    page.typeText("live");
    act(() => {
      page.input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    page.click("播放全部");
    expect(page.play).toHaveBeenCalledWith("live");
    page.click("添加到播放列表");
    expect(page.append).toHaveBeenCalledWith("live");
    page.click("清除");
    page.click("播放全部");
    expect(page.play).toHaveBeenLastCalledWith("");
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(page.search.mock.calls).toEqual([["live"], [""]]);
  } finally {
    page.unmount();
  }
});

test("普通合集继续合并 500 毫秒内的搜索输入", () => {
  const page = renderSearch(CollectionType.VideoCollections);
  try {
    page.typeText("li");
    page.typeText("live");
    act(() => {
      vi.advanceTimersByTime(499);
    });
    expect(page.search).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(page.search.mock.calls).toEqual([["live"]]);
  } finally {
    page.unmount();
  }
});
