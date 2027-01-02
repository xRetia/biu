import React from "react";
import { Controller } from "react-hook-form";
import type { Control, UseFormSetValue } from "react-hook-form";

import { Button, Divider, Form, Input, Radio, RadioGroup, Switch } from "@heroui/react";
import { RiArrowRightLongLine } from "@remixicon/react";

import { PRIVACY_POLICY_URL, THIRD_PARTY_NOTICES_URL } from "@/common/constants/legal";
import UpdateCheckButton from "@/components/update-check-button";

import ImportExport from "./export-import";
import ProxySettings from "./proxy-settings";
import { StorageSettings } from "./storage-settings";

type SystemSettingsTabProps = {
  appVersion: string;
  control: Control<AppSettings>;
  isUpdateAvailable: boolean;
  latestVersion?: string;
  setValue: UseFormSetValue<AppSettings>;
};

export const SystemSettingsTab = ({
  appVersion,
  control,
  isUpdateAvailable,
  latestVersion,
  setValue,
}: SystemSettingsTabProps) => {
  return (
    <Form className="space-y-6">
      <h2>下载</h2>
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">下载目录</div>
          <div className="text-sm text-zinc-500">选择音视频保存的位置</div>
        </div>
        <div className="w-[360px]">
          <Controller
            control={control}
            name="downloadPath"
            render={({ field }) => (
              <div className="flex items-center space-x-1">
                <Input isDisabled placeholder="选择文件夹" value={field.value} onValueChange={field.onChange} />
                <Button
                  variant="flat"
                  onPress={async () => {
                    const path = await window.electron.selectDirectory();
                    if (path) setValue("downloadPath", path, { shouldDirty: true, shouldTouch: true });
                  }}
                >
                  选择
                </Button>
              </div>
            )}
          />
        </div>
      </div>

      {/* FFmpeg 路径配置 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">FFmpeg 路径</div>
          <div className="text-sm text-zinc-500">手动指定 FFmpeg 可执行文件路径</div>
        </div>
        <div className="w-[360px]">
          <Controller
            control={control}
            name="ffmpegPath"
            render={({ field }) => (
              <div className="flex items-center space-x-1">
                <Input isDisabled placeholder="自动检测" value={field.value} onValueChange={field.onChange} />
                <Button
                  variant="flat"
                  onPress={async () => {
                    const path = await window.electron.selectFile();
                    if (path) setValue("ffmpegPath", path, { shouldDirty: true, shouldTouch: true });
                  }}
                >
                  选择
                </Button>
              </div>
            )}
          />
        </div>
      </div>
      <Divider />
      <h2>搜索</h2>
      {/* 显示搜索历史 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">显示搜索历史</div>
          <div className="text-sm text-zinc-500">在搜索框中显示搜索历史记录</div>
        </div>
        <Controller
          control={control}
          name="showSearchHistory"
          render={({ field }) => (
            <Switch
              aria-label="显示搜索历史"
              disableAnimation
              isSelected={field.value}
              onValueChange={field.onChange}
            />
          )}
        />
      </div>

      <Divider />
      <h2>系统</h2>
      {/* 窗口关闭选项 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">窗口关闭</div>
          <div className="text-sm text-zinc-500">选择窗口关闭时的行为</div>
        </div>
        <Controller
          control={control}
          name="closeWindowOption"
          render={({ field }) => (
            <RadioGroup orientation="horizontal" value={field.value} onValueChange={field.onChange}>
              <Radio value="hide">隐藏到托盘</Radio>
              <Radio value="exit">直接退出</Radio>
            </RadioGroup>
          )}
        />
      </div>

      {/* 开机自启动开关 */}
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 space-y-1">
          <div className="text-medium font-medium">开机自启动</div>
          <div className="text-sm text-zinc-500">系统登录后自动启动应用</div>
        </div>
        <div className="flex w-[360px] justify-end">
          <Controller
            control={control}
            name="autoStart"
            render={({ field }) => (
              <Switch
                aria-label="开机自启动"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </div>
      </div>

      <Divider />
      <h2>网络</h2>
      <ProxySettings control={control} />

      <Divider />
      <StorageSettings />

      <Divider />
      <h2>关于应用</h2>
      <div className="flex w-full items-center justify-between">
        <div className="mr-6 flex items-center space-x-1">
          <span>当前版本 {appVersion}</span>
          {isUpdateAvailable && Boolean(latestVersion) && (
            <>
              <RiArrowRightLongLine size={16} />
              <span className="text-primary">{latestVersion}</span>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="light" onPress={() => void window.electron.openExternal(PRIVACY_POLICY_URL)}>
            隐私政策
          </Button>
          <Button variant="light" onPress={() => void window.electron.openExternal(THIRD_PARTY_NOTICES_URL)}>
            开源许可
          </Button>
          <div className="ml-1">
            <UpdateCheckButton />
          </div>
        </div>
      </div>
      <ImportExport />
    </Form>
  );
};
