import { RiCloseLine, RiDeleteBin6Line, RiPlayListLine, RiVolumeUpLine } from "@remixicon/react";

import { IconButton } from "@app/components/ui/button";
import { EmptyState } from "@app/components/ui/feedback";
import { cn, formatDuration } from "@app/lib/utils";
import { usePlayer } from "@app/store/player";

export function QueueDrawer() {
  const open = usePlayer(state => state.queueOpen);
  const queue = usePlayer(state => state.queue);
  const currentId = usePlayer(state => state.currentId);
  const isPlaying = usePlayer(state => state.isPlaying);
  const playAt = usePlayer(state => state.playAt);
  const remove = usePlayer(state => state.remove);
  const clearQueue = usePlayer(state => state.clearQueue);
  const setQueueOpen = usePlayer(state => state.setQueueOpen);

  if (!open) return null;

  const handleClear = () => {
    clearQueue();
  };

  return (
    <aside className="animate-slide-in-right border-line bg-canvas/95 fixed top-10 right-0 bottom-[88px] z-30 flex w-[360px] max-w-[85vw] flex-col border-l shadow-[var(--shadow)] backdrop-blur-xl">
      <div className="border-line/70 flex h-12 shrink-0 items-center justify-between border-b px-4">
        <div className="flex items-center gap-2">
          <RiPlayListLine size={18} className="text-ink-soft" />
          <span className="text-ink text-sm font-medium">播放队列</span>
          <span className="text-ink-soft text-xs">{queue.length}</span>
        </div>
        <div className="flex items-center gap-0.5">
          <IconButton size="sm" title="清空队列" disabled={queue.length === 0} onClick={handleClear}>
            <RiDeleteBin6Line size={16} />
          </IconButton>
          <IconButton size="sm" title="关闭" onClick={() => setQueueOpen(false)}>
            <RiCloseLine size={18} />
          </IconButton>
        </div>
      </div>

      {queue.length === 0 ? (
        <EmptyState
          className="flex-1"
          icon={<RiPlayListLine size={24} />}
          title="队列是空的"
          description="播放任意音乐后，曲目会出现在这里"
        />
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {queue.map((track, index) => {
            const active = track.id === currentId;

            return (
              <div
                key={track.id}
                className={cn(
                  "group flex items-center gap-2 rounded-[var(--radius)] px-2 py-2 transition",
                  active ? "bg-brand/10" : "hover:bg-surface-hover",
                )}
              >
                <button
                  type="button"
                  className="flex min-w-0 flex-1 items-center gap-3 text-left"
                  onClick={() => void playAt(track.id)}
                >
                  <span className="text-ink-soft flex w-5 shrink-0 justify-center text-xs tabular-nums">
                    {active && isPlaying ? <RiVolumeUpLine size={15} className="text-brand" /> : index + 1}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className={cn("block truncate text-sm", active ? "text-brand font-medium" : "text-ink")}>
                      {track.title}
                    </span>
                    <span className="text-ink-soft mt-0.5 block truncate text-xs">
                      {track.pageTitle ? `${track.pageTitle} · ` : ""}
                      {track.owner ?? "未知 UP 主"}
                    </span>
                  </span>
                  <span className="text-ink-soft shrink-0 text-xs tabular-nums">{formatDuration(track.duration)}</span>
                </button>
                <IconButton
                  size="sm"
                  title="移除"
                  className="shrink-0 opacity-0 group-hover:opacity-100"
                  onClick={() => remove(track.id)}
                >
                  <RiCloseLine size={15} />
                </IconButton>
              </div>
            );
          })}
        </div>
      )}
    </aside>
  );
}
