import { create } from "zustand";

import { getElectron } from "@app/lib/electron";
import { defaultAppSettings } from "@shared/settings/app-settings";
import { StoreNameMap } from "@shared/store";

interface SettingsState {
  settings: AppSettings;
  loaded: boolean;
  load: () => Promise<void>;
  update: (patch: Partial<AppSettings>) => void;
  reset: () => void;
}

function mergeSettings(input?: Partial<AppSettings>): AppSettings {
  return {
    ...defaultAppSettings,
    ...input,
    proxySettings: {
      ...defaultAppSettings.proxySettings,
      ...input?.proxySettings,
    },
    sideMenuCollectionFolded: {
      ...defaultAppSettings.sideMenuCollectionFolded,
      ...input?.sideMenuCollectionFolded,
    },
  };
}

let saveTimer: number | undefined;

function persist(settings: AppSettings) {
  const electron = getElectron();
  if (!electron) return;

  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    void electron.setStore(StoreNameMap.AppSettings, { appSettings: settings });
  }, 400);
}

export const useSettings = create<SettingsState>(set => ({
  settings: defaultAppSettings,
  loaded: false,

  load: async () => {
    const electron = getElectron();
    if (!electron) {
      set({ loaded: true });
      return;
    }

    try {
      const store = await electron.getStore(StoreNameMap.AppSettings);
      const saved = store?.appSettings;

      if (saved?.fontFamily === "system-default") {
        saved.fontFamily = "system-ui";
      }

      set({ settings: mergeSettings(saved), loaded: true });
    } catch {
      set({ loaded: true });
    }
  },

  update: patch => {
    set(state => {
      const settings = { ...state.settings, ...patch };
      persist(settings);
      return { settings };
    });
  },

  reset: () => {
    set({ settings: defaultAppSettings });
    persist(defaultAppSettings);
  },
}));
