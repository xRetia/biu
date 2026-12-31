import { useMemo, useState } from "react";

import { addToast, Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress } from "@heroui/react";

import { parseLrcToLines } from "../get-lyrics";
import { clockLabel } from "./editor";
import { closeListLyrics, useListLyrics } from "./from-list";
import { undoVideoLyrics, useVideoTask } from "./one-click";

const sourceLabels = { caption: "原视频字幕", visual: "原视频画面识别", local: "本地视频识别" };

export default function ListLyricsResult() {
  const request = useListLyrics(s => s.request);
  const pending = useVideoTask(s => s.pending);
  const last = useVideoTask(s => s.last);
  const [busy, setBusy] = useState<"undo" | "export">();
  const result = request?.result;
  // 时间校准可能保留逐字歌词，预览使用和播放器、导出文件相同的最终版本。
  const lines = useMemo(() => parseLrcToLines(result?.text), [result?.text]);
  const translations = useMemo(
    () => new Map(parseLrcToLines(result?.translated).map(line => [line.time, line.text])),
    [result?.translated],
  );
  if (!request || request.hidden) return null;
  const { id, title, part } = request;
  const progress = pending?.abort === request.job ? pending : undefined;

  async function exportLyrics() {
    if (!result || busy || !window.electron.saveTextFile) return;
    setBusy("export");
    try {
      const name = [title, part]
        .filter(Boolean)
        .join(" - ")
        .replace(/[\p{Cc}\\/:*?"<>|]/gu, "_")
        .slice(0, 110);
      const path = await window.electron.saveTextFile(name + ".lrc", result.text);
      if (path) addToast({ title: "LRC 已导出", color: "success" });
    } catch {
      addToast({ title: "歌词导出失败，请重试", color: "danger" });
    } finally {
      setBusy(undefined);
    }
  }

  async function undo() {
    if (!result || busy || useVideoTask.getState().last !== result) return;
    setBusy("undo");
    try {
      await undoVideoLyrics(result.key);
      if (useVideoTask.getState().last !== result) closeListLyrics(id);
    } finally {
      setBusy(undefined);
    }
  }

  return (
    <Modal
      isOpen
      onOpenChange={open => !open && closeListLyrics(id)}
      size="xl"
      radius="md"
      scrollBehavior="inside"
      disableAnimation
    >
      <ModalContent>
        <ModalHeader className="flex flex-col gap-1 pr-10">
          <span className="text-default-500 text-sm font-normal">
            {result ? sourceLabels[result.method] + " · " + lines.length + " 句" : "提取歌词"}
          </span>
          <span className="line-clamp-2 break-words">{title}</span>
          {part && <span className="text-default-500 truncate text-sm font-normal">{part}</span>}
        </ModalHeader>
        <ModalBody>
          {result ? (
            <ol className="flex flex-col gap-3 text-sm leading-6 select-text">
              {lines.map((line, index) => (
                <li key={index} className="flex gap-4">
                  <span className="text-default-500 shrink-0 font-mono text-xs leading-6">{clockLabel(line.time)}</span>
                  <div className="min-w-0 break-words">
                    <p>{line.text}</p>
                    {translations.has(line.time) && (
                      <p className="text-default-500 text-sm">{translations.get(line.time)}</p>
                    )}
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <Progress
              label={progress?.label || "读取原视频信息"}
              isIndeterminate={!progress?.fraction}
              showValueLabel={!!progress?.fraction}
              value={Math.round((progress?.fraction ?? 0) * 100)}
            />
          )}
        </ModalBody>
        <ModalFooter className="flex-wrap gap-2">
          {result ? (
            <>
              {last === result && (
                <Button
                  variant="light"
                  className="mr-auto"
                  isDisabled={!!busy || !!pending}
                  isLoading={busy === "undo"}
                  onPress={undo}
                >
                  撤销提取
                </Button>
              )}
              <Button
                variant="flat"
                isDisabled={!!busy || !window.electron.saveTextFile}
                isLoading={busy === "export"}
                onPress={exportLyrics}
              >
                {translations.size ? "导出原文 LRC" : "导出 LRC"}
              </Button>
              <Button color="primary" onPress={() => closeListLyrics(id)}>
                关闭
              </Button>
            </>
          ) : (
            <>
              <Button variant="light" isDisabled={progress?.committing} onPress={() => closeListLyrics(id, true)}>
                取消提取
              </Button>
              <Button color="primary" onPress={() => closeListLyrics(id)}>
                后台继续
              </Button>
            </>
          )}
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
