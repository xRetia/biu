import { RiPauseFill, RiPlayFill, RiVolumeUpLine } from "@remixicon/react";

import { cn, formatCount, formatDuration } from "@app/lib/utils";

export interface TrackRowData {
  bvid: string;
  title: string;
  cover?: string;
  owner?: string;
  playCount?: number;
  duration?: number;
}

interface TrackRowProps {
  index: number;
  item: TrackRowData;
  active?: boolean;
  playing?: boolean;
  onPlay: () => void;
}

export function TrackRow({ index, item, active, playing, onPlay }: TrackRowProps) {
  return (
    <button
      type="button"
      onClick={onPlay}
      className={cn(
        "group flex w-full items-center gap-3 rounded-[var(--radius)] px-3 py-2 text-left transition",
        active ? "bg-brand/10" : "hover:bg-surface-hover",
      )}
    >
      <span className="text-ink-soft flex w-6 shrink-0 justify-center text-xs tabular-nums">
        {active && playing ? (
          <RiVolumeUpLine size={15} className="text-brand" />
        ) : (
          <>
            <span className="group-hover:hidden">{index + 1}</span>
            <span className="hidden group-hover:inline">
              {active && playing ? <RiPauseFill size={14} /> : <RiPlayFill size={14} />}
            </span>
          </>
        )}
      </span>

      <span className="bg-surface relative h-10 w-16 shrink-0 overflow-hidden rounded-md">
        {item.cover && (
          <img src={item.cover} alt="" loading="lazy" draggable={false} className="h-full w-full object-cover" />
        )}
      </span>

      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm font-medium", active ? "text-brand" : "text-ink")}>
          {item.title}
        </span>
        <span className="text-ink-soft mt-0.5 block truncate text-xs">{item.owner ?? "未知 UP 主"}</span>
      </span>

      {item.playCount !== undefined && (
        <span className="text-ink-soft hidden w-24 shrink-0 text-right text-xs tabular-nums sm:block">
          {formatCount(item.playCount)} 播放
        </span>
      )}
      <span className="text-ink-soft w-12 shrink-0 text-right text-xs tabular-nums">
        {formatDuration(item.duration)}
      </span>
    </button>
  );
}
