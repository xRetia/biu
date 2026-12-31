import { Button } from "@heroui/react";
import { RiFilmLine } from "@remixicon/react";

import type { PlayData } from "@/store/play-list";

import { songLyricsCacheKey } from "../local-lyrics";
import { cancelVideoTask, extractCurrentLyrics, targetFor, undoVideoLyrics, useVideoTask } from "./one-click";

interface Props {
  item?: PlayData;
  overlay?: boolean;
  visible?: boolean;
  onStart?: () => void;
}

export default function QuickVideoButton({ item, overlay = false, visible = true, onStart }: Props) {
  const pending = useVideoTask(s => s.pending);
  const lastKey = useVideoTask(s => s.last?.key);
  const key = songLyricsCacheKey(item);
  if (!window.electron?.videoLyrics?.match) return null;
  if (!pending && (!visible || !item || !targetFor(item))) return null;
  return (
    <div
      className={
        overlay
          ? "absolute top-1 right-2 z-10 flex max-w-[95%] items-center gap-1 rounded-full bg-black/40 px-1 text-white backdrop-blur-md"
          : "flex flex-wrap items-center gap-2 text-sm font-normal"
      }
    >
      {pending ? (
        <>
          <span role="status" className="min-w-0 truncate px-2 text-xs tabular-nums" title={pending.name}>
            {pending.key !== key ? pending.name + " · " : ""}
            {pending.label}
            {pending.fraction > 0 ? " " + Math.round(pending.fraction * 100) + "%" : ""}
          </span>
          <Button
            type="button"
            size="sm"
            variant="light"
            radius="full"
            className={overlay ? "min-w-0 text-white" : "min-w-0"}
            isDisabled={pending.committing}
            onPress={cancelVideoTask}
          >
            取消提取
          </Button>
        </>
      ) : (
        <>
          {lastKey === key && (
            <Button
              type="button"
              radius="full"
              size="sm"
              variant="light"
              className={overlay ? "min-w-0 text-white" : "min-w-0"}
              onPress={() => void undoVideoLyrics(key)}
            >
              撤销提取
            </Button>
          )}
          <Button
            type="button"
            radius="full"
            size="sm"
            variant={overlay ? "light" : "flat"}
            color={overlay ? "default" : "primary"}
            className={overlay ? "text-white" : "font-medium"}
            title="自动使用原视频字幕或画面提取歌词，成功后替换当前歌词"
            startContent={<RiFilmLine size={15} />}
            onPress={() => {
              if (!item || useVideoTask.getState().pending) return;
              void extractCurrentLyrics(item);
              onStart?.();
            }}
          >
            提取歌词
          </Button>
        </>
      )}
    </div>
  );
}
