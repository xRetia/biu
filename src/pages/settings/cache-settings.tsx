import { useEffect, useRef, useState } from "react";

import { Button, addToast } from "@heroui/react";
import { RiDeleteBinLine } from "@remixicon/react";
import { filesize } from "filesize";

import { runLyricsCacheSerialized } from "@/common/utils/lyrics-cache";

const CLEAR_CONTENT =
  "清理内容：自动歌词缓存、假名注音下载数据、播放音频缓存、本地音乐封面缓存；保留手动选用的歌词与逐曲字号/偏移。清理后会按需重新获取，不会清理 Cookie、登录状态、个人设置或下载文件。";

export const CacheSettings = () => {
  const [cacheInfo, setCacheInfo] = useState<AppCacheInfo | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isClearing, setIsClearing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const requestSeqRef = useRef(0);
  const clearingRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let firstLoad = true;

    const refresh = async () => {
      if (clearingRef.current) return;
      const getAppCacheInfo = window.electron?.getAppCacheInfo;
      if (!getAppCacheInfo) {
        if (firstLoad && !disposed) {
          setIsLoading(false);
          setLoadFailed(true);
        }
        return;
      }

      const seq = ++requestSeqRef.current;
      try {
        const info = await getAppCacheInfo();
        if (disposed || seq !== requestSeqRef.current) return;
        setCacheInfo(info);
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

  const handleClearCache = async () => {
    if (isClearing) return;
    const clearAppCache = window.electron?.clearAppCache;
    if (!clearAppCache) {
      addToast({ title: "当前版本不支持清理缓存", color: "danger" });
      return;
    }

    const previousBytes = cacheInfo?.totalBytes ?? 0;
    clearingRef.current = true;
    requestSeqRef.current += 1;
    setIsClearing(true);
    try {
      const result = await runLyricsCacheSerialized(() => clearAppCache());
      setCacheInfo(result.info);
      setLoadFailed(false);
      setIsLoading(false);
      const freedBytes = result.freedBytes ?? Math.max(0, previousBytes - result.info.totalBytes);
      const errors = result.errors ?? [];
      addToast({
        title: errors.length ? "缓存已部分清理" : "缓存已清理",
        description: [freedBytes > 0 ? `已释放 ${filesize(freedBytes)} 空间` : "没有可清理的缓存", ...errors].join(
          "；",
        ),
        color: errors.length ? "warning" : "success",
      });
    } catch (error) {
      addToast({
        title: "清理缓存失败",
        description: error instanceof Error ? error.message : String(error),
        color: "danger",
      });
    } finally {
      clearingRef.current = false;
      setIsClearing(false);
    }
  };

  const cacheSizeText = isLoading
    ? "正在计算占用…"
    : loadFailed || !cacheInfo
      ? "占用未知"
      : `占用 ${filesize(cacheInfo.totalBytes)}`;

  return (
    <section className="w-full space-y-3">
      <h2>缓存</h2>
      <div className="flex w-full items-center justify-between gap-6">
        <p className="min-w-0 text-sm text-zinc-500">{CLEAR_CONTENT}</p>
        <div className="flex shrink-0 items-center gap-3">
          <span aria-live="polite" className="text-sm whitespace-nowrap text-zinc-500 tabular-nums">
            {cacheSizeText}
          </span>
          <Button
            color="danger"
            isDisabled={isLoading || isClearing || loadFailed || !cacheInfo || cacheInfo.clearableBytes === 0}
            isLoading={isClearing}
            startContent={<RiDeleteBinLine size={16} />}
            variant="flat"
            onPress={handleClearCache}
          >
            清理缓存
          </Button>
        </div>
      </div>
    </section>
  );
};
