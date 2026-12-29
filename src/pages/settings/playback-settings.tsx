import React from "react";
import { Controller } from "react-hook-form";
import type { Control } from "react-hook-form";

import { Button, Form, Select, SelectItem, Switch, addToast } from "@heroui/react";
import { RiExternalLinkLine } from "@remixicon/react";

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
      <h2>播放设置</h2>
      {supportsVolumeMixer && (
        <div className="flex w-full items-center justify-between">
          <div className="mr-6 space-y-1">
            <div className="text-medium font-medium">指定输出设备</div>
            <div className="text-sm text-zinc-500">跳转到 Windows 音量合成器，请先播放音乐后为 Biu 选择输出设备</div>
          </div>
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
        </div>
      )}
      {/* 音质选择 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">音质偏好</div>
          <div className="text-sm text-zinc-500">
            {audioQuality === "auto" && "自动选择最高音质"}
            {audioQuality === "lossless" && "FLAC / Hi-Res"}
            {audioQuality === "high" && "180-320 kbps"}
            {audioQuality === "medium" && "100-140 kbps"}
            {audioQuality === "low" && "60-80 kbps"}
          </div>
        </div>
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
      </div>
      {/* 播放记录上报 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">上报本机播放记录</div>
          <div className="text-sm text-zinc-500">将播放进度同步到Bilibili服务器</div>
        </div>
        <Controller
          control={control}
          name="reportPlayHistory"
          render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>
      {/* 窗口七彩跑马灯 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">七彩跑马灯</div>
          <div className="text-sm text-zinc-500">播放时窗口边框显示随音乐律动的彩色光带</div>
        </div>
        <Controller
          control={control}
          name="marqueeEnabled"
          render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
        />
      </div>
    </Form>
  );
};
