import {
  RiMusic2Line,
  RiPauseFill,
  RiPlayFill,
  RiPlayListLine,
  RiRepeat2Line,
  RiRepeatOneLine,
  RiShuffleLine,
  RiSkipBackFill,
  RiSkipForwardFill,
  RiVolumeMuteLine,
  RiVolumeUpLine,
} from "@remixicon/react";

import { IconButton } from "@app/components/ui/button";
import { Spinner } from "@app/components/ui/feedback";
import { Slider } from "@app/components/ui/slider";
import { cn, formatDuration } from "@app/lib/utils";
import { usePlayer, type PlayMode } from "@app/store/player";

const RATES = [0.75, 1, 1.25, 1.5, 2];

const modeLabel: Record<PlayMode, string> = {
  sequence: "顺序播放",
  loop: "列表循环",
  random: "随机播放",
  single: "单曲循环",
};

function ModeIcon({ mode }: { mode: PlayMode }) {
  switch (mode) {
    case "loop":
      return <RiRepeat2Line size={18} />;
    case "random":
      return <RiShuffleLine size={18} />;
    case "single":
      return <RiRepeatOneLine size={18} />;
    default:
      return <RiPlayListLine size={18} />;
  }
}

export function PlayerBar() {
  const queue = usePlayer(state => state.queue);
  const currentId = usePlayer(state => state.currentId);
  const isPlaying = usePlayer(state => state.isPlaying);
  const isLoading = usePlayer(state => state.isLoading);
  const progress = usePlayer(state => state.progress);
  const duration = usePlayer(state => state.duration);
  const volume = usePlayer(state => state.volume);
  const muted = usePlayer(state => state.muted);
  const mode = usePlayer(state => state.mode);
  const rate = usePlayer(state => state.rate);
  const queueOpen = usePlayer(state => state.queueOpen);
  const error = usePlayer(state => state.error);

  const toggle = usePlayer(state => state.toggle);
  const next = usePlayer(state => state.next);
  const prev = usePlayer(state => state.prev);
  const seek = usePlayer(state => state.seek);
  const setVolume = usePlayer(state => state.setVolume);
  const toggleMute = usePlayer(state => state.toggleMute);
  const cycleMode = usePlayer(state => state.cycleMode);
  const setRate = usePlayer(state => state.setRate);
  const setQueueOpen = usePlayer(state => state.setQueueOpen);

  const current = queue.find(track => track.id === currentId);
  const ratio = duration > 0 ? Math.min(1, Math.max(0, progress / duration)) : 0;
  const rateLabel = rate === 1 ? "1.0x" : `${rate}x`;
  const hasTrack = Boolean(current);

  const cycleRate = () => {
    const index = RATES.indexOf(rate);
    setRate(RATES[(index + 1) % RATES.length]);
  };

  return (
    <footer className="border-line/70 bg-canvas/80 relative z-20 grid h-[88px] shrink-0 grid-cols-[minmax(0,1fr)_minmax(300px,1.5fr)_minmax(0,1fr)] items-center gap-4 border-t px-4 backdrop-blur-xl">
      <div className="flex min-w-0 items-center gap-3">
        <div className="bg-surface relative h-12 w-12 shrink-0 overflow-hidden rounded-[var(--radius)]">
          {current?.cover ? (
            <img src={current.cover} alt="" className="h-full w-full object-cover" draggable={false} />
          ) : (
            <div className="text-ink-soft/60 flex h-full w-full items-center justify-center">
              <RiMusic2Line size={20} />
            </div>
          )}
        </div>
        <div className="min-w-0">
          <p className="text-ink truncate text-sm font-medium">
            {current ? (current.pageTitle ? `${current.title} · ${current.pageTitle}` : current.title) : "未在播放"}
          </p>
          <p className={cn("mt-0.5 truncate text-xs", error ? "text-red-400" : "text-ink-soft")}>
            {error ?? (current ? (current.owner ?? "未知 UP 主") : "从发现或搜索中选择音乐")}
          </p>
        </div>
      </div>

      <div className="flex min-w-0 flex-col items-center gap-1">
        <div className="flex items-center gap-2">
          <IconButton size="sm" title="上一首" disabled={!hasTrack} onClick={prev}>
            <RiSkipBackFill size={18} />
          </IconButton>
          <button
            type="button"
            title={isPlaying ? "暂停" : "播放"}
            disabled={!hasTrack && queue.length === 0}
            onClick={() => void toggle()}
            className="app-no-drag bg-brand text-brand-ink flex h-10 w-10 items-center justify-center rounded-full transition hover:brightness-110 disabled:opacity-40"
          >
            {isLoading ? (
              <Spinner className="h-5 w-5" />
            ) : isPlaying ? (
              <RiPauseFill size={22} />
            ) : (
              <RiPlayFill size={22} />
            )}
          </button>
          <IconButton size="sm" title="下一首" disabled={!hasTrack} onClick={next}>
            <RiSkipForwardFill size={18} />
          </IconButton>
        </div>

        <div className="text-ink-soft flex w-full items-center gap-2 text-[11px] tabular-nums">
          <span className="w-9 shrink-0 text-right">{formatDuration(progress)}</span>
          <Slider
            ariaLabel="播放进度"
            value={ratio}
            disabled={!hasTrack || duration <= 0}
            onCommit={value => seek(value * duration)}
          />
          <span className="w-9 shrink-0">{formatDuration(duration)}</span>
        </div>
      </div>

      <div className="flex min-w-0 items-center justify-end gap-1">
        <IconButton size="sm" title={modeLabel[mode]} onClick={cycleMode}>
          <ModeIcon mode={mode} />
        </IconButton>
        <button
          type="button"
          title="播放速度"
          onClick={cycleRate}
          className="app-no-drag text-ink-soft hover:bg-surface-hover hover:text-ink h-7 min-w-11 rounded-full px-1.5 text-[11px] font-medium transition"
        >
          {rateLabel}
        </button>
        <IconButton size="sm" title={muted ? "取消静音" : "静音"} onClick={toggleMute}>
          {muted || volume === 0 ? <RiVolumeMuteLine size={18} /> : <RiVolumeUpLine size={18} />}
        </IconButton>
        <Slider ariaLabel="音量" className="w-20" value={muted ? 0 : volume} onChange={setVolume} />
        <IconButton size="sm" title="播放队列" active={queueOpen} onClick={() => setQueueOpen(!queueOpen)}>
          <span className="relative flex items-center justify-center">
            <RiPlayListLine size={18} />
            {queue.length > 0 && (
              <span className="bg-brand text-brand-ink absolute -top-2 -right-2.5 rounded-full px-1 text-[9px] leading-3.5 font-semibold">
                {queue.length > 99 ? "99+" : queue.length}
              </span>
            )}
          </span>
        </IconButton>
      </div>
    </footer>
  );
}
