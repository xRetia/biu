import { act, type CSSProperties, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import SideNav from "@/layout/side";

const settingsState = vi.hoisted(() => ({
  sideMenuCollapsed: false,
  sideMenuWidth: 200,
  sideMenuCollapsedCenter: false,
  update: vi.fn(),
}));

vi.mock("@/store/settings", () => ({
  useSettings: (selector: (state: typeof settingsState) => unknown) => selector(settingsState),
}));
vi.mock("@heroui/react", () => ({
  Button: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) => (
    <button type="button" onClick={onPress}>
      {children}
    </button>
  ),
  useDisclosure: () => ({ isOpen: false, onOpen: vi.fn(), onOpenChange: vi.fn() }),
}));
vi.mock("@/components/scroll-container", () => ({
  default: ({ className, style, children }: { className?: string; style?: CSSProperties; children?: ReactNode }) => (
    <div data-testid="scroll-container" className={className} style={style}>
      {children}
    </div>
  ),
}));
vi.mock("@/components/external-import-status-modal", () => ({ default: () => null }));
vi.mock("@/components/favorites-edit-modal", () => ({ default: () => null }));
vi.mock("@/layout/side/logo", () => ({ default: () => null }));
vi.mock("@/layout/side/default-menu", () => ({ default: () => null }));
vi.mock("@/layout/side/collection", () => ({ default: () => null }));

let root: Root | null = null;
let container: HTMLDivElement;

const renderSideNav = () => {
  act(() => root?.render(<SideNav />));
  const scroll = container.querySelector('[data-testid="scroll-container"]') as HTMLElement;
  const resizer = container.querySelector(".cursor-col-resize") as HTMLElement;
  return { scroll, resizer };
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  settingsState.sideMenuCollapsed = false;
  settingsState.sideMenuWidth = 200;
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

test("展开态滚动容器右边距与拖拽热区同宽，滚动条不再落入热区", () => {
  const { scroll, resizer } = renderSideNav();

  expect(scroll).not.toBeNull();
  expect(resizer).not.toBeNull();

  const marginRight = Number.parseFloat(scroll.style.marginRight);
  const resizerWidth = Number.parseFloat(resizer.style.width);

  expect(marginRight).toBeGreaterThan(0);
  expect(marginRight).toBe(resizerWidth);

  // 内容总宽度不变：原 px-4（左右各 16px）拆为 pl-4 + pr-2（8px）+ 容器右边距（8px）
  expect(scroll.className).toContain("pl-4");
  expect(scroll.className).toContain("pr-2");
  expect(scroll.className).not.toContain("px-4");
});

test("折叠态滚动容器右边距仍与拖拽热区同宽", () => {
  settingsState.sideMenuCollapsed = true;
  const { scroll, resizer } = renderSideNav();

  expect(scroll).not.toBeNull();
  expect(resizer).not.toBeNull();

  const marginRight = Number.parseFloat(scroll.style.marginRight);
  const resizerWidth = Number.parseFloat(resizer.style.width);

  expect(marginRight).toBe(resizerWidth);
  expect(marginRight).toBeGreaterThan(0);

  // 原 px-2（左右各 8px）拆为 pl-2 + pr-0 + 容器右边距（8px）
  expect(scroll.className).toContain("pl-2");
  expect(scroll.className).toContain("pr-0");
  expect(scroll.className).not.toContain("px-2");
});
