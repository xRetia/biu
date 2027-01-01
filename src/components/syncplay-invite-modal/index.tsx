import { useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, addToast } from "@heroui/react";
import { RiGroupLine } from "@remixicon/react";

import { joinSyncplayRoomFromInvite, waitForSyncplayJoin } from "@/common/utils/syncplay-controller";
import { useModalStore } from "@/store/modal";

const SyncplayInviteModal = () => {
  const invite = useModalStore(s => s.syncplayInvitePrompt);
  const [joining, setJoining] = useState(false);

  const handleClose = () => {
    if (joining) return;
    useModalStore.getState().clearSyncplayInvitePrompt();
  };

  const handleJoin = async () => {
    if (!invite || joining) return;
    setJoining(true);
    try {
      await joinSyncplayRoomFromInvite(invite);
      await waitForSyncplayJoin();
      const store = useModalStore.getState();
      store.clearSyncplayInvitePrompt();
      store.openSyncplayModal();
      addToast({ title: `已加入房间「${invite.room}」`, color: "success" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      addToast({ title: message || "加入房间失败", color: "danger" });
      // 加入失败时打开一起听弹窗并预填，方便修改服务器或昵称后重试
      const store = useModalStore.getState();
      store.clearSyncplayInvitePrompt();
      store.openSyncplayInvite(invite);
    } finally {
      setJoining(false);
    }
  };

  return (
    <Modal
      radius="md"
      size="md"
      isOpen={Boolean(invite)}
      onOpenChange={open => {
        if (!open) handleClose();
      }}
      disableAnimation
      isDismissable={!joining}
    >
      <ModalContent>
        {invite ? (
          <>
            <ModalHeader className="py-3">收到一起听房间邀请</ModalHeader>
            <ModalBody className="space-y-4">
              <div className="bg-default-100/60 flex items-center gap-3 rounded-md p-3">
                <div className="bg-default-200 flex size-10 shrink-0 items-center justify-center rounded-full">
                  <RiGroupLine size={20} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{invite.room}</div>
                  <div className="text-foreground-400 truncate text-xs">
                    {invite.host}:{invite.port}
                    {invite.password ? " · 密码房" : ""}
                  </div>
                </div>
              </div>
              <p className="text-foreground-500 text-sm leading-relaxed">
                好友邀请你加入一起听房间。加入后播放列表会跟随房主，一起同步听歌。
              </p>
            </ModalBody>
            <ModalFooter>
              <Button variant="light" onPress={handleClose} isDisabled={joining}>
                取消
              </Button>
              <Button color="primary" onPress={handleJoin} isLoading={joining} startContent={<RiGroupLine size={16} />}>
                加入房间
              </Button>
            </ModalFooter>
          </>
        ) : null}
      </ModalContent>
    </Modal>
  );
};

export default SyncplayInviteModal;
