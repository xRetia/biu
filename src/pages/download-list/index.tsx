import { useEffect, useState } from "react";

import { addToast, Button, Chip, Tab, Tabs } from "@heroui/react";
import { RiDeleteBinLine, RiExternalLinkLine, RiFolderLine } from "@remixicon/react";
import { filesize } from "filesize";

import { formatMillisecond } from "@/common/utils/time";
import { openBiliVideoLink } from "@/common/utils/url";
import Empty from "@/components/empty";
import Image from "@/components/image";
import ScrollContainer from "@/components/scroll-container";
import { useModalStore } from "@/store/modal";
import { useSettings } from "@/store/settings";

import DownloadActions from "./actions";
import DownloadProgress from "./progress";

const gridCols = "grid-cols-[1fr_200px_110px_150px_120px]";
const scopeNames = { all: "全部", audio: "音频", video: "视频" };

const DownloadList = () => {
  const downloadPath = useSettings(s => s.downloadPath);
  const onOpenConfirmModal = useModalStore(s => s.onOpenConfirmModal);
  const [downloadList, setDownloadList] = useState<MediaDownloadTask[]>([]);
  const [fileType, setFileType] = useState<DownloadScope>("all");

  useEffect(() => {
    const initList = async () => {
      const list = await window.electron.getMediaDownloadTaskList();
      if (list.length) {
        setDownloadList(list);
      }
    };

    initList();

    const removeListener = window.electron.syncMediaDownloadTaskList(payload => {
      if (payload?.type === "full") {
        setDownloadList(payload.data as MediaDownloadTask[]);
      } else if (payload?.type === "update") {
        setDownloadList(prev => {
          const updateTasks = payload.data;
          return prev.map(item => {
            const updateTask = updateTasks.find(t => t.id === item.id);
            return updateTask ? { ...item, ...updateTask } : item;
          });
        });
      }
    });

    return () => {
      removeListener();
    };
  }, []);

  const openDownloadDir = async () => {
    await window.electron.openDirectory(downloadPath);
  };

  const getFileQuality = (item: MediaDownloadTask) => {
    if (item.outputFileType === "video") {
      return item.videoResolution
        ? `${item.videoResolution}${item.videoFrameRate ? `@${item.videoFrameRate}` : ""}`
        : "";
    }

    if (item.audioCodecs === "flac") {
      return "flac";
    }

    if (item.audioCodecs?.includes("ec-3")) {
      return "杜比音频";
    }

    if (item.audioBandwidth) {
      return `${Math.round(item.audioBandwidth / 1000)} kbps`;
    }

    return "";
  };

  const filteredList = downloadList.filter(item => fileType === "all" || item.outputFileType === fileType);
  const completedIds = filteredList.filter(item => item.status === "completed").map(item => item.id);
  const unfinishedCount = filteredList.length - completedIds.length;

  const confirmClear = (mode: ClearDownloads["mode"]) => {
    const clearAll = mode === "all";
    const count = clearAll ? downloadList.length : completedIds.length;
    const request: ClearDownloads = clearAll
      ? { mode: "all", statuses: Object.fromEntries(downloadList.map(item => [item.id, item.status])) }
      : { mode: "completed", scope: fileType, ids: completedIds };
    onOpenConfirmModal({
      title: clearAll ? "清空全部下载任务？" : `清空“${scopeNames[fileType]}”中的已完成记录？`,
      description: clearAll
        ? `将清空音频和视频共 ${count} 条记录，其中 ${unfinishedCount} 个未完成任务将被取消，进度无法恢复。已下载的文件会保留。`
        : `将清空 ${count} 条已完成记录，保留已下载的文件及所有未完成任务。`,
      type: clearAll ? "danger" : "warning",
      confirmText: clearAll ? "取消任务并清空" : "清空记录",
      onConfirm: async () => {
        try {
          const removed = await window.electron.clearMediaDownloadTaskList(request);
          if (removed !== count) {
            addToast({ title: `已清空 ${removed} 条记录，跳过已变化的任务`, color: "warning" });
          }
          return true;
        } catch {
          addToast({ title: "清空失败，请重试", color: "danger" });
          return false;
        }
      },
    });
  };

  return (
    <ScrollContainer enableBackToTop className="h-full w-full px-4">
      <div className="mb-2">
        <div className="mb-2 flex items-center justify-between">
          <h1>下载记录</h1>
          <Button variant="flat" size="sm" startContent={<RiFolderLine size={18} />} onPress={openDownloadDir}>
            {downloadPath}
          </Button>
        </div>
        <div className="flex items-center justify-between">
          <Tabs
            variant="solid"
            radius="md"
            classNames={{
              tabList: "bg-default-200/80 dark:bg-default-100/10 shadow-xs",
              cursor: "rounded-medium",
            }}
            selectedKey={fileType}
            onSelectionChange={v => {
              setFileType(v as DownloadScope);
            }}
          >
            <Tab key="all" title="全部" />
            <Tab key="audio" title="音频" />
            <Tab key="video" title="视频" />
          </Tabs>
          <div className="flex items-center gap-2">
            {completedIds.length > 0 && (
              <Button
                variant="flat"
                size="sm"
                startContent={<RiDeleteBinLine size={16} />}
                onPress={() => confirmClear("completed")}
              >
                清空已完成记录
              </Button>
            )}
            {fileType === "all" && unfinishedCount > 0 && (
              <Button variant="light" size="sm" color="danger" onPress={() => confirmClear("all")}>
                清空全部任务
              </Button>
            )}
          </div>
        </div>
      </div>

      <div className="w-full">
        <div
          className={`text-default-500 border-default-100 grid h-10 w-full items-center gap-4 border-b px-2 text-sm ${gridCols}`}
        >
          <div className="text-left">文件</div>
          <div className="text-center">状态</div>
          <div className="text-center">大小</div>
          <div className="text-center">下载时间</div>
          <div className="text-center">操作</div>
        </div>

        {filteredList.length === 0 ? (
          <Empty />
        ) : (
          filteredList.map(item => {
            const quality = getFileQuality(item);

            return (
              <div
                key={item.id}
                className={`hover:bg-content1 grid w-full items-center gap-4 px-2 py-2 transition-colors ${gridCols}`}
              >
                <div className="flex min-w-0 items-center space-x-2">
                  <Image radius="md" src={item.cover} width={48} height={48} className="mr-2 flex-none object-cover" />
                  <div className="flex min-w-0 flex-1 flex-col items-start space-y-1 overflow-hidden">
                    <div
                      className="group flex max-w-full min-w-0 cursor-pointer items-center space-x-1 hover:underline"
                      onClick={() =>
                        openBiliVideoLink({
                          type: item.sid ? "audio" : "mv",
                          bvid: item.bvid,
                          sid: item.sid,
                        })
                      }
                    >
                      <span className="min-w-0 flex-auto truncate">{item.title}</span>
                      <RiExternalLinkLine className="w-0 flex-none group-hover:w-[16px]" />
                    </div>
                    {Boolean(quality) && (
                      <Chip size="sm" radius="sm" variant="flat">
                        {quality}
                      </Chip>
                    )}
                  </div>
                </div>
                <DownloadProgress data={item} />
                <div className="text-foreground-500 text-center text-sm">
                  {item.totalBytes ? filesize(item.totalBytes) : "-"}
                </div>
                <div className="text-foreground-500 text-center text-xs">
                  {item.createdTime ? formatMillisecond(item.createdTime) : "-"}
                </div>
                <div className="flex items-center justify-center">
                  <DownloadActions data={item} />
                </div>
              </div>
            );
          })
        )}
      </div>
    </ScrollContainer>
  );
};

export default DownloadList;
