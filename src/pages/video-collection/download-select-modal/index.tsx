import { useEffect, useRef, useState } from "react";
import { useParams } from "react-router";

import {
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Checkbox,
  addToast,
  Spinner,
} from "@heroui/react";
import clx from "classnames";

import type { CollectionType } from "@/common/constants/collection";

import Image from "@/components/image";
import ScrollContainer from "@/components/scroll-container";

import { loadDownloadMedia } from "./load-media";

interface DownloadSelectModalProps {
  type: CollectionType;
  outputFileType: MediaDownloadOutputFileType;
  seriesMid?: number;
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

const DownloadSelection = ({
  id,
  type,
  outputFileType,
  seriesMid,
  onOpenChange,
}: DownloadSelectModalProps & { id: string }) => {
  const [list, setList] = useState<Awaited<ReturnType<typeof loadDownloadMedia>>>([]);
  const [selectedIds, setSelectedIds] = useState(() => new Set<number>());
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setLoading(true);
    setFailed(false);
    void loadDownloadMedia({ type, id, outputFileType, seriesMid }, signal)
      .then(items => {
        if (signal.aborted) return;
        setList(items);
        setSelectedIds(new Set(items.map((_, index) => index)));
      })
      .catch(() => {
        if (!signal.aborted) setFailed(true);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, type, outputFileType, seriesMid, attempt]);

  const handleDownload = async () => {
    if (loading || failed || submitting || !selectedIds.size) return;
    const signal = request.current?.signal;
    const tasks = list.filter((_, index) => selectedIds.has(index)).map(item => ({ ...item, outputFileType }));
    setSubmitting(true);
    try {
      await window.electron.addMediaDownloadTaskList(tasks);
      if (signal?.aborted) return;
      onOpenChange(false);
      addToast({ title: "下载任务已添加", color: "success" });
    } catch {
      if (!signal?.aborted) addToast({ title: "添加任务失败，请重试", color: "danger" });
    } finally {
      if (!signal?.aborted) setSubmitting(false);
    }
  };

  return (
    <Modal radius="md" disableAnimation scrollBehavior="inside" isOpen onOpenChange={onOpenChange}>
      <ModalContent>
        <ModalHeader>选择要下载的{outputFileType === "audio" ? "音频" : "视频"}</ModalHeader>
        <ModalBody className="px-0">
          {loading ? (
            <Spinner label="正在加载下载列表..." className="py-8" />
          ) : failed ? (
            <div className="flex items-center justify-center gap-2 py-8">
              加载失败
              <Button size="sm" variant="flat" onPress={() => setAttempt(value => value + 1)}>
                重试
              </Button>
            </div>
          ) : !list.length ? (
            <div className="py-8 text-center">暂无可下载的内容</div>
          ) : (
            <ScrollContainer className="px-4">
              {list.map((item, index) => {
                const isSelected = selectedIds.has(index);
                return (
                  <Checkbox
                    key={index}
                    aria-label={item.title}
                    color="primary"
                    disableAnimation
                    isSelected={isSelected}
                    isDisabled={submitting}
                    onValueChange={checked => {
                      setSelectedIds(prev => {
                        const next = new Set(prev);
                        if (checked) next.add(index);
                        else next.delete(index);
                        return next;
                      });
                    }}
                    classNames={{
                      base: clx(
                        "rounded-medium hover:bg-content2 border-content2 m-0 flex w-full max-w-full flex-row-reverse items-center justify-between gap-2 border-1 px-4 py-2 not-last:mb-2",
                        { "border-primary": isSelected },
                      ),
                      label: "flex min-w-0 flex-1 items-center",
                    }}
                  >
                    <Image
                      radius="md"
                      src={item.cover}
                      alt={item.title}
                      className="h-12 w-12 flex-none"
                      params="672w_378h_1c.avif"
                    />
                    <span className="ml-2 min-w-0 flex-1 truncate">{item.title}</span>
                  </Checkbox>
                );
              })}
            </ScrollContainer>
          )}
        </ModalBody>
        <ModalFooter>
          <Checkbox
            color="primary"
            disableAnimation
            isDisabled={loading || failed || submitting || !list.length}
            isSelected={list.length > 0 && selectedIds.size === list.length}
            onValueChange={checked => {
              setSelectedIds(checked ? new Set(list.map((_, index) => index)) : new Set());
            }}
            className="mr-2"
          >
            全选
          </Checkbox>
          <Button
            color="primary"
            isLoading={submitting}
            isDisabled={loading || failed || !selectedIds.size}
            onPress={handleDownload}
          >
            下载
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
};

const DownloadSelectModal = (props: DownloadSelectModalProps) => {
  const { id = "" } = useParams();
  if (!props.isOpen) return null;
  const key = `${props.type}:${id}:${props.seriesMid}:${props.outputFileType}`;
  return <DownloadSelection key={key} {...props} id={id} />;
};

export default DownloadSelectModal;
