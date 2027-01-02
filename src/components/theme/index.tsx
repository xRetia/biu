import { useEffect, useLayoutEffect, useMemo, useState } from "react";

import { readableColor } from "color2k";
import { useShallow } from "zustand/react/shallow";

import { Themes } from "@/common/constants/theme";
import { hexToHsl, resolveTheme, isHex } from "@/common/utils/color";
import { useSettings } from "@/store/settings";

import { ThemeNameContext } from "./use-theme";

interface Props {
  children: React.ReactNode;
}

const Theme = ({ children }: Props) => {
  const { themeMode, fontFamily, primaryColor, borderRadius, backgroundColor, uiCompatMode } = useSettings(
    useShallow(s => ({
      themeMode: s.themeMode,
      fontFamily: s.fontFamily,
      primaryColor: s.primaryColor,
      borderRadius: s.borderRadius,
      backgroundColor: s.backgroundColor,
      uiCompatMode: s.uiCompatMode,
    })),
  );

  const [systemTheme, setSystemTheme] = useState<"light" | "dark" | undefined>(undefined);

  // 当 themeMode 为 system 时，监听系统主题变化并更新本地 systemTheme
  useEffect(() => {
    if (themeMode !== "system") {
      return;
    }

    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      setSystemTheme(undefined);
      return;
    }

    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

    const applyTheme = (matches: boolean) => {
      setSystemTheme(matches ? "dark" : "light");
    };

    applyTheme(mediaQuery.matches);

    const mediaQueryHandler = (event: MediaQueryListEvent) => {
      applyTheme(event.matches);
    };

    mediaQuery.addEventListener("change", mediaQueryHandler);

    return () => {
      mediaQuery.removeEventListener("change", mediaQueryHandler);
    };
  }, [themeMode]);

  // 将主题相关样式应用到 :root 和 body，确保挂载在 body 上的组件可读取到；
  // 用 layout effect 在首次绘制前生效，避免先以浅色主题绘制再切换导致文字颜色过渡闪烁
  useLayoutEffect(() => {
    const root = document.documentElement;
    const themeName = resolveTheme(themeMode, systemTheme);

    root.classList.remove("light", "dark");
    root.classList.add(themeName);
    // UI 兼容模式：根节点挂类名，由 app.css 里的覆盖规则停用 Tooltip 动画
    root.classList.toggle("ui-compat-mode", Boolean(uiCompatMode));
    root.style.colorScheme = themeName;

    const rootStyle = root.style;
    const _primaryColor = isHex(primaryColor) ? primaryColor : (Themes[themeName].colors?.primary as string);
    const _backgroundColor = isHex(backgroundColor)
      ? backgroundColor
      : (Themes[themeName].colors?.background as string);

    if (_primaryColor) {
      const primaryHsl = hexToHsl(_primaryColor);
      rootStyle.setProperty("--heroui-primary", primaryHsl);
      // 强调色按钮统一白字（issue #65）：此前用 readableColor 自动取黑字，与主题配置的 primary.foreground 冲突
      rootStyle.setProperty("--heroui-primary-foreground", hexToHsl("#ffffff"));
      rootStyle.setProperty("--heroui-focus", primaryHsl);
    }
    if (_backgroundColor) {
      rootStyle.setProperty("--heroui-background", hexToHsl(_backgroundColor));
      const fgHex = readableColor(_backgroundColor);
      rootStyle.setProperty("--heroui-foreground", hexToHsl(fgHex));
    }
    rootStyle.setProperty("--heroui-radius-medium", `${borderRadius}px`);

    const validFontFamily = fontFamily === "system-default" ? "system-ui" : fontFamily;
    rootStyle.fontFamily = validFontFamily || rootStyle.fontFamily;
  }, [fontFamily, primaryColor, borderRadius, themeMode, systemTheme, backgroundColor, uiCompatMode]);

  const contextValue = useMemo(() => ({ theme: resolveTheme(themeMode, systemTheme) }), [themeMode, systemTheme]);

  return (
    <main className="h-screen w-screen overflow-hidden">
      <ThemeNameContext value={contextValue}>{children}</ThemeNameContext>
    </main>
  );
};

export default Theme;
