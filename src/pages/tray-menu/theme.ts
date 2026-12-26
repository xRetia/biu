export type TrayThemeMode = "system" | "light" | "dark";
export type TrayResolvedTheme = "light" | "dark";

export function normalizeTrayThemeMode(value: unknown): TrayThemeMode {
  return value === "light" || value === "dark" ? value : "system";
}

export function parseTrayThemeMode(store: unknown): TrayThemeMode {
  const value = (store as { appSettings?: { themeMode?: unknown } } | null | undefined)?.appSettings?.themeMode;
  return normalizeTrayThemeMode(value);
}

export function resolveTrayTheme(mode: TrayThemeMode, systemDark: boolean): TrayResolvedTheme {
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  return systemDark ? "dark" : "light";
}
