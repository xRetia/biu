import { act, type PropsWithChildren } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import DynamicItem from "@/pages/user-profile/dynamic-list/item";

vi.mock("@heroui/react", () => ({
  Button: ({ children }: PropsWithChildren) => <button type="button">{children}</button>,
  Card: ({ children }: PropsWithChildren) => <div>{children}</div>,
  CardBody: ({ children }: PropsWithChildren) => <div>{children}</div>,
  CardHeader: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Dropdown: () => null,
  DropdownItem: () => null,
  DropdownMenu: () => null,
  DropdownTrigger: () => null,
  User: ({ avatarProps }: { avatarProps?: { src?: string } }) => (
    <img data-testid="avatar" src={avatarProps?.src} alt="" />
  ),
}));
vi.mock("@/components/icon-button", () => ({ default: () => null }));
vi.mock("@/components/image", () => ({
  default: ({ src, alt }: { src?: string; alt?: string }) => <img src={src} alt={alt} />,
}));
vi.mock("@/service/web-dynamic-feed-thumb", () => ({ postDynamicFeedThumb: vi.fn() }));
vi.mock("@/store/music-fav", () => ({
  useMusicFavStore: { getState: () => ({ setIsThumb: vi.fn() }) },
}));
vi.mock("@/store/play-list", () => ({
  usePlayList: Object.assign((select: (state: { play: () => void }) => unknown) => select({ play: vi.fn() }), {
    getState: () => ({ getPlayItem: () => undefined }),
  }),
}));

test("用户动态的 UP 主头像升级为 https，避免被 CSP 拦截", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const root = createRoot(container);
  const item = {
    id_str: "1",
    modules: {
      module_author: {
        face: "http://i0.hdslb.com/bfs/face/a.jpg",
        mid: 1,
        name: "UP 主",
        pub_time: "刚刚",
        pub_ts: 1700000000,
      },
      module_dynamic: { desc: { text: "" } },
      module_stat: { like: { count: 0, status: false } },
    },
  };

  try {
    await act(async () => root.render(<DynamicItem item={item as any} />));
    expect(container.querySelector('[data-testid="avatar"]')?.getAttribute("src")).toBe(
      "https://i0.hdslb.com/bfs/face/a.jpg",
    );
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});
