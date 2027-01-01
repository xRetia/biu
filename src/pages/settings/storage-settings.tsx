import { Fragment, useEffect, useMemo, useRef, useState } from "react";

import { Button, Checkbox, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, addToast } from "@heroui/react";
import { RiDeleteBinLine, RiHardDrive2Line } from "@remixicon/react";
import { filesize } from "filesize";
import { twMerge } from "tailwind-merge";

import {
  STORAGE_ITEMS,
  clearLocalStorageItems,
  isLocalStorageItem,
  measureLocalStorageItems,
  resetLoginState,
  type StorageItemId,
  type StorageItemMeta,
} from "@/common/utils/storage-items";
import { useModalStore } from "@/store/modal";
import { StoreNameMap } from "@shared/store";

import { SectionTitle } from "./setting-row";

const SUMMARY = "管理播放音频缓存、歌词缓存、假名注音词典、登录 Cookie 等本地数据";
const DEFAULT_SELECTED = STORAGE_ITEMS.filter(item => item.defaultSelected).map(item => item.id);

interface StorageItem extends StorageItemMeta {
  bytes: number;
}

export const StorageSettings = () => {
  const [storageInfo, setStorageInfo] = useState<AppStorageInfo | null>(null);
  const [localSizes, setLocalSizes] = useState<Partial<Record<StorageItemId, number>>>(() =>
    measureLocalStorageItems(),
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isClearing, setIsClearing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [isManageOpen, setIsManageOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<StorageItemId>>(() => new Set(DEFAULT_SELECTED));
  const requestSeqRef = useRef(0);
  const clearingRef = useRef(false);
  const onOpenConfirmModal = useModalStore(state => state.onOpenConfirmModal);

  useEffect(() => {
    let disposed = false;
    let firstLoad = true;

    const refresh = async () => {
      if (clearingRef.current) return;
      const getStorageInfo = window.electron?.getStorageInfo;
      if (!getStorageInfo) {
        if (firstLoad && !disposed) {
          setIsLoading(false);
          setLoadFailed(true);
        }
        return;
      }

      const seq = ++requestSeqRef.current;
      try {
        const info = await getStorageInfo();
        if (disposed || seq !== requestSeqRef.current) return;
        setStorageInfo(info);
        setLocalSizes(measureLocalStorageItems());
        setLoadFailed(false);
      } catch {
        if (firstLoad && !disposed && seq === requestSeqRef.current) setLoadFailed(true);
      } finally {
        if (firstLoad && !disposed) setIsLoading(false);
        firstLoad = false;
      }
    };

    void refresh();
    const handleFocus = () => void refresh();
    const timer = window.setInterval(() => void refresh(), 15_000);
    window.addEventListener("focus", handleFocus);

    return () => {
      disposed = true;
      window.clearInterval(timer);
      window.removeEventListener("focus", handleFocus);
    };
  }, []);

  const items = useMemo<StorageItem[]>(() => {
    const bytesById = new Map<string, number>();
    for (const item of storageInfo?.items ?? []) bytesById.set(item.id, item.bytes);
    for (const [id, bytes] of Object.entries(localSizes)) {
      if (bytes !== undefined) bytesById.set(id, bytes);
    }
    return STORAGE_ITEMS.map(meta => ({ ...meta, bytes: bytesById.get(meta.id) ?? 0 }));
  }, [storageInfo, localSizes]);

  const totalBytes = useMemo(() => items.reduce((sum, item) => sum + item.bytes, 0), [items]);
  const selectedBytes = useMemo(
    () => items.filter(item => selectedIds.has(item.id)).reduce((sum, item) => sum + item.bytes, 0),
    [items, selectedIds],
  );
  const firstIrreversibleIndex = items.findIndex(item => item.irreversible);

  const handleOpenManage = () => {
    setSelectedIds(new Set(DEFAULT_SELECTED));
    setLocalSizes(measureLocalStorageItems());
    setIsManageOpen(true);
  };

  const toggleItem = (id: StorageItemId) => {
    setSelectedIds(previous => {
      const next = new Set(previous);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const clearSelectedItems = async (selectedMetas: StorageItemMeta[]) => {
    if (isClearing) return;
    const selected = selectedMetas.map(item => item.id);
    if (selected.length === 0) return;

    const diskIds = selected.filter(id => !isLocalStorageItem(id));
    const localIds = selected.filter(isLocalStorageItem);
    const clearStorage = window.electron?.clearStorage;
    if (diskIds.length > 0 && !clearStorage) {
      addToast({ title: "当前版本不支持清理存储", color: "danger" });
      return;
    }

    const previousLocal = measureLocalStorageItems();
    clearingRef.current = true;
    requestSeqRef.current += 1;
    setIsClearing(true);
    try {
      const errors: string[] = [];
      let freedBytes = 0;
      let nextInfo = storageInfo;

      if (diskIds.length > 0 && clearStorage) {
        const result = await clearStorage(diskIds);
        nextInfo = result.info;
        freedBytes += result.freedBytes ?? 0;
        errors.push(...(result.errors ?? []));
        if (diskIds.includes("login")) {
          resetLoginState();
          await Promise.allSettled([
            window.electron?.clearStore?.(StoreNameMap.UserLoginInfo),
            window.electron?.clearStore?.(StoreNameMap.BBPAccount),
            window.electron?.clearStore?.(StoreNameMap.KugouAccount),
          ]);
        }
      }

      if (localIds.length > 0) {
        clearLocalStorageItems(localIds);
        const afterLocal = measureLocalStorageItems();
        for (const id of localIds) {
          freedBytes += Math.max(0, (previousLocal[id] ?? 0) - (afterLocal[id] ?? 0));
        }
      }

      if (nextInfo) setStorageInfo(nextInfo);
      setLocalSizes(measureLocalStorageItems());
      setLoadFailed(false);
      setIsLoading(false);
      addToast({
        title: errors.length > 0 ? "存储已部分清理" : "清理完成",
        description: [freedBytes > 0 ? `已释放 ${filesize(freedBytes)} 空间` : "没有可清理的数据", ...errors].join(
          "；",
        ),
        color: errors.length > 0 ? "warning" : "success",
      });
    } catch (error) {
      addToast({
        title: "清理失败",
        description: error instanceof Error ? error.message : String(error),
        color: "danger",
      });
    } finally {
      clearingRef.current = false;
      setIsClearing(false);
    }
  };

  const handleClearSelected = () => {
    if (isClearing) return;
    const selected = STORAGE_ITEMS.filter(item => selectedIds.has(item.id));
    if (selected.length === 0) return;
    const irreversibleNames = selected.filter(item => item.irreversible).map(item => item.name);
    if (irreversibleNames.length === 0) {
      void clearSelectedItems(selected);
      return;
    }
    // 选中内容包含清理后无法恢复的数据时，先进行二次确认再删除。
    onOpenConfirmModal({
      type: "danger",
      title: "确认清理无法恢复的数据？",
      description: `选中的「${irreversibleNames.join("」「")}」清理后无法恢复，确定继续清理吗？`,
      confirmText: "确认清理",
      cancelText: "取消",
      onConfirm: async () => {
        await clearSelectedItems(selected);
        return true;
      },
    });
  };

  const totalText = isLoading
    ? "正在计算占用…"
    : loadFailed || !storageInfo
      ? "占用未知"
      : `整体占用 ${filesize(totalBytes)}`;

  return (
    <section className="w-full space-y-4">
      <SectionTitle>存储占用</SectionTitle>
      <div className="flex w-full items-center justify-between gap-6">
        <div className="min-w-0 space-y-1">
          <div aria-live="polite" className="text-medium font-medium tabular-nums">
            {totalText}
          </div>
          <p className="text-sm text-zinc-500">{SUMMARY}</p>
        </div>
        <Button
          className="shrink-0"
          startContent={<RiHardDrive2Line size={16} />}
          variant="flat"
          isDisabled={isLoading || loadFailed || !storageInfo}
          onPress={handleOpenManage}
        >
          管理
        </Button>
      </div>

      <Modal
        disableAnimation
        isDismissable={!isClearing}
        radius="md"
        scrollBehavior="inside"
        size="lg"
        isOpen={isManageOpen}
        onOpenChange={setIsManageOpen}
      >
        <ModalContent>
          {onClose => (
            <>
              <ModalHeader className="py-3">存储管理</ModalHeader>
              <ModalBody className="gap-3">
                <p className="text-sm text-zinc-500">选择要清理的数据，清理后部分内容会在需要时重新获取或重新登录。</p>
                <p className="text-danger text-xs">标红的数据清理后无法恢复，请谨慎选择。</p>
                <div className="flex flex-col gap-1">
                  {items.map((item, index) => {
                    const checked = selectedIds.has(item.id);
                    return (
                      <Fragment key={item.id}>
                        {index === firstIrreversibleIndex && index > 0 && (
                          <div className="border-default-200 my-1 border-t" />
                        )}
                        <Checkbox
                          color={item.irreversible ? "danger" : "primary"}
                          isDisabled={isClearing}
                          isSelected={checked}
                          classNames={{
                            base: "m-0 w-full max-w-none gap-3 rounded-medium p-2 hover:bg-default-100",
                            wrapper: "mt-0.5",
                            label: "w-full",
                          }}
                          onValueChange={() => toggleItem(item.id)}
                        >
                          <div className="flex w-full items-start justify-between gap-4">
                            <div className="min-w-0 space-y-0.5">
                              <div className={twMerge("text-sm font-medium", item.irreversible && "text-danger")}>
                                {item.name}
                              </div>
                              <div
                                className={twMerge("text-xs", item.irreversible ? "text-danger/70" : "text-zinc-500")}
                              >
                                {item.description}
                              </div>
                            </div>
                            <span className="shrink-0 text-sm whitespace-nowrap text-zinc-500 tabular-nums">
                              {filesize(item.bytes)}
                            </span>
                          </div>
                        </Checkbox>
                      </Fragment>
                    );
                  })}
                </div>
              </ModalBody>
              <ModalFooter className="justify-between gap-3">
                <span aria-live="polite" className="text-sm text-zinc-500 tabular-nums">
                  已选 {filesize(selectedBytes)}
                </span>
                <div className="flex items-center gap-2">
                  <Button variant="light" isDisabled={isClearing} onPress={onClose}>
                    关闭
                  </Button>
                  <Button
                    color="danger"
                    isDisabled={selectedBytes === 0 || isClearing}
                    isLoading={isClearing}
                    startContent={<RiDeleteBinLine size={16} />}
                    onPress={handleClearSelected}
                  >
                    清理选中
                  </Button>
                </div>
              </ModalFooter>
            </>
          )}
        </ModalContent>
      </Modal>
    </section>
  );
};
