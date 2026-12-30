import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useParams } from "react-router";

import { addToast } from "@heroui/react";
import { useRequest } from "ahooks";

import type { Media } from "@/service/user-video-archives-list";

import { CollectionType } from "@/common/constants/collection";
import { getSyncplayHooks } from "@/common/utils/syncplay-hooks";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import { getSeriesInfo } from "@/service/series-info";
import { useModalStore } from "@/store/modal";
import { getQueueRevision, usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import Header from "../header";
import Operations from "../operation";
import SeriesGridList from "./grid-list";
import SeriesList from "./list";
import { createSeriesPager } from "./pager";

const selectMedias = (medias: Media[], keyword: string, order: string) => {
  const query = keyword.toLowerCase();
  const result = query ? medias.filter(item => item.title.toLowerCase().includes(query)) : medias.slice();
  return order === "play"
    ? result.sort((a, b) => b.cnt_info.play - a.cnt_info.play)
    : result.sort((a, b) => (b.pubtime || 0) - (a.pubtime || 0));
};

const toPlayItem = (item: Media) => ({
  type: "mv" as const,
  bvid: item.bvid,
  title: item.title,
  cover: item.cover,
  ownerMid: item.upper.mid,
  ownerName: item.upper.name,
});

const Series = () => {
  const { id } = useParams();
  return id ? <SeriesContent key={id} id={id} /> : null;
};

const SeriesContent = ({ id }: { id: string }) => {
  const user = useUser(state => state.user);
  const displayMode = useSettings(state => state.displayMode);
  const [keyword, setKeyword] = useState("");
  const [order, setOrder] = useState("pubtime");
  const scrollRef = useRef<ScrollRefObject>(null);

  const { data: meta, loading: infoLoading } = useRequest(async () => {
    const res = await getSeriesInfo({ series_id: Number(id) });
    if (res.code === 0 && Number(res.data?.meta?.series_id) === Number(id)) return res.data.meta;
  });

  const isCreatedBySelf = Boolean(meta?.mid) && Boolean(user?.mid) && meta?.mid === user?.mid;
  const [medias, setMedias] = useState<Media[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const pager = useRef<ReturnType<typeof createSeriesPager> | null>(null);
  const latestLoad = useRef(0);
  const pendingAction = useRef<{ cancelled: boolean } | null>(null);
  const cancelPendingAction = useCallback(() => {
    if (pendingAction.current) pendingAction.current.cancelled = true;
  }, []);

  const load = useCallback(
    async (all = false) => {
      const request = pager.current;
      if (!request || !meta) return;
      const token = ++latestLoad.current;
      setLoadingMore(true);
      setFailed(false);
      try {
        const result = await request(all);
        if (!result || request !== pager.current) return;
        const mapped = result.archives.map(a => ({
          id: a.aid,
          title: a.title,
          cover: a.pic,
          duration: a.duration,
          pubtime: a.pubdate,
          bvid: a.bvid,
          upper: { mid: Number(meta.mid), name: "" },
          cnt_info: { collect: 0, play: a.stat?.view ?? 0, danmaku: 0, vt: a.stat?.vt ?? 0 },
          enable_vt: Number(a.enable_vt ?? 0),
          vt_display: a.vt_display,
          is_self_view: false,
        }));
        if (token === latestLoad.current) {
          setMedias(mapped);
          setHasMore(result.hasMore);
        }
        return mapped;
      } catch {
        if (request === pager.current && token === latestLoad.current) {
          setFailed(true);
          setHasMore(false);
          addToast({ title: "系列加载失败，请重试", color: "danger" });
        }
      } finally {
        if (request === pager.current && token === latestLoad.current) setLoadingMore(false);
      }
    },
    [meta],
  );

  useLayoutEffect(() => {
    if (!meta?.mid) return;
    const controller = new AbortController();
    pager.current = createSeriesPager(Number(meta.mid), Number(id), controller.signal);
    return () => {
      controller.abort();
      pager.current = null;
    };
  }, [id, meta]);

  const needsAll = Boolean(keyword) || order === "play";
  useEffect(() => {
    if (meta?.total) void load(needsAll);
  }, [load, meta, needsAll]);

  const filteredMedias = useMemo(() => selectMedias(medias, keyword, order), [medias, keyword, order]);

  const queueSeries = async (append: boolean) => {
    const source = pager.current;
    if (!source) {
      addToast({ title: "系列信息尚未就绪，请稍后重试" });
      return;
    }
    const action = { cancelled: false };
    pendingAction.current = action;
    const revision = getQueueRevision();
    const room = getSyncplayHooks();
    const all = await load(true);
    // 只有仍在当前页面的最后一次请求能提交或提示，加载错误由 load 统一提示。
    if (source !== pager.current || pendingAction.current !== action) return;
    pendingAction.current = null;
    if (!all) return;
    const label = append ? "添加到播放列表" : "播放全部";
    if (action.cancelled || revision !== getQueueRevision() || room !== getSyncplayHooks()) {
      addToast({ title: `已保留新选择，取消本次「${label}」` });
      return;
    }
    const player = usePlayList.getState();
    const items = selectMedias(all, keyword, order).map(toPlayItem);
    if (!items.length) {
      addToast({ title: "当前筛选下没有可播放的视频" });
      return;
    }
    if (append && player.list.length >= items.length) {
      const queued = new Set(
        player.list.filter(item => item.type === "mv" && item.source !== "local").map(item => item.bvid),
      );
      if (items.every(item => queued.has(item.bvid))) {
        addToast({ title: "当前筛选下的视频都已在播放列表中" });
        return;
      }
    }
    if (append) player.addList(items);
    else await player.playList(items);
  };

  const playItem = useCallback(
    (item: Media) => {
      // 单曲可能先异步获取详情，点击时就让旧的批量操作失效。
      cancelPendingAction();
      void usePlayList.getState().play(toPlayItem(item));
    },
    [cancelPendingAction],
  );

  const handleMenuAction = async (key: string, item: Media) => {
    switch (key) {
      case "play-next":
        cancelPendingAction();
        usePlayList.getState().addToNext({
          type: "mv",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
          sid: item.id,
          ownerName: item.upper?.name,
          ownerMid: item.upper?.mid,
        });
        break;
      case "add-to-playlist":
        cancelPendingAction();
        usePlayList.getState().addList([
          {
            type: "mv",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            sid: item.id,
            ownerName: item.upper?.name,
            ownerMid: item.upper?.mid,
          },
        ]);
        break;
      case "favorite":
        useModalStore.getState().onOpenFavSelectModal({
          rid: item.id,
          type: 2,
          title: item.title,
        });
        break;
      case "download-audio":
        await window.electron.addMediaDownloadTask({
          outputFileType: "audio",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
        });
        addToast({
          title: "已添加下载任务",
          color: "success",
        });
        break;
      case "download-video":
        await window.electron.addMediaDownloadTask({
          outputFileType: "video",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
        });
        addToast({
          title: "已添加下载任务",
          color: "success",
        });
        break;
      case "bililink":
        window.electron.openExternal(`https://www.bilibili.com/video/${item.bvid}`);
        break;
      default:
        break;
    }
  };

  const getScrollElement = useCallback(() => {
    return scrollRef.current?.osInstance()?.elements().viewport as HTMLElement | null;
  }, []);

  const fetchArchives = useCallback(() => void load(needsAll), [load, needsAll]);

  const initialLoading = infoLoading || (medias.length === 0 && loadingMore);
  const listLoading = infoLoading || loadingMore || (needsAll && hasMore);
  const List = displayMode === "card" ? SeriesGridList : SeriesList;

  return (
    <ScrollContainer enableBackToTop ref={scrollRef} resetOnChange={id} className="h-full w-full px-4 pb-6">
      <Header
        type={CollectionType.VideoSeries}
        cover={medias?.[0]?.cover}
        title={meta?.name}
        desc={meta?.description}
        upMid={meta?.mid}
        mediaCount={meta?.total}
      />

      <Operations
        loading={initialLoading}
        type={CollectionType.VideoSeries}
        seriesMid={Number(meta?.series_id) === Number(id) ? Number(meta?.mid) : undefined}
        order={order}
        onKeywordSearch={value => {
          cancelPendingAction();
          setKeyword(value);
        }}
        onOrderChange={value => {
          cancelPendingAction();
          setOrder(value);
        }}
        orderOptions={[
          { key: "pubtime", label: "最近投稿" },
          { key: "play", label: "最多播放" },
        ]}
        mediaCount={meta?.total}
        isCreatedBySelf={isCreatedBySelf}
        onPlayAll={() => queueSeries(false)}
        onAddToPlayList={() => queueSeries(true)}
      />

      {failed && (
        <button type="button" className="text-primary mb-2" onClick={() => void load(true)}>
          系列加载失败，点击重试
        </button>
      )}
      {(!failed || filteredMedias.length > 0) && (
        <List
          className="min-h-0 flex-1"
          data={filteredMedias}
          loading={listLoading}
          getScrollElement={getScrollElement}
          onPlay={playItem}
          onMenuAction={handleMenuAction}
          hasMore={hasMore}
          onLoadMore={fetchArchives}
        />
      )}
    </ScrollContainer>
  );
};

export default Series;
