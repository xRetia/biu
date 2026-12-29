import { useEffect, useRef } from "react";

import { Button, Chip, Modal, ModalBody, ModalContent, ModalHeader, addToast } from "@heroui/react";

import type { MatchResultItem } from "@/service/external-playlist-match";

import ExternalImportResultTable, { type ExternalMatchRow } from "@/components/external-import-result-table";
import { stopExternalPlaylistBackgroundSearch } from "@/service/external-playlist-background";
import { useExternalImportStatusStore } from "@/store/external-import-status";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";

const toRowResult = (match?: MatchResultItem) =>
  match
    ? { videoTitle: match.biliTitle, author: match.biliAuthor || undefined, sourceLabel: match.sourceLabel }
    : undefined;

const ExternalImportStatusModal = () => {
  const taskKey = useExternalImportStatusStore(state => state.taskKey);
  const close = useExternalImportStatusStore(state => state.close);
  const task = useExternalPlaylistImportStore(state => (taskKey ? state.tasks[taskKey] : undefined));
  // 只订阅任务状态串，避免后台进度频繁更新时重渲染本组件
  const tasksStatus = useExternalPlaylistImportStore(state =>
    Object.entries(state.tasks)
      .map(([key, item]) => `${key}\u0001${item.status}`)
      .join("\u0002"),
  );
  const prevStatusRef = useRef<Record<string, string> | null>(null);

  // 后台导入从 searching 变为 done 且用户尚未查看结果时自动弹出
  useEffect(() => {
    const current: Record<string, string> = {};
    if (tasksStatus) {
      for (const entry of tasksStatus.split("\u0002")) {
        const [key, status] = entry.split("\u0001");
        current[key] = status;
      }
    }
    const prev = prevStatusRef.current;
    prevStatusRef.current = current;
    if (!prev) return;
    for (const [key, status] of Object.entries(current)) {
      if (status !== "done" || prev[key] !== "searching") continue;
      const finishedTask = useExternalPlaylistImportStore.getState().tasks[key];
      if (finishedTask && !finishedTask.resultSeen) {
        useExternalImportStatusStore.getState().open(key);
      }
    }
  }, [tasksStatus]);

  const handleOpenChange = (open: boolean) => {
    if (open) return;
    if (taskKey && task?.status === "done") {
      useExternalPlaylistImportStore.getState().markResultSeen(taskKey);
    }
    close();
  };

  const handleStop = () => {
    if (!taskKey) return;
    stopExternalPlaylistBackgroundSearch(taskKey);
    addToast({ title: "已停止导入" });
  };

  const targetLabel = task?.target === "bbplayer" ? "歌单" : "收藏夹";
  const favProgress = task?.favProgress;
  const isFavWriting = Boolean(
    task?.status === "searching" && favProgress && favProgress.total > 0 && favProgress.done < favProgress.total,
  );

  const rows: ExternalMatchRow[] = task
    ? task.records.map((record, index): ExternalMatchRow => {
        const base = {
          key: `${record.song.sourceId ?? ""}-${record.song.title}-${record.song.artist}-${index}`,
          title: record.song.title,
          artist: record.song.artist,
        };
        if (record.removed) {
          return { ...base, state: "removed", reason: "已移除，未导入" };
        }
        if (record.status === "matched") {
          const result = toRowResult(record.match);
          if (record.favFailed) {
            return { ...base, state: "problem", reason: `加入${targetLabel}失败`, result };
          }
          if (record.favPending) {
            if (task.status === "searching") {
              return { ...base, state: "waiting", reason: "等待写入", result };
            }
            if (task.cancelled) {
              return { ...base, state: "problem", reason: "未写入（已停止导入）", result };
            }
            return { ...base, state: "waiting", reason: "等待写入", result };
          }
          return { ...base, state: "success", result };
        }
        if (record.status === "pending") {
          return { ...base, state: "waiting", reason: "搜索中" };
        }
        if (record.match?.searchFailed) {
          return { ...base, state: "problem", reason: task.cancelled ? "已停止导入" : "搜索请求失败" };
        }
        return { ...base, state: "problem", reason: "未匹配到可信结果" };
      })
    : [];

  const renderStatusChip = () => {
    if (!task) return null;
    if (task.cancelled) {
      return (
        <Chip size="sm" variant="flat" color="default">
          已停止
        </Chip>
      );
    }
    if (task.status === "searching") {
      return null;
    }
    return (
      <Chip size="sm" variant="flat" color="success">
        已完成
      </Chip>
    );
  };

  const progress = isFavWriting && favProgress ? favProgress : task?.progress;

  return (
    <Modal
      radius="md"
      size="lg"
      scrollBehavior="inside"
      isOpen={Boolean(taskKey && task)}
      onOpenChange={handleOpenChange}
      disableAnimation
    >
      <ModalContent>
        {task ? (
          <>
            <ModalHeader className="py-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate">{task.title}</span>
                {renderStatusChip()}
              </div>
            </ModalHeader>
            <ModalBody className="min-h-0 space-y-3 pb-6">
              {task.status === "searching" && progress ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground-400 text-sm">
                    {isFavWriting
                      ? `正在导入 ${progress.done}/${progress.total}`
                      : `搜索 ${progress.done}/${progress.total}`}
                  </span>
                  <Button size="sm" color="danger" variant="solid" onPress={handleStop}>
                    停止导入
                  </Button>
                </div>
              ) : null}
              <ExternalImportResultTable rows={rows} />
              {task.status === "done" ? (
                <div className="text-foreground-400 text-xs">{`导入详情（含试听）可在${targetLabel}右键菜单打开`}</div>
              ) : null}
            </ModalBody>
          </>
        ) : null}
      </ModalContent>
    </Modal>
  );
};

export default ExternalImportStatusModal;
