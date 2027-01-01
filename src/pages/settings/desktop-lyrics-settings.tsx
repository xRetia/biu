import { Controller } from "react-hook-form";
import type { Control } from "react-hook-form";

import { Form, Slider, Switch, Tab, Tabs } from "@heroui/react";

import {
  DESKTOP_LYRICS_FONT_SIZE_MAX,
  DESKTOP_LYRICS_FONT_SIZE_MIN,
  DESKTOP_LYRICS_FONT_SIZE_STEP,
  DESKTOP_LYRICS_WIDTH_MAX,
  DESKTOP_LYRICS_WIDTH_MIN,
  DESKTOP_LYRICS_WIDTH_STEP,
} from "@/common/utils/desktop-lyrics";
import FontSelect from "@/components/font-select";
import { defaultAppSettings } from "@shared/settings/app-settings";

import { ColorItem } from "./color-settings";
import { SectionTitle, SettingRow } from "./setting-row";

type DesktopLyricsSettingsTabProps = {
  control: Control<AppSettings>;
};

export const DesktopLyricsSettingsTab = ({ control }: DesktopLyricsSettingsTabProps) => {
  return (
    <Form className="space-y-6">
      <section className="w-full space-y-4">
        <SectionTitle>显示</SectionTitle>
        {/* 桌面歌词开关 */}
        <SettingRow title="显示桌面歌词" description="在桌面顶层显示当前歌词，鼠标移到歌词上可拖动">
          <Controller
            control={control}
            name="desktopLyricsEnabled"
            render={({ field }) => (
              <Switch
                aria-label="显示桌面歌词"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
        {/* 桌面歌词锁定 */}
        <SettingRow title="锁定桌面歌词" description="锁定后完全鼠标穿透，歌词位置保持不变">
          <Controller
            control={control}
            name="desktopLyricsLocked"
            render={({ field }) => (
              <Switch
                aria-label="锁定桌面歌词"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
        {/* 桌面歌词译文开关：与歌词条工具栏「译」按钮共用同一设置 */}
        <SettingRow
          title="桌面歌词显示译文"
          description="开启后在歌词条每句原文下方加一行译文（保留原文），与歌词条工具栏「译」按钮同步"
        >
          <Controller
            control={control}
            name="desktopLyricsShowTranslation"
            render={({ field }) => (
              <Switch
                aria-label="桌面歌词显示译文"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
        {/* 桌面歌词显示模式 */}
        <SettingRow title="显示行数" description="单行只显示当前句，双行同时显示当前句与下一句并上下轮换">
          <Controller
            control={control}
            name="desktopLyricsLineMode"
            render={({ field }) => (
              <Tabs
                aria-label="桌面歌词行数"
                classNames={{
                  cursor: "rounded-medium",
                  tabList: "bg-default-200/80 dark:bg-default-100/10",
                }}
                selectedKey={field.value}
                onSelectionChange={key => field.onChange(key)}
              >
                <Tab key="single" title="单行" />
                <Tab key="double" title="双行" />
              </Tabs>
            )}
          />
        </SettingRow>
        {/* 桌面歌词一行最大宽度 */}
        <SettingRow title="最大宽度" description="一行歌词最多占多少屏幕宽度，装不下的长歌词改为自动滚动">
          <div className="w-[180px]">
            <Controller
              control={control}
              name="desktopLyricsWidth"
              render={({ field }) => (
                <Slider
                  showTooltip={false}
                  size="sm"
                  endContent={<span className="tabular-nums">{field.value}%</span>}
                  aria-label="桌面歌词最大宽度"
                  value={field.value}
                  onChange={v => field.onChange(Number(v))}
                  minValue={DESKTOP_LYRICS_WIDTH_MIN}
                  maxValue={DESKTOP_LYRICS_WIDTH_MAX}
                  step={DESKTOP_LYRICS_WIDTH_STEP}
                  classNames={{
                    thumb: "after:hidden",
                  }}
                />
              )}
            />
          </div>
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>外观</SectionTitle>
        {/* 桌面歌词字体 */}
        <SettingRow title="字体" description="歌词条文字使用的字体">
          <div className="w-[180px]">
            <Controller
              control={control}
              name="desktopLyricsFontFamily"
              render={({ field }) => <FontSelect value={field.value} onChange={field.onChange} />}
            />
          </div>
        </SettingRow>
        {/* 桌面歌词字号 */}
        <SettingRow title="字号" description="超出屏幕的长歌词会自动滚动">
          <div className="w-[180px]">
            <Controller
              control={control}
              name="desktopLyricsFontSize"
              render={({ field }) => (
                <Slider
                  showTooltip={false}
                  size="sm"
                  endContent={<span className="tabular-nums">{field.value}px</span>}
                  aria-label="桌面歌词字号"
                  value={field.value}
                  onChange={v => field.onChange(Number(v))}
                  minValue={DESKTOP_LYRICS_FONT_SIZE_MIN}
                  maxValue={DESKTOP_LYRICS_FONT_SIZE_MAX}
                  step={DESKTOP_LYRICS_FONT_SIZE_STEP}
                  classNames={{
                    thumb: "after:hidden",
                  }}
                />
              )}
            />
          </div>
        </SettingRow>
        {/* 桌面歌词颜色 */}
        <SettingRow title="颜色" description="未唱部分与已唱高亮部分的文字颜色">
          <div className="flex gap-3">
            <Controller
              control={control}
              name="desktopLyricsColor"
              render={({ field }) => (
                <ColorItem label="未唱" value={field.value} onChange={v => field.onChange(v)} presets={["#ffffff"]} />
              )}
            />
            <Controller
              control={control}
              name="desktopLyricsActiveColor"
              render={({ field }) => (
                <ColorItem
                  label="已唱"
                  value={field.value}
                  onChange={v => field.onChange(v)}
                  presets={[defaultAppSettings.desktopLyricsActiveColor]}
                />
              )}
            />
          </div>
        </SettingRow>
      </section>
    </Form>
  );
};
