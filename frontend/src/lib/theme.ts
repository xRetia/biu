export function resolveTheme(mode: AppSettings["themeMode"]): "dark" | "light" {
  if (mode === "dark" || mode === "light") return mode;

  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function applyAppearance(settings: AppSettings) {
  const root = document.documentElement;

  root.dataset.theme = resolveTheme(settings.themeMode);
  root.style.setProperty("--primary", settings.primaryColor || "#5a9e7c");
  root.style.setProperty("--app-font", settings.fontFamily || "system-ui");
  root.style.setProperty("--radius", `${settings.borderRadius ?? 8}px`);

  if (settings.backgroundColor) {
    document.body.style.backgroundColor = settings.backgroundColor;
  } else {
    document.body.style.removeProperty("background-color");
  }
}

export function watchSystemTheme(callback: () => void): () => void {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  media.addEventListener("change", callback);

  return () => media.removeEventListener("change", callback);
}
