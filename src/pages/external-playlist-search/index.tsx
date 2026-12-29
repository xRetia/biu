import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";

import { Button, Chip, Progress, Spinner, addToast } from "@heroui/react";
import {
  RiCheckLine,
  RiErrorWarningLine,
  RiExternalLinkLine,
  RiPauseFill,
  RiPlayFill,
  RiPlayListLine,
  RiRefreshLine,
  RiSearchLine,
  RiStarLine,
  RiTimeLine,
} from "@remixicon/react";

import { buildBiliSearchUrl } from "@/common/utils/external-match";
import { getExternalSourceLabel } from "@/common/utils/external-playlist";
import { openBiliVideoLink } from "@/common/utils/url";
import ContextMenu, { type ContextMenuItem } from "@/components/context-menu";
import Empty from "@/components/empty";
import Image from "@/components/image";
import OperationMenu from "@/components/music-list-item/operation";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import VirtualList from "@/components/virtual-page-list";
import { repairExternalPlaylistFavFolder } from "@/service/external-playlist-background";
import { getWebInterfaceView } from "@/service/web-interface-view";
import { useExternalPlaylistImportStore, type ExternalPlaylistImportRecord } from "@/store/external-playlist-import";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";

/** 匹配详情页的封面补拉并发：旧任务只有 bvid，按可见行逐批补封面，避免一次打满 B 站接口 */
const COVER_CONCURRENCY = 2;
const coverCache = new Map<string, string>();
const coverPending = new Map<string, Promise<string | undefined>>();
let activeCoverRequests = 0;
const coverWaiters: Array<() => void> = [];

function acquireCoverSlot() {
  return new Promise<void>(resolve => {
    if (activeCoverRequests < COVER_CONCURRENCY) {
      activeCoverRequests += 1;
      resolve();
      return;
    }
    coverWaiters.push(resolve);
  });
}

function releaseCoverSlot() {
  const next = coverWaiters.shift();
  if (next) {
    next();
  } else {
    activeCoverRequests = Math.max(0, activeCoverRequests - 1);
  }
}

