import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface FullScreenPlayerSettingsState {
  showLyrics: boolean;
  showSpectrum: boolean;
  showCover: boolean;
  showBlurredBackground: boolean;
  /** 背景压暗 0~100，未设置表示按封面亮度自动决定 */
  backgroundDim?: number;
  backgroundColor?: string;
  spectrumColor?: string;
  lyricsColor?: string;
}

interface Actions {
  update: (patch: Partial<FullScreenPlayerSettingsState>) => void;
  reset: () => void;
}

const defaultSettings: FullScreenPlayerSettingsState = {
  showLyrics: true,
  showSpectrum: false,
  showCover: true,
  showBlurredBackground: true,
  backgroundColor: undefined,
  // "currentColor" 是频谱内置火焰渐变的哨兵值，不是 CSS 关键字
  spectrumColor: "currentColor",
  lyricsColor: "#ffffff",
};

export const useFullScreenPlayerSettings = create<FullScreenPlayerSettingsState & Actions>()(
  persist(
    set => ({
      ...defaultSettings,
      update: patch => set(patch),
      reset: () => set(defaultSettings),
    }),
    {
      name: "full-screen-player-settings",
      partialize: state => ({
        showLyrics: state.showLyrics,
        showSpectrum: state.showSpectrum,
        showCover: state.showCover,
        showBlurredBackground: state.showBlurredBackground,
        backgroundDim: state.backgroundDim,
        backgroundColor: state.backgroundColor,
        spectrumColor: state.spectrumColor,
        lyricsColor: state.lyricsColor,
      }),
    },
  ),
);
