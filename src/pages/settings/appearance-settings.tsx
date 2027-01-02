import React from "react";
import { Controller } from "react-hook-form";
import type { Control } from "react-hook-form";

import { Form, Slider, Switch, Tab, Tabs } from "@heroui/react";
import { RiComputerLine, RiFileListLine, RiLayoutGridFill, RiListView, RiMoonLine, RiSunLine } from "@remixicon/react";

import FontSelect from "@/components/font-select";

import ColorSettings from "./color-settings";
import { SectionTitle, SettingRow } from "./setting-row";

type AppearanceSettingsTabProps = {
  control: Control<AppSettings>;
};

export const AppearanceSettingsTab = ({ control }: AppearanceSettingsTabProps) => {
  return (
    <Form className="space-y-6">
      <section className="w-full space-y-4">
        <SectionTitle>主题</SectionTitle>
        {/* 主题模式 */}
        <SettingRow title="主题" description="选择浅色或深色主题">
          <Controller
            control={control}
            name="themeMode"
            render={({ field }) => (
              <Tabs
                aria-label="主题切换"
                classNames={{
                  cursor: "rounded-medium",
                  tabList: "bg-default-200/80 dark:bg-default-100/10",
                }}
                selectedKey={field.value}
                onSelectionChange={key => field.onChange(key)}
              >
                <Tab
                  key="system"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiComputerLine size={18} />
                      <span>跟随系统</span>
                    </div>
                  }
                />
                <Tab
                  key="light"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiSunLine size={18} />
                      <span>浅色</span>
                    </div>
                  }
                />
                <Tab
                  key="dark"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiMoonLine size={18} />
                      <span>深色</span>
                    </div>
                  }
                />
              </Tabs>
            )}
          />
        </SettingRow>
        {/* 颜色 */}
        <SettingRow title="颜色" description="自定义界面的背景色与主色">
          <ColorSettings control={control} />
        </SettingRow>
        {/* 字体选择 */}
        <SettingRow title="字体" description="选择界面显示的字体">
          <div className="w-[180px]">
            <Controller
              control={control}
              name="fontFamily"
              render={({ field }) => <FontSelect value={field.value} onChange={field.onChange} />}
            />
          </div>
        </SettingRow>
        {/* 全局圆角设置 */}
        <SettingRow title="圆角" description="调整界面控件的圆角大小">
          <div className="w-[360px]">
            <Controller
              control={control}
              name="borderRadius"
              render={({ field }) => (
                <Slider
                  showTooltip={false}
                  size="sm"
                  endContent={<span>{field.value}px</span>}
                  aria-label="全局圆角"
                  value={field.value}
                  onChange={v => field.onChange(Number(v))}
                  minValue={0}
                  maxValue={24}
                  step={1}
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
        <SectionTitle>内容展示</SectionTitle>
        {/* 显示模式 */}
        <SettingRow title="数据显示样式" description="选择媒体内容的显示样式">
          <Controller
            control={control}
            name="displayMode"
            render={({ field }) => (
              <Tabs
                aria-label="数据展示"
                classNames={{
                  cursor: "rounded-medium",
                  tabList: "bg-default-200/80 dark:bg-default-100/10",
                }}
                selectedKey={field.value}
                onSelectionChange={key => field.onChange(key)}
              >
                <Tab
                  key="list"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiListView size={18} />
                      <span>列表</span>
                    </div>
                  }
                />
                <Tab
                  key="card"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiLayoutGridFill size={18} />
                      <span>网格</span>
                    </div>
                  }
                />
                <Tab
                  key="compact"
                  title={
                    <div className="flex items-center space-x-2">
                      <RiFileListLine size={18} />
                      <span>紧凑</span>
                    </div>
                  }
                />
              </Tabs>
            )}
          />
        </SettingRow>
        {/* 侧边栏垂直居中 */}
        <SettingRow title="侧边栏垂直居中" description="侧边栏收起时图标在垂直方向居中">
          <Controller
            control={control}
            name="sideMenuCollapsedCenter"
            render={({ field }) => (
              <Switch
                aria-label="侧边栏垂直居中"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
        {/* 窗口七彩跑马灯 */}
        <SettingRow title="七彩跑马灯" description="播放时窗口边框显示随音乐律动的彩色光带">
          <Controller
            control={control}
            name="marqueeEnabled"
            render={({ field }) => (
              <Switch
                aria-label="七彩跑马灯"
                disableAnimation
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </SettingRow>
      </section>

      <section className="w-full space-y-4">
        <SectionTitle>兼容性</SectionTitle>
        {/* UI 兼容模式 */}
        <SettingRow title="启用 UI 兼容模式" description="停用部分动画以换取兼容性，避免部分组件闪烁">
          <Controller
            control={control}
            name="uiCompatMode"
            render={({ field }) => (
              <Switch
                aria-label="启用 UI 兼容模式"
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
