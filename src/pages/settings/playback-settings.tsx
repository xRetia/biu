import React from "react";
import { Controller } from "react-hook-form";
import type { Control } from "react-hook-form";

import { Button, Form, Select, SelectItem, Switch, addToast } from "@heroui/react";
import { RiExternalLinkLine } from "@remixicon/react";

import { SectionTitle, SettingRow } from "./setting-row";

type PlaybackSettingsTabProps = {
  audioQuality: AudioQuality;
  control: Control<AppSettings>;
};

export const PlaybackSettingsTab = ({ audioQuality, control }: PlaybackSettingsTabProps) => {
  const version = window.electron.getSystemVersion().split(".").map(Number);
  const supportsVolumeMixer =
    window.electron.getPlatform() === "windows" &&
    (version[0] > 10 || (version[0] === 10 && (version[1] > 0 || (version[1] === 0 && version[2] >= 18362))));

  return (
    <Form className="space-y-6">
      <section className="w-full space-y-4">
        <SectionTitle>播放</SectionTitle>
        {supportsVolumeMixer && (
          <SettingRow title="指定输出设备" description="跳转到 Windows 音量合成器，请先播放音乐后为 Biu 选择输出设备">
            <Button
              variant="flat"
              startContent={<RiExternalLinkLine size={16} />}
              onPress={async () => {
                if (!(await window.electron.openExternal("ms-settings:apps-volume"))) {
                  addToast({ title: "无法打开 Windows 音量合成器", color: "danger" });
                }
              }}
            >
              指定输出设备
            </Button>
          </SettingRow>
        )}
        {/* 音质选择 */}
        <SettingRow
          title="音质偏好"
          description={
            <>
              {audioQuality === "auto" && "自动选择最高音质"}
              {audioQuality === "lossless" && "FLAC / Hi-Res"}
              {audioQuality === "high" && "180-320 kbps"}
              {audioQuality === "medium" && "100-140 kbps"}
              {audioQuality === "low" && "60-80 kbps"}
            </>
          }
        >
          <div className="w-[180px]">
            <Controller
              control={control}
              name="audioQuality"
              render={({ field }) => (
                <Select
                  disallowEmptySelection
                  aria-label="音质偏好"
                  selectedKeys={field.value ? new Set([field.value]) : new Set()}
                  onSelectionChange={keys => {
                    const value = Array.from(keys)[0] as AudioQuality;
                    field.onChange(value);
                  }}
                >
                  <SelectItem key="auto">自动</SelectItem>
                  <SelectItem key="lossless">无损</SelectItem>
                  <SelectItem key="high">高品质</SelectItem>
                  <SelectItem key="medium">中等</SelectItem>
                  <SelectItem key="low">低品质</SelectItem>
                </Select>
              )}
            />
          </div>
        </SettingRow>
        {/* 上报播放记录 */}
        <SettingRow title="上报本机播放记录" description="将播放进度同步到Bilibili服务器">
          <Controller
            control={control}
            name="reportPlayHistory"
            render={({ field }) => (
              <Switch
                aria-label="上报本机播放记录"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>歌词</SectionTitle>
        {/* 歌词翻译显示开关：与歌词页工具栏共用同一设置 */}
        <SettingRow title="显示歌词翻译" description="在歌词下方显示翻译，与歌词页工具栏的译按钮同步">
          <Controller
            control={control}
            name="showLyricsTranslation"
            render={({ field }) => (
              <Switch
                aria-label="显示歌词翻译"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
        {/* 歌词假名注音开关：与歌词页工具栏共用同一设置，仅对日语歌词生效 */}
        <SettingRow
          title="歌词假名注音"
          description="为日语歌词标注假名读音（首次使用需下载词典），仅对日语歌词生效，与歌词页工具栏同步"
        >
          <Controller
            control={control}
            name="showLyricsFurigana"
            render={({ field }) => (
              <Switch
                aria-label="歌词假名注音"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
      </section>
    </Form>
  );
};
