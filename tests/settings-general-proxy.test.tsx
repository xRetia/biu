import { act, type PropsWithChildren } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import SettingsPage from "@/pages/settings";
import { useSettings } from "@/store/settings";
import { defaultAppSettings } from "@shared/settings/app-settings";

vi.mock("@/store/app-update", () => ({
  // eslint-disable-next-line @eslint-react/hooks-extra/no-unnecessary-use-prefix
  useAppUpdateStore: (select: (s: { isUpdateAvailable: boolean; latestVersion: string }) => unknown) =>
    select({ isUpdateAvailable: false, latestVersion: "" }),
}));
vi.mock("@/components/scroll-container", () => ({
  default: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock("@/components/font-select", () => ({ default: () => null }));
vi.mock("@/components/update-check-button", () => ({ default: () => null }));
vi.mock("@/pages/settings/color-settings", () => ({ ColorItem: () => null, default: () => null }));
vi.mock("@/pages/settings/appearance-settings", () => ({ AppearanceSettingsTab: () => null }));
vi.mock("@/pages/settings/playback-settings", () => ({ PlaybackSettingsTab: () => null }));
vi.mock("@/pages/settings/desktop-lyrics-settings", () => ({ DesktopLyricsSettingsTab: () => null }));
vi.mock("@/pages/settings/menu-settings", () => ({ default: () => null }));
vi.mock("@/pages/settings/shortcut-settings", () => ({ default: () => null }));
vi.mock("@/pages/settings/storage-settings", () => ({ StorageSettings: () => null }));
vi.mock("@/pages/settings/export-import", () => ({ default: () => null }));

vi.mock("@heroui/react", () => ({
  Button: ({ children }: PropsWithChildren) => <button type="button">{children}</button>,
  Divider: () => <hr />,
  Form: ({ children }: PropsWithChildren) => <form onSubmit={e => e.preventDefault()}>{children}</form>,
  Input: ({ value, placeholder, onValueChange, type }: any) => (
    <input
      placeholder={placeholder}
      type={type ?? "text"}
      value={value ?? ""}
      readOnly={!onValueChange}
      onChange={e => onValueChange?.(e.target.value)}
    />
  ),
  Radio: ({ children }: PropsWithChildren) => <span>{children}</span>,
  RadioGroup: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Select: ({ children, selectedKeys, onSelectionChange, "aria-label": ariaLabel }: any) => (
    <select
      aria-label={ariaLabel}
      value={Array.from(selectedKeys as Set<string>)[0] ?? ""}
      onChange={e => onSelectionChange(new Set([e.target.value]))}
    >
      {(Array.isArray(children) ? children : [children]).map((child: any) => (
        <option key={child.key} value={child.key}>
          {child.props.children}
        </option>
      ))}
    </select>
  ),
  SelectItem: () => null,
  Switch: () => null,
  Tab: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Tabs: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));

const electronMock = {
  getStore: vi.fn(async () => ({})),
  setStore: vi.fn(async () => {}),
  clearStore: vi.fn(async () => {}),
  getAppVersion: vi.fn(async () => "v4.0.0"),
  setProxySettings: vi.fn(async () => {}),
};

let container: HTMLDivElement;
let root: Root | null = null;

const setFormValue = (element: HTMLInputElement | HTMLSelectElement, value: string) => {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  for (const fn of Object.values(electronMock)) fn.mockClear();
  (globalThis as any).window.electron = electronMock;
  act(() => {
    useSettings.setState({ ...defaultAppSettings });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
  vi.unstubAllGlobals();
});

test("常规设置页的网络分区可修改代理并同步到设置与后端", async () => {
  root = createRoot(container);
  await act(async () => {
    root!.render(<SettingsPage />);
  });

  expect(container.textContent).toContain("网络");
  const typeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="代理类型"]')!;
  expect(typeSelect).not.toBeNull();
  expect(typeSelect.value).toBe("none");

  await act(async () => {
    setFormValue(typeSelect, "http");
  });

  const hostInput = container.querySelector<HTMLInputElement>('input[placeholder="主机"]')!;
  expect(hostInput).not.toBeNull();
  await act(async () => {
    setFormValue(hostInput, "127.0.0.1");
  });

  expect(useSettings.getState().proxySettings).toEqual(expect.objectContaining({ type: "http", host: "127.0.0.1" }));
  expect(electronMock.setProxySettings).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: "http", host: "127.0.0.1" }),
  );
});

test("已保存的代理类型会回填到网络分区的控件", async () => {
  act(() => {
    useSettings.setState({
      ...defaultAppSettings,
      proxySettings: { type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "p" },
    });
  });
  root = createRoot(container);
  await act(async () => {
    root!.render(<SettingsPage />);
  });

  const typeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="代理类型"]')!;
  expect(typeSelect.value).toBe("socks5");
  expect(container.querySelector<HTMLInputElement>('input[placeholder="主机"]')!.value).toBe("127.0.0.1");
  expect(container.querySelector<HTMLInputElement>('input[placeholder="端口"]')!.value).toBe("1080");
});
