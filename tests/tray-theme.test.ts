import { describe, expect, it } from "vitest";

import { parseTrayThemeMode, resolveTrayTheme } from "@/pages/tray-menu/theme";

describe("托盘菜单主题", () => {
  it("读取设置里的 themeMode，缺省或非法值跟随系统", () => {
    expect(parseTrayThemeMode({ appSettings: { themeMode: "light" } })).toBe("light");
    expect(parseTrayThemeMode({ appSettings: { themeMode: "dark" } })).toBe("dark");
    expect(parseTrayThemeMode({ appSettings: { themeMode: "system" } })).toBe("system");
    expect(parseTrayThemeMode({ appSettings: { themeMode: "blue" } })).toBe("system");
    expect(parseTrayThemeMode(null)).toBe("system");
  });

  it("system 模式按系统深浅解析，light/dark 模式始终跟随设置", () => {
    expect(resolveTrayTheme("light", true)).toBe("light");
    expect(resolveTrayTheme("dark", false)).toBe("dark");
    expect(resolveTrayTheme("system", true)).toBe("dark");
    expect(resolveTrayTheme("system", false)).toBe("light");
  });
});
