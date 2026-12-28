import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import VirtualList from "@/components/virtual-page-list";

vi.mock("@heroui/react", () => ({ Spinner: () => null }));
vi.mock("@/components/empty", () => ({ default: () => null }));

const ROW_HEIGHT = 40;
const VIEWPORT_HEIGHT = 400;
const items = Array.from({ length: 50 }, (_, index) => `row-${index}`);

const flushFrames = async () => {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 50));
  });
};

let root: Root | null = null;
let container: HTMLDivElement;

const makeScrollElement = () => {
  const el = document.createElement("div");
  Object.defineProperty(el, "offsetHeight", { configurable: true, value: VIEWPORT_HEIGHT });
  Object.defineProperty(el, "offsetWidth", { configurable: true, value: 300 });
  return el;
};

const renderList = async (getScrollElement: () => HTMLElement | null) => {
  await act(async () => {
    root?.render(
      <VirtualList
        items={items}
        renderItem={item => <div key={item}>{item}</div>}
        getScrollElement={getScrollElement}
        rowHeight={ROW_HEIGHT}
        loading={false}
      />,
    );
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container.remove();
  vi.unstubAllGlobals();
});

test("getScrollElement 首帧返回 null，就绪后虚拟行正常渲染", async () => {
  const scrollElement = makeScrollElement();
  let ready = false;
  const getScrollElement = vi.fn(() => (ready ? scrollElement : null));

  await renderList(getScrollElement);

  // 首帧 scroll element 未就绪：容器按总高度撑开，但虚拟行为空（复现根因）
  expect(getScrollElement).toHaveBeenCalled();
  expect(container.textContent).not.toContain("row-0");

  ready = true;
  await flushFrames();

  expect(container.textContent).toContain("row-0");
  expect(container.textContent).not.toContain(`row-${items.length - 1}`);
  const listEl = container.firstElementChild as HTMLElement;
  expect(listEl.style.height).toBe(`${items.length * ROW_HEIGHT}px`);
});

test("scroll element 始终未就绪时卸载，不再持续轮询", async () => {
  const getScrollElement = vi.fn(() => null);

  await renderList(getScrollElement);
  await flushFrames();

  act(() => root?.unmount());
  root = null;
  const callsAfterUnmount = getScrollElement.mock.calls.length;
  await flushFrames();
  expect(getScrollElement.mock.calls.length).toBe(callsAfterUnmount);
});
