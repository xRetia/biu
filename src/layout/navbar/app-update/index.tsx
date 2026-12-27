import { Chip, Tooltip } from "@heroui/react";

import { useAppUpdateStore } from "@/store/app-update";
import { useModalStore } from "@/store/modal";

const AppUpdateNotify = () => {
  const isUpdateAvailable = useAppUpdateStore(s => s.isUpdateAvailable);
  const onOpenReleaseNoteModal = useModalStore(s => s.onOpenReleaseNoteModal);

  if (!isUpdateAvailable) return null;

  return (
    <Tooltip
      closeDelay={150}
      content="有新版本更新"
      placement="bottom"
      classNames={{ base: "pointer-events-none", content: "pointer-events-none" }}
    >
      <Chip variant="dot" size="sm" color="success" className="cursor-pointer" onClick={onOpenReleaseNoteModal}>
        New
      </Chip>
    </Tooltip>
  );
};

export default AppUpdateNotify;
