import { useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, addToast } from "@heroui/react";
import { RiExternalLinkLine, RiFileCopyLine, RiGroupLine, RiLink } from "@remixicon/react";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  host: string;
  port: number;
  room: string;
  password?: string;
  /** 服务器生成的网页分享链接 */
  shareLink?: string;
  /** 服务器生成的客户端深链 */
  shareDeepLink?: string;
}

const ShareRoomModal = ({ isOpen, onOpenChange, host, port, room, password, shareLink, shareDeepLink }: Props) => {
  const [copying, setCopying] = useState(false);
  const [copyingDeep, setCopyingDeep] = useState(false);

  const displayHost = host.trim();
  const displayRoom = room.trim();
  const link = shareLink?.trim() || "";
  const deepLink = shareDeepLink?.trim() || "";
  const hasLink = Boolean(link);
  const hasDeep = Boolean(deepLink);

  const copyText = async (text: string, successTitle: string, setBusy: (busy: boolean) => void) => {
    if (!text) return;
    setBusy(true);
    try {
      await navigator.clipboard.writeText(text);
      addToast({ title: successTitle, color: "success" });
    } catch {
      addToast({ title: "复制失败，请手动复制链接", color: "danger" });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal radius="md" size="md" isOpen={isOpen} onOpenChange={onOpenChange} disableAnimation>
      <ModalContent>
        <ModalHeader className="py-3">分享一起听房间</ModalHeader>
        <ModalBody className="space-y-4">
          <div className="bg-default-100/60 flex items-center gap-3 rounded-md p-3">
            <div className="bg-default-200 flex size-10 shrink-0 items-center justify-center rounded-full">
              <RiGroupLine size={20} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{displayRoom || "未命名房间"}</div>
              <div className="text-foreground-400 truncate text-xs">
                {/^wss?:\/\//i.test(displayHost) ? displayHost : `${displayHost}:${port}`}
                {password ? " · 密码房" : ""}
              </div>
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-foreground-500 text-xs">分享链接（由服务器生成，房间无人后自动失效）</p>
            <div className="flex items-center gap-2">
              <code className="bg-default-100 dark:bg-default-50 rounded-small min-w-0 flex-1 truncate px-3 py-2 text-xs select-text">
                {link || "服务器未提供分享链接"}
              </code>
              <Button
                size="sm"
                variant="flat"
                isIconOnly
                isLoading={copying}
                onPress={() => void copyText(link, "房间分享链接已复制", setCopying)}
                aria-label="复制分享链接"
                isDisabled={!hasLink}
              >
                <RiFileCopyLine size={16} />
              </Button>
            </div>
          </div>

          <div className="space-y-1.5">
            <p className="text-foreground-500 text-xs">房间深链（已安装 Biu 时直接唤起并填入房间）</p>
            <div className="flex items-center gap-2">
              <code className="bg-default-100 dark:bg-default-50 rounded-small min-w-0 flex-1 truncate px-3 py-2 text-xs select-text">
                {deepLink || "服务器未提供房间深链"}
              </code>
              <Button
                size="sm"
                variant="flat"
                isIconOnly
                isLoading={copyingDeep}
                onPress={() => void copyText(deepLink, "房间深链已复制", setCopyingDeep)}
                aria-label="复制房间深链"
                isDisabled={!hasDeep}
              >
                <RiFileCopyLine size={16} />
              </Button>
            </div>
          </div>

          <p className="text-foreground-400 flex items-start gap-1.5 text-xs leading-relaxed">
            <RiLink size={14} className="mt-0.5 shrink-0" />
            <span>
              对方打开链接后会唤起 Biu
              客户端并自动填入服务器、端口和房间名，确认后即可加入；未安装客户端时分享页会跳转到下载页面。分享链接由服务器生成，房间无人一段时间后会失效并提示房间不存在。
            </span>
          </p>

          <div className="grid grid-cols-2 gap-2">
            <Button
              size="sm"
              color="primary"
              variant="flat"
              startContent={<RiFileCopyLine size={16} />}
              onPress={() => void copyText(link, "房间分享链接已复制", setCopying)}
              isDisabled={!hasLink}
            >
              复制分享链接
            </Button>
            <Button
              size="sm"
              variant="flat"
              startContent={<RiExternalLinkLine size={16} />}
              onPress={() => link && void window.electron.openExternal(link)}
              isDisabled={!hasLink}
            >
              在浏览器打开
            </Button>
            <Button
              size="sm"
              variant="flat"
              startContent={<RiLink size={16} />}
              onPress={() => void copyText(deepLink, "房间深链已复制", setCopyingDeep)}
              isDisabled={!hasDeep}
            >
              复制房间深链
            </Button>
          </div>
        </ModalBody>
        <ModalFooter>
          <Button variant="light" onPress={() => onOpenChange(false)}>
            关闭
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

export default ShareRoomModal;
