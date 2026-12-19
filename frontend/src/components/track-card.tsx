import { RiPlayFill, RiVolumeUpLine } from "@remixicon/react";

import { cn, formatCount, formatDuration } from "@app/lib/utils";

export interface TrackCardData {
  bvid: string;
  title: string;
  cover?: string;
  owner?: string;
  playCount?: number;
  duration?: number;
}

interface TrackCardProps {
  item: TrackCardData;
  active?: boolean;
  playing?: boolean;
  onPlay: () => void;
  index?: number;
}

export function TrackCard({ item, active, playing, onPlay, index = 0 }: TrackCardProps) {
  return (
    <button
      type="button"
      onClick={onPlay}
      style={{ animationDelay: `${Math.min(index, 20) * 24}ms` }}
      className={cn(
        "group animate-slide-up hover:bg-surface-hover flex flex-col rounded-xl p-2 text-left transition",
        active && "bg-brand/8",
      )}
    >
      <div className="bg-surface relative aspect-video w-full overflow-hidden rounded-[var(--radius)]">
        {item.cover ? (
          <img
            src={item.cover}
            alt=""
            loading="lazy"
            draggable={false}
            className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.04]"
          />
        ) : (
          <div className="bg-surface-hover h-full w-full" />
        )}
        <div className="absolute inset-0 flex items-center justify-center bg-black/35 opacity-0 transition group-hover:opacity-100">
          <span className="bg-brand text-brand-ink flex h-11 w-11 items-center justify-center rounded-full shadow-lg">
            {active && playing ? <RiVolumeUpLine size={20} /> : <RiPlayFill size={20} />}
          </span>
        </div>
        {item.duration !== undefined && item.duration > 0 && (
          <span className="absolute right-1.5 bottom-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-white tabular-nums">
            {formatDuration(item.duration)}
          </span>
        )}
      </div>
      <p
        className={cn(
          "text-ink group-hover:text-brand mt-2.5 line-clamp-2 min-h-[2.5rem] text-sm leading-5 font-medium transition",
          active && "text-brand",
        )}
      >
        {item.title}
      </p>
      <div className="text-ink-soft mt-1 flex items-center gap-2 text-xs">
        {item.owner && <span className="min-w-0 flex-1 truncate">{item.owner}</span>}
        {item.playCount !== undefined && (
          <span className="shrink-0 tabular-nums">{formatCount(item.playCount)} 播放</span>
        )}
      </div>
    </button>
  );
}
