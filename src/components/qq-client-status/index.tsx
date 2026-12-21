import { useEffect, useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, Progress } from "@heroui/react";

interface QqClientStatusPayload {
  status: string;
  percent?: number;
  downloaded?: number;
  total?: number;
  message?: string;
}

const formatSize = (bytes?: number) => {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

const QqClientStatus = () => {
  const [status, setStatus] = useState<QqClientStatusPayload | null>(null);

  useEffect(() => {
    const api = window.electron;
    if (!api?.onQqClientStatus) return;
    return api.onQqClientStatus(payload => {
      if (payload.status === "opened") {
        setStatus(null);
        return;
      }
      setStatus(payload);
    });
  }, []);

  if (!status) return null;

  const isDownloading = status.status === "downloading";
  const isInstalling = status.status === "installing";
  const isError = status.status === "error";
  const isInstalled = status.status === "installed";

  const title = isDownloading
    ? "正在下载 QQ 客户端"
    : isInstalling
      ? "正在安装 QQ 客户端"
      : isError
        ? "下载 QQ 客户端失败"
        : "QQ 客户端安装包已启动";

  return (
    <Modal
      radius="md"
      size="sm"
      isOpen
      onOpenChange={() => !isDownloading && !isInstalling && setStatus(null)}
      disableAnimation
    >
      <ModalContent>
        <ModalHeader className="py-3">{title}</ModalHeader>
        <ModalBody className="space-y-3">
          {isDownloading ? (
            <>
              <Progress aria-label="QQ 客户端下载进度" value={status.percent ?? 0} color="primary" className="w-full" />
              <div className="text-foreground-500 flex justify-between text-xs">
                <span>
                  {formatSize(status.downloaded)} / {formatSize(status.total)}
                </span>
                <span>{(status.percent ?? 0).toFixed(1)}%</span>
              </div>
              <p className="text-foreground-400 text-xs">未检测到 QQ 客户端，正在自动下载官方安装包</p>
            </>
          ) : null}
          {isInstalling ? (
            <p className="text-foreground-500 text-sm">安装程序已启动，完成安装后会自动打开 QQ 并跳转群聊。</p>
          ) : null}
          {status.message ? <p className="text-foreground-500 text-sm">{status.message}</p> : null}
          {isError ? <p className="text-danger text-sm">{status.message}</p> : null}
          {isInstalled ? <p className="text-foreground-500 text-sm">{status.message}</p> : null}
        </ModalBody>
        {!isDownloading && !isInstalling ? (
          <ModalFooter>
            <Button variant="flat" onPress={() => setStatus(null)}>
              关闭
            </Button>
          </ModalFooter>
        ) : null}
      </ModalContent>
    </Modal>
  );
};

export default QqClientStatus;
