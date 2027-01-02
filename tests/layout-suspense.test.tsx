import { act } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import Layout from "@/layout";

const modalState = {
  imagePreviewData: undefined,
  isFavSelectModalOpen: true,
  isFullScreenPlayerOpen: false,
  isPlayListDrawerOpen: false,
  isReleaseNoteModalOpen: false,
  isSyncplayModalOpen: false,
  isVideoPageDownloadModalOpen: false,
  setSyncplayModalOpen: vi.fn(),
};

vi.mock("react-router", () => ({
  Outlet: () => null,
  useLocation: vi.fn(() => ({ pathname: "/" })),
}));
vi.mock("@/store/modal", () => ({
  useModalStore: vi.fn((select: (state: typeof modalState) => unknown) => select(modalState)),
}));
vi.mock("@/store/play-list", () => ({
  usePlayList: vi.fn((select: (state: { init: () => void }) => unknown) => select({ init: vi.fn() })),
}));
vi.mock("@/store/settings", () => ({
  useSettings: vi.fn((select: (state: { playbarCollapsed: boolean }) => unknown) =>
    select({ playbarCollapsed: false }),
  ),
}));
vi.mock("@/store/user", () => ({
  useUser: vi.fn((select: (state: { updateUser: () => void }) => unknown) => select({ updateUser: vi.fn() })),
}));
vi.mock("@/common/hooks/use-full-screen-covered", () => ({ useFullScreenCovered: vi.fn(() => false) }));
vi.mock("@/layout/navbar", () => ({ default: () => null }));
vi.mock("@/layout/side", () => ({ default: () => null }));
vi.mock("@/layout/playbar", () => ({ default: () => null }));
vi.mock("@/components/marquee-lights", () => ({ default: () => null }));
vi.mock("@/components/confirm-modal", () => ({ default: () => <div data-testid="confirm-modal">confirm</div> }));
vi.mock("@/components/lyrics/video/from-list", () => ({
  useListLyrics: vi.fn((select: (state: { request: undefined }) => unknown) => select({ request: undefined })),
}));
vi.mock("@/components/favorites-select-modal", () => ({
  default: () => {
    throw new Promise(() => {});
  },
}));

test("一个懒加载弹窗挂起加载时不会把其它弹窗一起隐藏", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);

  try {
    await act(async () => root.render(<Layout />));
    expect(container.querySelector('[data-testid="confirm-modal"]')?.textContent).toBe("confirm");
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
