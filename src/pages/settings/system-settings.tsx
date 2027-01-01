import React from "react";
import { Controller } from "react-hook-form";
import type { Control, UseFormSetValue } from "react-hook-form";

import { Button, Form, Input, Radio, RadioGroup, Switch } from "@heroui/react";

import { PRIVACY_POLICY_URL, THIRD_PARTY_NOTICES_URL } from "@/common/constants/legal";
import UpdateCheckButton from "@/components/update-check-button";

import ImportExport from "./export-import";
import ProxySettings from "./proxy-settings";
import { SectionTitle, SettingRow } from "./setting-row";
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
      <section className="w-full space-y-4">
        <SectionTitle>下载</SectionTitle>
        {/* 下载目录 */}
        <SettingRow title="下载目录" description="选择音视频保存的位置">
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
        </SettingRow>
        {/* FFmpeg 路径配置 */}
        <SettingRow title="FFmpeg 路径" description="手动指定 FFmpeg 可执行文件路径，用于下载内容的音视频转换">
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
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>系统</SectionTitle>
        {/* 窗口关闭选项 */}
        <SettingRow title="窗口关闭" description="选择窗口关闭时的行为">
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
        </SettingRow>
        {/* 开机自启动开关 */}
        <SettingRow title="开机自启动" description="系统登录后自动启动应用">
          <Controller
            control={control}
            name="autoStart"
            render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
          />
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>搜索</SectionTitle>
        {/* 显示搜索历史 */}
        <SettingRow title="显示搜索历史" description="在搜索框中显示搜索历史记录">
          <Controller
            control={control}
            name="showSearchHistory"
            render={({ field }) => <Switch disableAnimation isSelected={field.value} onValueChange={field.onChange} />}
          />
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>网络</SectionTitle>
        <div className="space-y-4">
          <p className="text-sm text-zinc-500">接口请求会立即使用新代理；封面图片等网页资源需重启应用后生效。</p>
          <ProxySettings control={control} />
        </div>
      </section>

      <StorageSettings />

      <section className="w-full space-y-4">
        <SectionTitle>关于应用</SectionTitle>
        <SettingRow
          title="当前版本"
          description={
            <>
              {appVersion}
              {isUpdateAvailable && Boolean(latestVersion) && (
                <span className="text-primary"> → {latestVersion} 可用</span>
              )}
            </>
          }
        >
          <div className="flex items-center gap-1">
            <Button size="sm" variant="light" onPress={() => void window.electron.openExternal(PRIVACY_POLICY_URL)}>
              隐私政策
            </Button>
            <Button
              size="sm"
              variant="light"
              onPress={() => void window.electron.openExternal(THIRD_PARTY_NOTICES_URL)}
            >
              开源许可
            </Button>
            <UpdateCheckButton />
          </div>
        </SettingRow>
        <SettingRow title="配置导入导出" description="导出或导入 Biu 的设置配置文件">
          <ImportExport />
        </SettingRow>
      </section>
    </Form>
  );
};
