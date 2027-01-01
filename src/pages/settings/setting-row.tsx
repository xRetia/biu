import React from "react";

import { twMerge } from "tailwind-merge";

/** 设置页通用分区标题 */
export const SectionTitle = ({ children }: { children: React.ReactNode }) => (
  <h2 className="text-lg font-semibold">{children}</h2>
);

/** 设置页行布局：左侧标题/说明，右侧控件（无边框） */
export const SettingRow = ({
  title,
  description,
  children,
  className,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) => (
  <div className={twMerge("flex items-center justify-between gap-4", className)}>
    <div className="min-w-0 space-y-1">
      <div className="text-medium font-medium">{title}</div>
      {description ? <div className="text-sm text-zinc-500">{description}</div> : null}
    </div>
    <div className="flex shrink-0 items-center">{children}</div>
  </div>
);
