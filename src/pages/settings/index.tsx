import React, { useEffect, useMemo, useState } from "react";
import { useForm } from "react-hook-form";

import { Tab, Tabs } from "@heroui/react";
import { useShallow } from "zustand/react/shallow";
import { shallow } from "zustand/shallow";

import VideoApiSettings from "@/components/lyrics/video/api-settings";
import ScrollContainer from "@/components/scroll-container";
import { useAppUpdateStore } from "@/store/app-update";
import { useSettings } from "@/store/settings";

import { AppearanceSettingsTab } from "./appearance-settings";
import { DesktopLyricsSettingsTab } from "./desktop-lyrics-settings";
import MenuSettings from "./menu-settings";
import { PlaybackSettingsTab } from "./playback-settings";
import ShortcutSettingsPage from "./shortcut-settings";
import { SystemSettingsTab } from "./system-settings";

const useSystemSettingsForm = () => {
  const [appVersion, setAppVersion] = useState<string>("");
  const {
    fontFamily,
    primaryColor,
    backgroundColor,
    borderRadius,
    downloadPath,
    closeWindowOption,
    autoStart,
    audioQuality,
    hiddenMenuKeys,
    displayMode,
    ffmpegPath,
    themeMode,
    uiCompatMode,
    showSearchHistory,
    proxySettings,
    showLyricsTranslation,
    showLyricsFurigana,
    reportPlayHistory,
    sideMenuCollapsedCenter,
    marqueeEnabled,
    desktopLyricsEnabled,
    desktopLyricsLocked,
    desktopLyricsFontSize,
    desktopLyricsFontFamily,
    desktopLyricsColor,
    desktopLyricsActiveColor,
    desktopLyricsLineMode,
    desktopLyricsWidth,
    desktopLyricsShowTranslation,
  } = useSettings(
    useShallow(s => ({
      fontFamily: s.fontFamily,
      primaryColor: s.primaryColor,
      backgroundColor: s.backgroundColor,
      borderRadius: s.borderRadius,
      downloadPath: s.downloadPath,
      closeWindowOption: s.closeWindowOption,
      autoStart: s.autoStart,
      audioQuality: s.audioQuality,
      hiddenMenuKeys: s.hiddenMenuKeys,
      displayMode: s.displayMode,
      ffmpegPath: s.ffmpegPath,
      themeMode: s.themeMode,
      uiCompatMode: s.uiCompatMode,
      showSearchHistory: s.showSearchHistory,
      proxySettings: s.proxySettings,
      showLyricsTranslation: s.showLyricsTranslation,
      showLyricsFurigana: s.showLyricsFurigana,
      reportPlayHistory: s.reportPlayHistory,
      sideMenuCollapsedCenter: s.sideMenuCollapsedCenter,
      marqueeEnabled: s.marqueeEnabled,
      desktopLyricsEnabled: s.desktopLyricsEnabled,
      desktopLyricsLocked: s.desktopLyricsLocked,
      desktopLyricsFontSize: s.desktopLyricsFontSize,
      desktopLyricsFontFamily: s.desktopLyricsFontFamily,
      desktopLyricsColor: s.desktopLyricsColor,
      desktopLyricsActiveColor: s.desktopLyricsActiveColor,
      desktopLyricsLineMode: s.desktopLyricsLineMode,
      desktopLyricsWidth: s.desktopLyricsWidth,
      desktopLyricsShowTranslation: s.desktopLyricsShowTranslation,
    })),
  );
  const updateSettings = useSettings(s => s.update);
  const { isUpdateAvailable, latestVersion } = useAppUpdateStore(
    useShallow(s => ({
      isUpdateAvailable: s.isUpdateAvailable ?? false,
      latestVersion: s.latestVersion,
    })),
  );

  const formDefaults = useMemo(
    () => ({
      fontFamily,
      primaryColor,
      backgroundColor,
      borderRadius,
      downloadPath,
      closeWindowOption,
      autoStart,
      audioQuality,
      hiddenMenuKeys,
      displayMode,
      ffmpegPath,
      themeMode,
      uiCompatMode,
      showSearchHistory,
      proxySettings: proxySettings ?? {
        type: "none",
        host: "",
        port: undefined,
        username: "",
        password: "",
      },
      showLyricsTranslation,
      showLyricsFurigana,
      reportPlayHistory,
      sideMenuCollapsedCenter,
      marqueeEnabled,
      desktopLyricsEnabled,
      desktopLyricsLocked,
      desktopLyricsFontSize,
      desktopLyricsFontFamily,
      desktopLyricsColor,
      desktopLyricsActiveColor,
      desktopLyricsLineMode,
      desktopLyricsWidth,
      desktopLyricsShowTranslation,
    }),
    [
      fontFamily,
      primaryColor,
      backgroundColor,
      borderRadius,
      downloadPath,
      closeWindowOption,
      autoStart,
      audioQuality,
      hiddenMenuKeys,
      displayMode,
      ffmpegPath,
      themeMode,
      uiCompatMode,
      showSearchHistory,
      proxySettings,
      showLyricsTranslation,
      showLyricsFurigana,
      reportPlayHistory,
      sideMenuCollapsedCenter,
      marqueeEnabled,
      desktopLyricsEnabled,
      desktopLyricsLocked,
      desktopLyricsFontSize,
      desktopLyricsFontFamily,
      desktopLyricsColor,
      desktopLyricsActiveColor,
      desktopLyricsLineMode,
      desktopLyricsWidth,
      desktopLyricsShowTranslation,
    ],
  );

  const { control, watch, setValue, getValues } = useForm<AppSettings>({
    defaultValues: formDefaults,
  });

  // 外部改动（如桌面歌词工具条改锁定/译文开关、歌词页工具栏改翻译/注音）后把最新 store 值回填进表单；
  // 只回填与表单当前值不同的字段，不覆盖用户正在表单内操作的其他项。
  useEffect(() => {
    for (const key of Object.keys(formDefaults) as Array<keyof typeof formDefaults>) {
      if (!shallow(getValues(key), formDefaults[key])) {
        setValue(key, formDefaults[key] as any, { shouldDirty: false, shouldTouch: false });
      }
    }
  }, [formDefaults, getValues, setValue]);

  useEffect(() => {
    const subscription = watch((values, { name }) => {
      if (!name) return;
      const nextValue = (values as any)[name];
      // 上面 setValue 回填外部变更也会触发 watch：与 store 值一致时跳过，避免回写循环
      if (shallow(useSettings.getState()[name as keyof AppSettings], nextValue)) return;
      const patch = { [name]: nextValue } as Partial<AppSettings>;
      updateSettings(patch);
      if (name === "proxySettings" && values.proxySettings && window.electron?.setProxySettings) {
        window.electron.setProxySettings(values.proxySettings as ProxySettings);
      }
    });
    return () => subscription.unsubscribe();
  }, [watch, updateSettings]);

  useEffect(() => {
    window.electron.getAppVersion().then(v => setAppVersion(v));
  }, []);

  return {
    appVersion,
    audioQuality,
    control,
    isUpdateAvailable,
    latestVersion,
    setValue,
  };
};