/** 读取 B 站稿件封面；同一 bvid 去重，旧缓存里的匹配结果也能补上封面 */
function fetchVideoCover(bvid: string): Promise<string | undefined> {
  const cached = coverCache.get(bvid);
  if (cached) return Promise.resolve(cached);

  const pending = coverPending.get(bvid);
  if (pending) return pending;

  const promise = (async () => {
    await acquireCoverSlot();
    try {
      const res = await getWebInterfaceView({ bvid });
      const cover = res?.data?.pic;
      if (cover) {
        coverCache.set(bvid, cover);
        return cover;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      releaseCoverSlot();
    }
  })();

  coverPending.set(bvid, promise);
  void promise.finally(() => coverPending.delete(bvid));
  return promise;
}

const getMatchSourceLabel = (record: ExternalPlaylistImportRecord) => {
  if (!record.match?.matched) return "";
  if (record.match.source === "rhea") return "Rhea_music（本地优先）";
  if (record.match.source === "season") return `${record.match.sourceLabel || "高置信源"}（本地优先）`;
  if (record.match.source === "bili-search") return "B 站全站搜索";
  return record.match.sourceLabel || "";
};

const getStatusChip = (record: ExternalPlaylistImportRecord, searching: boolean, targetLabel: string) => {
  if (record.removed) {
    return (
      <Chip size="sm" variant="flat" color="default">
        已移除
      </Chip>
    );
  }
  if (record.status === "matched") {
    if (record.favFailed) {
      return (
        <Chip size="sm" variant="flat" color="warning">
          未加入{targetLabel}
        </Chip>
      );
    }
    if (record.favPending) {
      return (
        <Chip size="sm" variant="flat" color="primary">
          待写入{targetLabel}
        </Chip>
      );
    }
    return (
      <Chip size="sm" variant="flat" color="success" startContent={<RiCheckLine size={12} />}>
        已匹配
      </Chip>
    );
  }
  if (record.status === "pending") {
    return (
      <Chip
        size="sm"
        variant="flat"
        color="primary"
        startContent={searching ? <Spinner size="sm" color="primary" className="scale-50" /> : undefined}
      >
        {searching ? "搜索中" : "待搜索"}
      </Chip>
    );
  }
  if (record.match?.searchFailed) {
    return (
      <Chip size="sm" variant="flat" color="danger">
        搜索失败
      </Chip>
    );
  }
  return (
    <Chip size="sm" variant="flat" color="default">
      未匹配
    </Chip>
  );
};

const RECORD_GRID = "grid-cols-[32px_minmax(0,1.5fr)_minmax(0,0.8fr)_108px_32px]";

interface RecordRowProps {
  currentBvid?: string;
  index: number;
  isPlaying: boolean;
  onAddToFavorites: (record: ExternalPlaylistImportRecord) => void;
  onPlay: (record: ExternalPlaylistImportRecord) => void;
  record: ExternalPlaylistImportRecord;
  searching: boolean;
  targetLabel: string;
  taskKey: string;
}

const RecordRow = memo(function RecordRow({
  currentBvid,
  index,
  isPlaying,
  onAddToFavorites,
  onPlay,
  record,
  searching,
  targetLabel,
  taskKey,
}: RecordRowProps) {
  // 待搜索行的 match 可能只是本地低分候选；已移除的行不展示候选视频，避免误以为已收藏
  const match = record.status === "pending" || record.removed ? undefined : record.match;
  const [cover, setCover] = useState(match?.cover);

  useEffect(() => {
    setCover(match?.cover);
  }, [match?.cover]);

  useEffect(() => {
    if (!match?.bvid || cover) return;

    let canceled = false;
    void fetchVideoCover(match.bvid).then(nextCover => {
      if (canceled || !nextCover) return;
      setCover(nextCover);
      useExternalPlaylistImportStore.getState().setMatchCover(taskKey, index, nextCover);
    });

    return () => {
      canceled = true;
    };
  }, [cover, index, match?.bvid, taskKey]);

  const isCurrent = Boolean(match?.bvid) && currentBvid === match?.bvid;

  const menus: ContextMenuItem[] = [
    ...(match?.bvid
      ? [
          {
            key: "favorite",
            label: "添加到收藏夹",
            icon: <RiStarLine size={18} />,
          },
          {
            key: "play",
            label: isCurrent && isPlaying ? "暂停试听" : "试听",
            icon: isCurrent && isPlaying ? <RiPauseFill size={18} /> : <RiPlayFill size={18} />,
          },
          {
            key: "bililink",
            label: "在 B 站打开",
            icon: <RiExternalLinkLine size={18} />,
          },
        ]
      : [
          {
            key: "search",
            label: "去 B 站搜索",
            icon: <RiSearchLine size={18} />,
          },
        ]),
  ];

  const handleMenuAction = (key: string) => {
    switch (key) {
      case "favorite":
        onAddToFavorites(record);
        break;
      case "play":
        onPlay(record);
        break;
      case "bililink":
        if (match?.bvid) openBiliVideoLink({ type: "mv", bvid: match.bvid });
        break;
      case "search":
        window.electron.openExternal(buildBiliSearchUrl(record.song.title, record.song.artist));
        break;
      default:
        break;
    }
  };

  return (
    <ContextMenu items={menus} onAction={handleMenuAction} className="h-full">
      <Button
        as="div"
        fullWidth
        disableAnimation
        variant={isCurrent ? "flat" : "light"}
        color={isCurrent ? "primary" : "default"}
        className="group flex h-full w-full min-w-auto items-center rounded-md p-2"
      >
        <div className={`grid w-full items-center gap-4 ${RECORD_GRID}`}>
          <span className="text-foreground-500 text-center text-xs tabular-nums">{index + 1}</span>
          <div className="flex min-w-0 items-center">
            <div className="relative h-12 w-12 flex-none">
              <Image
                removeWrapper
                radius="md"
                src={cover}
                alt={match?.biliTitle || record.song.title}
                width="100%"
                height="100%"
                params="672w_378h_1c.avif"
                className="m-0"
              />
              {Boolean(match?.bvid) && (
                <button
                  type="button"
                  aria-label={isCurrent && isPlaying ? "暂停试听" : "试听"}
                  onClick={() => onPlay(record)}
                  className="absolute inset-0 z-20 flex items-center justify-center rounded-md bg-[rgba(0,0,0,0.35)] opacity-0 transition-opacity group-hover:opacity-100"
                >
                  {isCurrent && isPlaying ? (
                    <RiPauseFill
                      size={20}
                      className="text-white transition-transform duration-200 group-hover:scale-110"
                    />
                  ) : (
                    <RiPlayFill
                      size={20}
                      className="text-white transition-transform duration-200 group-hover:scale-110"
                    />
                  )}
                </button>
              )}
            </div>
            <div className="ml-2 flex min-w-0 flex-col items-start justify-center space-y-1">
              {match?.bvid ? (
                <>
                  <span className={`w-full truncate text-left text-base ${isCurrent ? "text-primary" : ""}`}>
                    {match.biliTitle}
                  </span>
                  <span className="text-foreground-500 w-full truncate text-left text-sm">
                    UP：{match.biliAuthor || "未知 UP 主"}
                    {match.score ? ` · 匹配度 ${match.score.toFixed(2)}` : ""}
                    {getMatchSourceLabel(record) ? ` · 来源：${getMatchSourceLabel(record)}` : ""}
                  </span>
                </>
              ) : (
                <span className="text-foreground-500 truncate text-sm">
                  {record.removed
                    ? `已在导入前移除，未加入${targetLabel}`
                    : record.status === "pending"
                      ? "等待后台搜索…"
                      : "暂无匹配到的视频"}
                </span>
              )}
            </div>
          </div>
          <div className="flex min-w-0 flex-col items-start justify-center space-y-1">
            <span className="w-full truncate text-base">{record.song.title}</span>
            <span className="text-foreground-500 w-full truncate text-sm">{record.song.artist || "未知歌手"}</span>
          </div>
          <div className="flex justify-start">{getStatusChip(record, searching, targetLabel)}</div>
          <div className="flex h-full items-center justify-end">
            <OperationMenu items={menus} onAction={handleMenuAction} />
          </div>
        </div>
      </Button>
    </ContextMenu>
  );
});

const ExternalPlaylistSearch = () => {
  const { mediaId: taskKeyParam } = useParams();
  const taskKey = taskKeyParam ?? "";
  const navigate = useNavigate();
  const scrollerRef = useRef<ScrollRefObject>(null);
  const task = useExternalPlaylistImportStore(state => (taskKey ? state.tasks[taskKey] : undefined));
  const isBbp = task?.target === "bbplayer";
  const targetLabel = isBbp ? "歌单" : "收藏夹";
  const currentBvid = usePlayList(state => {
    const item = state.getPlayItem();
    return item?.type === "mv" ? item.bvid : undefined;
  });
  const isPlaying = usePlayList(state => state.isPlaying);
  const [repairing, setRepairing] = useState(false);
  const [repairProgress, setRepairProgress] = useState<{ done: number; total: number } | null>(null);

  const stats = useMemo(() => {
    const records = (task?.records ?? []).filter(record => !record.removed);
    const matched = records.filter(record => record.status === "matched").length;
    const pending = records.filter(record => record.status === "pending").length;
    const favFailed = records.filter(record => record.status === "matched" && record.favFailed).length;
    const favPending = records.filter(record => record.status === "matched" && record.favPending).length;
    return { favFailed, favPending, matched, pending, total: records.length };
  }, [task]);

  const handlePlay = useCallback(
    (record: ExternalPlaylistImportRecord) => {
      const match = record.match;
      if (!match?.bvid) return;
      if (currentBvid === match.bvid) {
        usePlayList.getState().togglePlay();
        return;
      }
      void usePlayList.getState().play({
        type: "mv",
        bvid: match.bvid,
        title: match.biliTitle || record.song.title,
        ownerName: match.biliAuthor || undefined,
        duration: match.duration,
      });
    },
    [currentBvid],
  );

  const handleAddToFavorites = useCallback((record: ExternalPlaylistImportRecord) => {
    const bvid = record.match?.bvid;
    if (!bvid) return;
    void (async () => {
      try {
        const view = await getWebInterfaceView({ bvid });
        if (view.code !== 0 || !view.data?.aid) return;
        useModalStore.getState().onOpenFavSelectModal({
          title: record.match?.biliTitle || record.song.title,
          rid: String(view.data.aid),
          playData: {
            id: `${record.song.title}::${bvid}`,
            type: "mv",
            bvid,
            cid: String(view.data.cid),
            title: record.match?.biliTitle || record.song.title,
            cover: record.match?.cover,
            ownerName: record.match?.biliAuthor,
            duration: record.match?.duration,
          },
        });
      } catch {
        addToast({ title: "获取视频信息失败", color: "danger" });
      }
    })();
  }, []);

  const handleRepairFavorites = useCallback(async () => {
    if (!task || repairing) return;
    setRepairing(true);
    setRepairProgress(null);
    try {
      const result = await repairExternalPlaylistFavFolder(taskKey, (done, total) =>
        setRepairProgress({ done, total }),
      );
      if (!result.missing) {
        addToast({ title: `${targetLabel}已经完整，没有缺失歌曲`, color: "success" });
      } else if (result.blocked) {
        addToast({
          title: isBbp ? "写入歌单失败，已暂停" : "遇到 B 站风控验证，已暂停补写",
          description: isBbp
            ? `成功写入 ${result.successCount} 首，其余 ${result.missing - result.successCount} 首暂未写入，可稍后再次补全`
            : `成功补写 ${result.successCount} 首，其余 ${result.missing - result.successCount} 首暂未写入。为避免反复触发风控已停止自动重试，请稍后再手动补全`,
          color: "warning",
        });
      } else if (result.failedCount) {
        addToast({
          title: `${targetLabel}补全了一部分`,
          description: `缺失 ${result.missing} 首，成功写入 ${result.successCount} 首，失败 ${result.failedCount} 首，可稍后再次补全`,
          color: "warning",
        });
      } else {
        addToast({
          title: `${targetLabel}已补全`,
          description: `补写 ${result.successCount} 首到${targetLabel}`,
          color: "success",
        });
      }
    } catch (error: any) {
      addToast({ title: `补全${targetLabel}失败`, description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setRepairing(false);
      setRepairProgress(null);
    }
  }, [isBbp, repairing, targetLabel, task, taskKey]);

  const getScrollElement = useCallback(
    () => (scrollerRef.current?.osInstance()?.elements().viewport as HTMLElement | null) ?? null,
    [],
  );

  const renderRecord = useCallback(
    (record: ExternalPlaylistImportRecord, index: number) => (
      <RecordRow
        currentBvid={currentBvid}
        index={index}
        isPlaying={isPlaying}
        onAddToFavorites={handleAddToFavorites}
        onPlay={handlePlay}
        record={record}
        searching={task?.status === "searching"}
        targetLabel={targetLabel}
        taskKey={taskKey}
      />
    ),
    [currentBvid, handleAddToFavorites, handlePlay, isPlaying, targetLabel, task?.status, taskKey],
  );

  if (!task) {
    return (
      <ScrollContainer className="h-full w-full px-4">
        <div className="text-foreground-400 flex h-[60vh] flex-col items-center justify-center gap-2 text-sm">
          <RiErrorWarningLine size={28} className="text-warning" />
          <div>找不到该外部歌单的导入记录</div>
          <Button size="sm" variant="flat" onPress={() => navigate(-1)}>
            返回
          </Button>
        </div>
      </ScrollContainer>
    );
  }

  const progressPercent = task.progress.total ? Math.round((task.progress.done / task.progress.total) * 100) : 100;
  const favProgress = task.favProgress;
  const writingFavorites =
    task.status === "searching" &&
    stats.favPending > 0 &&
    Boolean(favProgress?.total) &&
    (favProgress?.done ?? 0) < (favProgress?.total ?? 0);
  const favProgressPercent = favProgress?.total ? Math.round((favProgress.done / favProgress.total) * 100) : 0;

  return (
    <ScrollContainer ref={scrollerRef} enableBackToTop className="h-full w-full px-4 pb-6">
      <div className="mb-4 flex gap-4">
        {task.coverUrl ? (
          <Image radius="md" src={task.coverUrl} alt={task.title} width={160} height={160} />
        ) : (
          <div className="bg-default-100 rounded-medium flex h-40 w-40 flex-none items-center justify-center">
            <RiPlayListLine size={44} className="text-foreground-300" />
          </div>
        )}
        <div className="min-w-0 flex-1 space-y-2">
          <h1 className="truncate text-2xl font-bold">{task.title}</h1>
          <div className="text-foreground-400 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            <span>{getExternalSourceLabel(task.source)} 歌单</span>
            <span>·</span>
            <span>共 {stats.total} 首</span>
            <span>·</span>
            <span className="text-success">已匹配 {stats.matched} 首</span>
            {stats.pending ? (
              <>
                <span>·</span>
                <span className="text-warning">待搜索 {stats.pending} 首</span>
              </>
            ) : null}
            {stats.favPending ? (
              <>
                <span>·</span>
                <span className="text-primary">
                  待写入{targetLabel} {stats.favPending} 首
                </span>
              </>
            ) : null}
            {stats.favFailed ? (
              <>
                <span>·</span>
                <span className="text-warning">
                  未加入{targetLabel} {stats.favFailed} 首
                </span>
              </>
            ) : null}
          </div>
          <div className="min-h-[42px]">
            {task.status === "searching" ? (
              writingFavorites ? (
                <div className="max-w-xl space-y-1.5">
                  <div className="text-foreground-400 flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1">
                      <Spinner size="sm" color="primary" className="scale-75" />
                      后台写入{targetLabel}中，可以继续使用软件
                    </span>
                    <span>
                      {favProgress?.done ?? 0} / {favProgress?.total ?? stats.favPending}
                    </span>
                  </div>
                  <Progress size="sm" radius="full" color="primary" value={favProgressPercent} />
                </div>
              ) : (
                <div className="max-w-xl space-y-1.5">
                  <div className="text-foreground-400 flex items-center justify-between text-xs">
                    <span className="flex items-center gap-1">
                      <Spinner size="sm" color="warning" className="scale-75" />
                      后台全站搜索补全中，可以边听边等
                    </span>
                    <span>
                      {task.progress.done} / {task.progress.total}
                    </span>
                  </div>
                  <Progress size="sm" radius="full" color="warning" value={progressPercent} />
                </div>
              )
            ) : (
              <div className="text-foreground-400 flex items-center gap-1 text-xs">
                <RiTimeLine size={14} /> 后台任务已结束
              </div>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="flat"
              startContent={<RiPlayListLine size={16} />}
              onPress={() => {
                if (task.target === "bbplayer" && task.bbpId) {
                  navigate(`/collection/${task.bbpId}?source=bbplayer&role=owner`);
                } else {
                  navigate(`/collection/${task.mediaId}`);
                }
              }}
            >
              打开{targetLabel}
            </Button>
            <Button
              size="sm"
              color="warning"
              variant="flat"
              startContent={<RiRefreshLine size={16} className={repairing ? "animate-spin" : undefined} />}
              isDisabled={task.status === "searching"}
              onPress={handleRepairFavorites}
            >
              补全{targetLabel}
            </Button>
            {repairing && repairProgress ? (
              <span className="text-foreground-400 text-xs">
                正在补写 {repairProgress.done} / {repairProgress.total}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      <div className="border-warning-400/40 bg-warning-400/10 rounded-medium mb-4 flex items-start gap-2 border p-3">
        <RiErrorWarningLine size={16} className="text-warning mt-0.5 flex-none" />
        <div className="text-xs leading-relaxed">
          <div className="text-warning text-sm font-medium">需要注意</div>
          <div className="text-foreground-400">
            按歌名、歌手、时长自动匹配，同名歌、翻唱可能匹配错；歌词对不上时建议手动搜索。
          </div>
        </div>
      </div>

      <div
        className={`text-default-500 border-divider mb-2 grid h-10 w-full items-center gap-4 border-b px-2 text-sm ${RECORD_GRID}`}
      >
        <span className="text-center">#</span>
        <span className="text-left">匹配到的 B 站视频</span>
        <span className="text-left">歌名 / 歌手</span>
        <span className="text-left">状态</span>
        <span className="w-8" />
      </div>
      {task.records.length === 0 ? (
        <Empty title={task.status === "searching" ? "正在导入歌曲，请稍候…" : "该歌单暂无歌曲记录"} />
      ) : (
        <VirtualList
          items={task.records}
          renderItem={renderRecord}
          getScrollElement={getScrollElement}
          rowHeight={64}
          loading={false}
          hasMore={false}
        />
      )}
    </ScrollContainer>
  );
};

export default ExternalPlaylistSearch;
