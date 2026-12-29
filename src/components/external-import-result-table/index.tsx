import { useMemo, useState } from "react";

import { Chip, Spinner } from "@heroui/react";
import { RiAlertFill, RiCheckLine, RiCloseLine, RiSearchLine } from "@remixicon/react";

import { buildBiliSearchUrl } from "@/common/utils/external-match";
import IconButton from "@/components/icon-button";

export interface ExternalMatchRow {
  key: string;
  title: string;
  artist?: string;
  state: "success" | "problem" | "waiting" | "removed";
  result?: { videoTitle: string; author?: string; sourceLabel?: string };
  reason?: string;
}

interface Props {
  rows: ExternalMatchRow[];
}

type FilterKey = "all" | "success" | "waiting" | "problem";

const FILTERS: Array<{ key: FilterKey; label: string; color: "default" | "success" | "primary" | "warning" }> = [
  { key: "all", label: "全部", color: "default" },
  { key: "success", label: "成功", color: "success" },
  { key: "waiting", label: "待处理", color: "primary" },
  { key: "problem", label: "有问题", color: "warning" },
];

const ROW_GRID =
  "grid grid-cols-[28px_minmax(0,1fr)_minmax(0,1.4fr)_32px] items-center gap-2 border-b border-default-100 px-3 py-2 text-sm last:border-b-0";

const renderStateIcon = (state: ExternalMatchRow["state"]) => {
  switch (state) {
    case "success":
      return (
        <span className="bg-success flex h-5 w-5 flex-none items-center justify-center rounded-full">
          <RiCheckLine size={14} className="text-white" />
        </span>
      );
    case "problem":
      return <RiAlertFill size={20} className="text-warning flex-none" />;
    case "waiting":
      return <Spinner size="sm" color="primary" className="scale-75" />;
    case "removed":
      return (
        <span className="bg-default-300 flex h-5 w-5 flex-none items-center justify-center rounded-full">
          <RiCloseLine size={14} className="text-white" />
        </span>
      );
  }
};

const ExternalImportResultTable = ({ rows }: Props) => {
  const [filter, setFilter] = useState<FilterKey>("all");

  const counts = useMemo(
    () => ({
      all: rows.length,
      success: rows.filter(row => row.state === "success").length,
      waiting: rows.filter(row => row.state === "waiting").length,
      problem: rows.filter(row => row.state === "problem").length,
    }),
    [rows],
  );

  const filteredRows = filter === "all" ? rows : rows.filter(row => row.state === filter);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {FILTERS.map(item => (
          <button key={item.key} type="button" className="cursor-pointer" onClick={() => setFilter(item.key)}>
            <Chip
              size="sm"
              variant="flat"
              color={filter === item.key ? item.color : "default"}
              className={filter === item.key ? undefined : "opacity-60"}
            >
              {item.label} {counts[item.key]}
            </Chip>
          </button>
        ))}
      </div>
      <div className="border-default-200/60 rounded-medium overflow-hidden border">
        <div className="bg-default-100/70 text-foreground-400 grid grid-cols-[28px_minmax(0,1fr)_minmax(0,1.4fr)_32px] items-center gap-2 px-3 py-2 text-xs">
          <span />
          <span>歌名 / 歌手</span>
          <span>结果</span>
          <span />
        </div>
        <div>
          {filteredRows.map(row => {
            const meta = row.result ? [row.result.author, row.result.sourceLabel].filter(Boolean).join(" · ") : "";
            const showSearch = row.state !== "success" && row.state !== "waiting";
            const reasonClass = row.state === "problem" ? "text-danger" : "text-foreground-400";
            return (
              <div key={row.key} className={ROW_GRID}>
                <div className="flex items-center justify-center">{renderStateIcon(row.state)}</div>
                <div className="min-w-0">
                  <div className="truncate">{row.title}</div>
                  {row.artist ? <div className="text-foreground-400 truncate text-xs">{row.artist}</div> : null}
                </div>
                <div className="min-w-0">
                  {row.result ? (
                    <>
                      <div className="truncate">{row.result.videoTitle}</div>
                      {meta ? <div className="text-foreground-400 truncate text-xs">{meta}</div> : null}
                      {row.reason ? <div className="text-danger text-xs">{row.reason}</div> : null}
                    </>
                  ) : row.reason ? (
                    <div className={`${reasonClass} text-xs`}>{row.reason}</div>
                  ) : null}
                </div>
                <div className="flex items-center justify-center">
                  {showSearch ? (
                    <IconButton
                      size="sm"
                      variant="light"
                      tooltip="去B站搜索"
                      onPress={() => window.electron.openExternal(buildBiliSearchUrl(row.title, row.artist))}
                    >
                      <RiSearchLine size={16} />
                    </IconButton>
                  ) : null}
                </div>
              </div>
            );
          })}
          {!filteredRows.length ? (
            <div className="text-foreground-400 px-3 py-4 text-center text-xs">暂无记录</div>
          ) : null}
        </div>
      </div>
    </div>
  );
};

export default ExternalImportResultTable;
