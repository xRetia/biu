import { useEffect, useRef, useState } from "react";

import { Button, addToast } from "@heroui/react";
import clsx from "classnames";

import type { VideoVerse } from "@/components/lyrics/video/segments";

import { clockLabel, mergeNext, moveVerse, splitAt } from "@/components/lyrics/video/editor";

interface Props {
  verses: VideoVerse[];
  duration: number;
  playhead: number;
  onSeek: (time: number) => void;
  onChange: (verses: VideoVerse[]) => void;
  getTime: () => number;
}

export default function VideoVerseEditor({ verses, duration, playhead, onSeek, onChange, getTime }: Props) {
  const [index, setIndex] = useState(0);
  const [undo, setUndo] = useState<VideoVerse[]>();
  const caret = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const current = verses[index];
  const pending = verses.filter(line => line.review).length;
  const active = verses.findLastIndex(line => line.time <= playhead);
  useEffect(() => {
    const container = list.current;
    if (
      !container ||
      active < 0 ||
      (document.activeElement instanceof HTMLInputElement && container.contains(document.activeElement))
    )
      return;
    const row = container.children.item(active);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom)
      container.scrollTop += rect.top - bounds.top - (bounds.height - rect.height) / 2;
  }, [active]);
  const choose = (i: number) => {
    setIndex(i);
    caret.current = 0;
  };
  function nextReview() {
    const following = verses.findIndex((line, i) => i > index && line.review);
    const next = following >= 0 ? following : verses.findIndex(line => line.review);
    if (next < 0) return;
    choose(next);
    onSeek(verses[next].time);
  }
  const replace = (next: VideoVerse[], selected = index) => {
    if (next === verses) return;
    setUndo(verses);
    choose(Math.max(0, Math.min(selected, next.length - 1)));
    onChange(next);
  };
  const move = (time: number) => {
    const next = moveVerse(verses, index, time, duration);
    if (next === verses) addToast({ title: "时间需在前后两句之间，且不能超出视频", color: "warning" });
    else replace(next);
  };
  const split = () => {
    const next = splitAt(verses, index, caret.current, getTime(), duration);
    if (next === verses) addToast({ title: "先把光标放在要拆分的两个字之间", color: "warning" });
    else replace(next, index + 1);
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="text-default-500 flex flex-wrap items-center gap-1 text-xs">
        <span className="mr-auto">
          共 {verses.length} 句 · {pending} 句待核对
        </span>
        {pending > 0 && (
          <Button size="sm" variant="flat" color="warning" onPress={nextReview}>
            下一处待核对
          </Button>
        )}
        <Button
          size="sm"
          variant="light"
          isDisabled={!undo}
          onPress={() => {
            if (undo) {
              onChange(undo);
              choose(Math.min(index, undo.length - 1));
              setUndo(undefined);
            }
          }}
        >
          撤销上次调整
        </Button>
      </div>
      <div ref={list} className="border-default-200 max-h-60 overflow-y-auto rounded-xl border p-1">
        {verses.map((line, i) => (
          <div
            key={i}
            className={clsx(
              "flex items-center gap-1 rounded-lg px-1 py-1",
              i === index ? "bg-primary/10" : "hover:bg-default-100",
            )}
          >
            <button
              type="button"
              aria-label={"定位第 " + (i + 1) + " 句"}
              className={clsx(
                "px-1 font-mono text-xs tabular-nums",
                active === i ? "text-primary font-bold" : "text-default-500",
              )}
              onClick={() => {
                choose(i);
                onSeek(line.time);
              }}
            >
              {clockLabel(line.time)}
            </button>
            <div className="flex min-w-0 grow flex-col">
              <input
                aria-label={"第 " + (i + 1) + " 句歌词"}
                value={line.text}
                maxLength={300}
                className={clsx(
                  "focus:ring-primary min-w-0 grow rounded-md bg-transparent px-1 py-1 text-sm outline-none focus:ring-1",
                  active === i && "text-primary",
                )}
                onFocus={() => choose(i)}
                onSelect={e => {
                  caret.current = e.currentTarget.selectionStart ?? 0;
                }}
                onChange={e => {
                  setUndo(verses);
                  onChange(verses.with(i, { ...line, text: e.target.value, review: false }));
                }}
              />
              {line.secondary !== undefined && (
                <input
                  aria-label={"第 " + (i + 1) + " 句副行"}
                  value={line.secondary}
                  maxLength={300}
                  className="text-default-500 focus:ring-primary min-w-0 rounded-md bg-transparent px-1 py-1 text-xs outline-none focus:ring-1"
                  onFocus={() => choose(i)}
                  onChange={event => {
                    setUndo(verses);
                    onChange(verses.with(i, { ...line, secondary: event.target.value, review: false }));
                  }}
                />
              )}
            </div>
            {line.review && <span className="text-warning-600 mr-1 shrink-0 text-xs">核对</span>}
          </div>
        ))}
      </div>
      <div className="bg-default-100 flex flex-col gap-2 rounded-xl p-2">
        <div className="flex flex-wrap items-center gap-1">
          <span className="text-default-600 mr-auto pl-1 text-xs">第 {index + 1} 句</span>
          <Button size="sm" variant="flat" onPress={() => move(current.time - 50)}>
            −50 ms
          </Button>
          <Button size="sm" variant="flat" onPress={() => move(current.time + 50)}>
            +50 ms
          </Button>
          <Button size="sm" color="primary" variant="flat" onPress={() => move(getTime())}>
            设为画面时间
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            size="sm"
            variant="flat"
            isDisabled={index + 1 >= verses.length}
            onPress={() => replace(mergeNext(verses, index))}
          >
            合并下句
          </Button>
          <Button size="sm" variant="flat" onPress={split}>
            在光标处拆分
          </Button>
          <Button
            size="sm"
            color="danger"
            variant="light"
            isDisabled={verses.length < 2}
            onPress={() => replace(verses.toSpliced(index, 1))}
          >
            删除
          </Button>
          {current.review && (
            <Button
              size="sm"
              color="success"
              variant="light"
              onPress={() => replace(verses.with(index, { ...current, review: false }))}
            >
              已核对
            </Button>
          )}
        </div>
      </div>
      <p className="text-default-500 text-xs">点时间定位，点文字校对。拆分时将视频停在后半句开头，可直接确定新时间。</p>
    </div>
  );
}
