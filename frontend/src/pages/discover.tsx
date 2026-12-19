import { useCallback, useEffect, useRef, useState } from "react";

import { RiCompassLine, RiRefreshLine } from "@remixicon/react";

import type { RcmdArchive } from "@app/api/types";

import { getRegionRcmd } from "@app/api/bilibili";
import { TrackCard, type TrackCardData } from "@app/components/track-card";
import { Button } from "@app/components/ui/button";
import { EmptyState, Skeleton } from "@app/components/ui/feedback";
import { normalizeImageUrl, stripHtml } from "@app/lib/utils";
import { usePlayer } from "@app/store/player";

interface FeedItem extends TrackCardData {
  ownerMid?: number;
}

const PAGE_SIZE = 20;

function normalizeArchive(item: RcmdArchive): FeedItem | undefined {
  if (!item.bvid) return undefined;

  const author = item.author;
  const isObjectAuthor = author !== null && typeof author === "object";

  return {
    bvid: item.bvid,
    title: stripHtml(item.title),
    cover: normalizeImageUrl(item.cover ?? item.pic),
    owner: isObjectAuthor ? author?.name : author,
    ownerMid: isObjectAuthor ? author?.mid : undefined,
    duration: item.duration,
    playCount: item.stat?.view,
  };
}

function CardSkeleton() {
  return (
    <div className="p-2">
      <Skeleton className="aspect-video w-full" />
      <Skeleton className="mt-3 h-4 w-11/12" />
      <Skeleton className="mt-2 h-4 w-2/3" />
      <Skeleton className="mt-3 h-3 w-1/2" />
    </div>
  );
}

export function DiscoverPage() {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<string>();
  const requestRef = useRef(0);

  const currentBvid = usePlayer(state => state.queue.find(track => track.id === state.currentId)?.bvid);
  const isPlaying = usePlayer(state => state.isPlaying);
  const playVideo = usePlayer(state => state.playVideo);
  const toggle = usePlayer(state => state.toggle);

  const fetchPage = useCallback(async (targetPage: number, replace: boolean) => {
    const token = ++requestRef.current;

    if (replace) {
      setLoading(true);
      setError(undefined);
    } else {
      setLoadingMore(true);
    }

    try {
      const response = await getRegionRcmd(targetPage, PAGE_SIZE);
      if (token !== requestRef.current) return;

      if (response.code !== 0) {
        throw new Error(response.message || "加载推荐失败");
      }

      const list = (response.data?.archives ?? [])
        .map(normalizeArchive)
        .filter((item): item is FeedItem => Boolean(item));

      setItems(prev => {
        if (replace) return list;

        const seen = new Set(prev.map(item => item.bvid));
        return [...prev, ...list.filter(item => !seen.has(item.bvid))];
      });
      setPage(targetPage);
      setHasMore(list.length >= PAGE_SIZE);
    } catch (cause) {
      if (token !== requestRef.current) return;

      const message = cause instanceof Error ? cause.message : "加载推荐失败";
      setError(message);

      if (!replace) {
        setHasMore(false);
      }
    } finally {
      if (token === requestRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchPage(1, true);
  }, [fetchPage]);

  const handlePlay = (item: FeedItem) => {
    if (currentBvid === item.bvid) {
      void toggle();
      return;
    }

    void playVideo({
      bvid: item.bvid,
      title: item.title,
      cover: item.cover,
      owner: item.owner,
      ownerMid: item.ownerMid,
      duration: item.duration,
    });
  };

  return (
    <div className="mx-auto max-w-[1400px] px-7 pt-6 pb-10">
      <div className="mb-6 flex items-end justify-between gap-4">
        <div>
          <h1 className="text-ink text-2xl font-semibold tracking-tight">发现音乐</h1>
          <p className="text-ink-soft mt-1.5 text-sm">来自 B 站音乐分区的精选推荐</p>
        </div>
        <Button variant="outline" size="sm" disabled={loading} onClick={() => void fetchPage(1, true)}>
          <RiRefreshLine size={15} className={loading ? "animate-spin" : undefined} />
          刷新
        </Button>
      </div>

      {loading && items.length === 0 ? (
        <div className="grid [grid-template-columns:repeat(auto-fill,minmax(190px,1fr))] gap-4">
          {Array.from({ length: 12 }).map((_, index) => (
            <CardSkeleton key={index} />
          ))}
        </div>
      ) : error && items.length === 0 ? (
        <EmptyState
          icon={<RiCompassLine size={24} />}
          title="推荐加载失败"
          description={error}
          action={
            <Button variant="outline" onClick={() => void fetchPage(1, true)}>
              重试
            </Button>
          }
        />
      ) : items.length === 0 ? (
        <EmptyState
          icon={<RiCompassLine size={24} />}
          title="暂时没有推荐内容"
          description="稍后刷新再试试"
          action={
            <Button variant="outline" onClick={() => void fetchPage(1, true)}>
              刷新
            </Button>
          }
        />
      ) : (
        <>
          <div className="grid [grid-template-columns:repeat(auto-fill,minmax(190px,1fr))] gap-4">
            {items.map((item, index) => (
              <TrackCard
                key={item.bvid}
                index={index}
                item={item}
                active={currentBvid === item.bvid}
                playing={isPlaying}
                onPlay={() => handlePlay(item)}
              />
            ))}
          </div>

          <div className="mt-8 flex justify-center">
            {hasMore ? (
              <Button variant="outline" disabled={loadingMore} onClick={() => void fetchPage(page + 1, false)}>
                {loadingMore ? "加载中..." : "加载更多"}
              </Button>
            ) : (
              <span className="text-ink-soft/70 text-xs">已经到底了</span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