const SettingsPage = () => {
  const system = useSystemSettingsForm();

  return (
    <ScrollContainer enableBackToTop className="h-full w-full">
      <div className="m-auto mb-6 max-w-[900px] px-8 py-4">
        <div className="space-y-6">
          <h1>设置</h1>
          <Tabs
            aria-label="设置选项"
            className="w-full"
            classNames={{
              panel: "px-1 py-0",
              cursor: "rounded-medium",
              tabList: "bg-default-200/80 dark:bg-default-100/10",
            }}
          >
            <Tab key="appearance" title="外观">
              <AppearanceSettingsTab control={system.control} />
            </Tab>
            <Tab key="playback" title="播放">
              <PlaybackSettingsTab audioQuality={system.audioQuality} control={system.control} />
            </Tab>
            <Tab key="general" title="常规">
              <SystemSettingsTab
                appVersion={system.appVersion}
                control={system.control}
                isUpdateAvailable={system.isUpdateAvailable}
                latestVersion={system.latestVersion}
                setValue={system.setValue}
              />
            </Tab>
            <Tab key="desktopLyrics" title="桌面歌词">
              <DesktopLyricsSettingsTab control={system.control} />
            </Tab>
            <Tab key="menu" title="菜单">
              <MenuSettings control={system.control} />
            </Tab>
            <Tab key="shortcut" title="快捷键">
              <ShortcutSettingsPage />
            </Tab>
            {window.electron?.videoLyrics?.api ? (
              <Tab key="videoLyrics" title="视频歌词">
                <VideoApiSettings />
              </Tab>
            ) : null}
          </Tabs>
        </div>
      </div>
    </ScrollContainer>
  );
};

export default SettingsPage;
