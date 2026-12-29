import { Button, Spinner, Tooltip } from "@heroui/react";

import { useExternalImportStatusStore } from "@/store/external-import-status";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";

interface Props {
  taskKey: string;
}

/** 收藏夹/歌单详情页「播放全部」一排的导入进度按钮：仅在后台导入进行中显示 */
const ExternalImportStatusButton = ({ taskKey }: Props) => {
  const open = useExternalImportStatusStore(state => state.open);
  const task = useExternalPlaylistImportStore(state => state.tasks[taskKey]);

  if (!task || task.status !== "searching") return null;

  const favProgress = task.favProgress;
  const isFavWriting = Boolean(favProgress && favProgress.total > 0 && favProgress.done < favProgress.total);
  const progress = isFavWriting && favProgress ? favProgress : task.progress;

  return (
    <Tooltip
      closeDelay={150}
      content="查看导入状态"
      classNames={{ base: "pointer-events-none", content: "pointer-events-none" }}
    >
      <Button
        size="md"
        variant="flat"
        startContent={<Spinner size="sm" color="primary" className="scale-75" />}
        onPress={() => open(taskKey)}
      >
        导入中 {progress.done}/{progress.total}
      </Button>
    </Tooltip>
  );
};

export default ExternalImportStatusButton;
