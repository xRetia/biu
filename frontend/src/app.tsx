import { useEffect } from "react";
import { Route, Routes, useNavigate } from "react-router";

import { Toaster } from "@app/components/toaster";
import { AppShell } from "@app/layout/app-shell";
import { getElectron } from "@app/lib/electron";
import { applyAppearance, watchSystemTheme } from "@app/lib/theme";
import { DiscoverPage } from "@app/pages/discover";
import { DesktopLyricsPage, NotFoundPage, StandalonePage } from "@app/pages/not-found";
import { SearchPage } from "@app/pages/search";
import { SettingsPage } from "@app/pages/settings";
import { usePlayer } from "@app/store/player";
import { useSettings } from "@app/store/settings";

export function App() {
  const settings = useSettings(state => state.settings);
  const navigate = useNavigate();

  useEffect(() => {
    applyAppearance(settings);
  }, [settings]);

  useEffect(() => {
    if (settings.themeMode !== "system") return;

    return watchSystemTheme(() => {
      applyAppearance(useSettings.getState().settings);
    });
  }, [settings.themeMode]);

  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    return electron.navigate(path => navigate(path));
  }, [navigate]);

  useEffect(() => {
    const electron = getElectron();
    if (!electron) return;

    const offPlayer = electron.onPlayerCommand(cmd => {
      const player = usePlayer.getState();

      if (cmd === "toggle") void player.toggle();
      else if (cmd === "next") player.next();
      else player.prev();
    });

    const offShortcut = electron.onShortcutCommand(cmd => {
      const player = usePlayer.getState();

      switch (cmd) {
        case "togglePlay":
          void player.toggle();
          break;
        case "next":
          player.next();
          break;
        case "prev":
          player.prev();
          break;
        case "volumeUp":
          player.setVolume(Math.min(1, player.volume + 0.05));
          break;
        case "volumeDown":
          player.setVolume(Math.max(0, player.volume - 0.05));
          break;
        default:
          break;
      }
    });

    return () => {
      offPlayer?.();
      offShortcut?.();
    };
  }, []);

  return (
    <>
      <Routes>
        <Route element={<AppShell />}>
          <Route index element={<DiscoverPage />} />
          <Route path="search" element={<SearchPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
        <Route
          path="mini-player"
          element={<StandalonePage title="迷你播放器" description="迷你播放器将在后续重构阶段实现" />}
        />
        <Route path="desktop-lyrics" element={<DesktopLyricsPage />} />
      </Routes>
      <Toaster />
    </>
  );
}
