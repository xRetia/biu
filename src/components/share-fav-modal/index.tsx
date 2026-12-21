import { useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, addToast } from "@heroui/react";
import { RiChatSmile2Line, RiExternalLinkLine, RiFileCopyLine, RiLink, RiShareLine } from "@remixicon/react";

import { buildQqShareUrl, openQqGroup, parseQqGroupTarget } from "@/common/utils/qq";
import Image from "@/components/image";
import { useSettings } from "@/store/settings";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  title?: string;
  /** Biu 分享页链接：打开后唤起客户端自动收藏，未安装时跳转下载页 */
  shareLink: string;
  /** B 站收藏夹或 BBPlayer 歌单原始链接 */
  rawLink?: string;
  description?: string;
  cover?: string;
  sourceLabel?: string;
}

const ShareFavModal = ({ isOpen, onOpenChange, title, shareLink, rawLink, description, cover, sourceLabel }: Props) => {
  const [copying, setCopying] = useState(false);
  const [copyingRaw, setCopyingRaw] = useState(false);
  const qqGroup = useSettings(state => state.qqGroup);
  const qqGroupTarget = parseQqGroupTarget(qqGroup);

  const copyText = async (text: string, successTitle: string) => {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      addToast({ title: successTitle, color: "success" });
      return true;
    } catch {
      addToast({ title: "复制失败，请手动复制链接", color: "danger" });
      return false;
    }
  };

  const handleCopy = async () => {
    if (!shareLink) return;
    setCopying(true);
    try {
      await copyText(shareLink, "分享链接已复制，对方打开后可自动添加收藏");
    } finally {
      setCopying(false);
    }
  };

  const handleCopyRaw = async () => {
    if (!rawLink) return;
    setCopyingRaw(true);
    try {
      await copyText(rawLink, "原始链接已复制");
    } finally {
      setCopyingRaw(false);
    }
  };

  const handleOpen = () => {
    if (shareLink) void window.electron.openExternal(shareLink);
  };

  const handleShareQq = () => {
    if (!shareLink) return;
    const shareUrl = buildQqShareUrl({
      url: shareLink,
      title: title || "Biu 收藏夹",
      description: description || "",
      image: cover || "",
    });
    void window.electron.openExternal(shareUrl);
  };

  const handleJoinQqGroup = async () => {
    const result = await openQqGroup(qqGroup);
    if (!result) {
      addToast({ title: "请先填写有效的 QQ 群号或加群链接", color: "warning" });
      return;
    }
    if (result.status === "downloading") {
      addToast({
        title: result.message || "未检测到 QQ 客户端，正在自动下载官方安装包",
        color: "primary",
      });
    }
  };

  const isPlaylist = sourceLabel === "BBPlayer 共享歌单";

  return (
    <Modal radius="md" size="md" isOpen={isOpen} onOpenChange={onOpenChange} disableAnimation>
      <ModalContent>
        <ModalHeader className="py-3">{isPlaylist ? "分享歌单" : "分享收藏夹"}</ModalHeader>
        <ModalBody className="space-y-4">
          <div className="bg-default-100/60 flex items-center gap-3 rounded-md p-3">
            {cover ? (
              <Image radius="md" src={cover} alt={title} width={72} height={54} params="672w_378h_1c.avif" />
            ) : null}
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{title || "未命名收藏夹"}</div>
              {sourceLabel ? <div className="text-foreground-400 text-xs">{sourceLabel}</div> : null}
              {description ? <div className="text-foreground-400 mt-1 line-clamp-2 text-xs">{description}</div> : null}
            </div>
          </div>

          <div className="flex items-center gap-2">
            <code className="bg-default-100 dark:bg-default-50 rounded-small min-w-0 flex-1 truncate px-3 py-2 text-xs">
              {shareLink}
            </code>
            <Button
              size="sm"
              variant="flat"
              isIconOnly
              isLoading={copying}
              onPress={handleCopy}
              aria-label="复制分享链接"
            >
              <RiFileCopyLine size={16} />
            </Button>
          </div>

          <p className="text-foreground-400 flex items-start gap-1.5 text-xs leading-relaxed">
            <RiLink size={14} className="mt-0.5 shrink-0" />
            <span>对方打开此链接后会直接唤起 Biu 客户端自动添加收藏；未安装客户端时会自动跳转到下载页面。</span>
          </p>

          <div className="grid grid-cols-2 gap-2">
            <Button
              size="sm"
              color="primary"
              variant="flat"
              startContent={<RiFileCopyLine size={16} />}
              onPress={handleCopy}
              isDisabled={!shareLink}
            >
              复制分享链接
            </Button>
            <Button
              size="sm"
              variant="flat"
              startContent={<RiExternalLinkLine size={16} />}
              onPress={handleOpen}
              isDisabled={!shareLink}
            >
              在浏览器打开
            </Button>
            <Button
              size="sm"
              variant="flat"
              startContent={<RiShareLine size={16} />}
              onPress={handleShareQq}
              isDisabled={!shareLink}
            >
              分享到 QQ
            </Button>
            {rawLink ? (
              <Button
                size="sm"
                variant="flat"
                startContent={<RiFileCopyLine size={16} />}
                isLoading={copyingRaw}
                onPress={handleCopyRaw}
              >
                复制原始链接
              </Button>
            ) : null}
            {qqGroupTarget ? (
              <Button
                size="sm"
                variant="flat"
                color="primary"
                startContent={<RiChatSmile2Line size={16} />}
                onPress={handleJoinQqGroup}
              >
                加入 QQ 群聊
              </Button>
            ) : null}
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

export default ShareFavModal;
