import { useMemo, useState } from "react";

import {
  Button,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalFooter,
  ModalHeader,
  Progress,
  Spinner,
  Tab,
  Tabs,
  Textarea,
  addToast,
} from "@heroui/react";
import {
  RiCheckLine,
  RiCloseLine,
  RiErrorWarningLine,
  RiImportLine,
  RiPauseFill,
  RiPlayFill,
  RiSearchLine,
} from "@remixicon/react";

import { buildBiliSearchUrl } from "@/common/utils/external-match";
import {
  getExternalSourceLabel,
  parseExternalPlaylistLink,
  parseManualPlaylistText,
} from "@/common/utils/external-playlist";
import IconButton from "@/components/icon-button";
import Image from "@/components/image";
import { fetchExternalPlaylist } from "@/service/external-playlist";
import { startExternalPlaylistBackgroundSearch } from "@/service/external-playlist-background";
import { createExternalBbpPlaylist } from "@/service/external-playlist-bbp";
import { createExternalFavFolder } from "@/service/external-playlist-fav";
import {
  DIRECT_SEARCH_PLAYLIST_LIMIT,
  forgetCachedMatch,
  hasValidRheaCache,
  matchExternalPlaylist,
  type MatchResultItem,
} from "@/service/external-playlist-match";
import { hasValidTrustedSourceCache } from "@/service/trusted-sources";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";
import { useFavoritesStore } from "@/store/favorite";
import { usePlayList } from "@/store/play-list";
import { useUser } from "@/store/user";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

type Phase = "input" | "preview" | "matching" | "result" | "done";
type InputMode = "link" | "manual";

interface ProgressState {
  done: number;
  total: number;
}

interface CreatedImportTarget {
  target: "bilibili" | "bbplayer";
  title: string;
  cover?: string;
  mediaId?: number;
  bbpId?: string;
  type?: number;
}

const ExternalPlaylistModal = ({ isOpen, onOpenChange }: Props) => {
  const user = useUser(state => state.user);
  const bbpToken = useBBPTokenStore(state => state.token);
  const playId = usePlayList(state => state.playId);
  const playList = usePlayList(state => state.list);
  const isPlaying = usePlayList(state => state.isPlaying);

  const [phase, setPhase] = useState<Phase>("input");
  const [inputMode, setInputMode] = useState<InputMode>("link");
  const [linkValue, setLinkValue] = useState("");
  const [manualValue, setManualValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [playlist, setPlaylist] = useState<ExternalPlaylist | null>(null);
  const [matching, setMatching] = useState(false);
  const [matchProgress, setMatchProgress] = useState<ProgressState | null>(null);
  const [matchResult, setMatchResult] = useState<{
    matched: MatchResultItem[];
    unmatched: MatchResultItem[];
    removed: MatchResultItem[];
  } | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedImportTarget | null>(null);

  // 当前正在播放的 B 站稿件 bvid（用于标记正在试听的行）
  const currentPlayBvid = useMemo(() => {
    const current = playList.find(item => item.id === playId);
    return current?.type === "mv" ? current.bvid : undefined;
  }, [playList, playId]);

  const resetState = () => {
    setPhase("input");
    setLinkValue("");
    setManualValue("");
    setPlaylist(null);
    setMatchProgress(null);
    setMatchResult(null);
    setCreated(null);
  };

  const handleOpenChange = (open: boolean) => {
    // 匹配/创建过程中忽略关闭（ESC、遮罩等），避免后台任务结果写到已重置的弹窗状态上
    if (!open && (matching || creating)) return;
    if (!open) {
      resetState();
      setMatching(false);
      setCreating(false);
      setLoading(false);
    }
    onOpenChange(open);
  };

  /** 从歌单预览返回输入页（保留已填写的链接/手动文本，方便修改） */
  const handleBackToInput = () => {
    setPhase("input");
    setPlaylist(null);
    setMatchProgress(null);
    setMatchResult(null);
    setCreated(null);
  };

  /** 从匹配结果返回歌单预览页 */
  const handleBackToPreview = () => {
    if (!playlist) return;
    setPhase("preview");
    setMatchProgress(null);
    setMatchResult(null);
    setCreated(null);
  };

  const handleFetch = async () => {
    if (inputMode === "link") {
      const target = parseExternalPlaylistLink(linkValue);
      if (!target) {
        addToast({
          title: "无法识别链接",
          description: "支持网易云、QQ 音乐、酷狗歌单链接，或切换到手动输入",
          color: "warning",
        });
        return;
      }

      setLoading(true);
      try {
        const result = await fetchExternalPlaylist(target);
        setPlaylist(result);
        setPhase("preview");
      } catch (error: any) {
        addToast({
          title: "获取歌单失败",
          description: error?.message || "请检查链接或稍后重试",
          color: "danger",
        });
      } finally {
        setLoading(false);
      }
      return;
    }

    const items = parseManualPlaylistText(manualValue);
    if (!items.length) {
      addToast({ title: "请输入歌曲", description: "每行一首，格式「歌名 - 歌手」", color: "warning" });
      return;
    }
    setPlaylist({
      source: "manual",
      id: "manual",
      title: "手动歌单",
      itemCount: items.length,
      items,
    });
    setPhase("preview");
  };

  const handleMatch = async () => {
    if (!playlist?.items.length || matching) return;

    setPhase("matching");
    setMatching(true);
    setMatchProgress({ done: 0, total: playlist.items.length });
    try {
      // 小于 50 首的小歌单通常直接全站搜索；但如果已有 Rhea 主页或高置信多源主页缓存，先本地匹配能白嫖一部分命中，
      // 只有缓存不可用时才跳过本地索引直接全站搜索；大歌单仍走本地索引 + 按需补全站搜索。
      const isSmallPlaylist = playlist.items.length < DIRECT_SEARCH_PLAYLIST_LIMIT;
      const hasCachedLocalIndex = isSmallPlaylist && (hasValidRheaCache() || hasValidTrustedSourceCache());
      const directSearch = isSmallPlaylist && !hasCachedLocalIndex;
      const result = await matchExternalPlaylist(
        playlist.items,
        (done, total) => {
          setMatchProgress({ done, total });
        },
        directSearch ? { directSearch: true } : hasCachedLocalIndex ? { localCachedOnly: true } : { localOnly: true },
      );
      setMatchResult({ ...result, removed: [] });
      setPhase("result");
      addToast({
        title: "匹配完成",
        description:
          "歌曲通过关键词（歌名、歌手、时长）相似度匹配，结果可能存在误差，请试听核对。创建后剩余歌曲会在后台继续搜索补全。",
        color: "warning",
      });
    } catch (error: any) {
      setPhase("preview");
      addToast({ title: "匹配失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setMatching(false);
    }
  };

  const handleSearchRemaining = async () => {
    if (!matchResult || matching) return;
    const pendingItems = matchResult.unmatched.filter(item => item.pendingSearch);
    if (!pendingItems.length) return;

    setPhase("matching");
    setMatching(true);
    setMatchProgress({ done: 0, total: pendingItems.length });
    try {
      const result = await matchExternalPlaylist(
        pendingItems.map(item => item.song),
        (done, total) => {
          setMatchProgress({ done, total });
        },
        { directSearch: true },
      );
      setMatchResult(prev => {
        if (!prev) return prev;
        const retriedRefs = new Set(pendingItems);
        return {
          ...prev,
          matched: [...prev.matched, ...result.matched],
          unmatched: [...prev.unmatched.filter(item => !retriedRefs.has(item)), ...result.unmatched],
        };
      });
      addToast({
        title: "全站搜索完成",
        description: `新增匹配 ${result.matched.length} 首${
          result.unmatched.length ? `，仍有 ${result.unmatched.length} 首未匹配` : ""
        }`,
        color: result.unmatched.length ? "warning" : "success",
      });
      setPhase("result");
    } catch (error: any) {
      setPhase("result");
      addToast({ title: "全站搜索失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setMatching(false);
    }
  };

  const handleRetryFailed = async () => {
    if (!matchResult || matching) return;
    const failedItems = matchResult.unmatched.filter(item => item.searchFailed);
    if (!failedItems.length) return;

    setPhase("matching");
    setMatching(true);
    setMatchProgress({ done: 0, total: failedItems.length });
    try {
      const result = await matchExternalPlaylist(
        failedItems.map(item => item.song),
        (done, total) => {
          setMatchProgress({ done, total });
        },
        { directSearch: true },
      );
      setMatchResult(prev => {
        if (!prev) return prev;
        const retriedRefs = new Set(failedItems);
        return {
          ...prev,
          matched: [...prev.matched, ...result.matched],
          unmatched: [...prev.unmatched.filter(item => !retriedRefs.has(item)), ...result.unmatched],
        };
      });
      addToast({
        title: "重试完成",
        description: `成功匹配 ${result.matched.length} 首${
          result.unmatched.length ? `，仍有 ${result.unmatched.length} 首失败或未匹配` : ""
        }`,
        color: result.unmatched.length ? "warning" : "success",
      });
      setPhase("result");
    } catch (error: any) {
      setPhase("result");
      addToast({ title: "重试失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setMatching(false);
    }
  };

  const handleCreateFavFolder = async () => {
    if (!playlist || !matchResult?.matched.length) {
      addToast({ title: "没有匹配到可收藏的歌曲", color: "warning" });
      return;
    }
    const useBbp = Boolean(bbpToken);
    const biliMid = user?.mid;
    if (!useBbp && !biliMid) {
      addToast({
        title: "请先登录 BBPlayer 或 B 站账号",
        description: "登录 BBPlayer 后可直接创建共享歌单，不走 B 站收藏接口，不会触发收藏限速",
        color: "warning",
      });
      return;
    }

    setCreating(true);
    try {
      const sourceLabel = getExternalSourceLabel(playlist.source);
      let createdTarget: CreatedImportTarget;
      let taskKey: string;

      if (useBbp) {
        const result = await createExternalBbpPlaylist({
          playlistTitle: playlist.title,
          sourceLabel,
          matchedCount: matchResult.matched.length,
          coverUrl: playlist.coverUrl,
        });
        useFavoritesStore.getState().addCreatedFavorite({
          id: 0,
          bbpId: result.bbpId,
          title: result.title,
          cover: result.cover,
          source: "bbplayer",
          role: "owner",
        });
        useExternalPlaylistImportStore.getState().createTask({
          target: "bbplayer",
          mediaId: 0,
          bbpId: result.bbpId,
          playlist,
          matched: matchResult.matched,
          unmatched: matchResult.unmatched,
          removed: matchResult.removed,
        });
        createdTarget = {
          target: "bbplayer",
          bbpId: result.bbpId,
          title: result.title,
          cover: result.cover,
        };
        taskKey = result.bbpId;
      } else {
        const result = await createExternalFavFolder({
          playlistTitle: playlist.title,
          sourceLabel,
          matchedCount: matchResult.matched.length,
        });

        useFavoritesStore.getState().addCreatedFavorite({
          id: result.mediaId,
          title: result.title,
          cover: result.cover,
          type: result.type,
          mid: biliMid,
          source: "bilibili",
        });
        void useFavoritesStore.getState().fetchFavoritesIfStale(biliMid!);

        useExternalPlaylistImportStore.getState().createTask({
          target: "bilibili",
          mediaId: result.mediaId,
          playlist,
          matched: matchResult.matched,
          unmatched: matchResult.unmatched,
          removed: matchResult.removed,
        });
        createdTarget = {
          target: "bilibili",
          mediaId: result.mediaId,
          title: result.title,
          cover: result.cover,
          type: result.type,
        };
        taskKey = String(result.mediaId);
      }

      const targetLabel = createdTarget.target === "bbplayer" ? "歌单" : "收藏夹";
      const task = useExternalPlaylistImportStore.getState().tasks[taskKey];
      setCreated(createdTarget);
      setPhase("done");
      // 收藏夹/歌单本身已经创建完成，歌曲写入与后续全站搜索都放到后台执行，不阻塞弹窗和主界面
      void startExternalPlaylistBackgroundSearch(taskKey);

      addToast({
        title: createdTarget.target === "bbplayer" ? "BBPlayer 歌单创建成功" : "收藏夹创建成功",
        description: `${matchResult.matched.length} 首歌曲正在后台写入${targetLabel}${
          task?.progress.total ? `，并继续搜索补全剩余 ${task.progress.total} 首` : ""
        }，不影响继续使用软件`,
        color: "success",
      });
    } catch (error: any) {
      addToast({ title: "创建失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setCreating(false);
    }
  };

  const openSearch = (item: MatchResultItem) => {
    window.electron.openExternal(buildBiliSearchUrl(item.song.title, item.song.artist));
  };

  const handlePreview = (item: MatchResultItem) => {
    if (!item.bvid) return;
    if (currentPlayBvid === item.bvid) {
      usePlayList.getState().togglePlay();
      return;
    }
    void usePlayList.getState().play({
      type: "mv",
      bvid: item.bvid,
      title: item.biliTitle || item.song.title,
      ownerName: item.biliAuthor || undefined,
      duration: item.duration,
    });
  };

  const handleRemoveMatched = (item: MatchResultItem) => {
    forgetCachedMatch(item.song);
    setMatchResult(prev =>
      prev
        ? {
            ...prev,
            matched: prev.matched.filter(match => match !== item),
            removed: prev.removed.includes(item) ? prev.removed : [...prev.removed, item],
          }
        : prev,
    );
  };

  const backgroundPendingCount =
    matchResult?.unmatched.filter(item => item.pendingSearch || item.searchFailed).length ?? 0;

  const renderProgressBar = (progress: ProgressState | null, label: string) => {
    if (!progress || !progress.total) return null;
    const percent = Math.round((progress.done / progress.total) * 100);
    return (
      <div className="space-y-1.5">
        <div className="text-foreground-400 flex items-center justify-between text-xs">
          <span>{label}</span>
          <span>
            {progress.done} / {progress.total}
          </span>
        </div>
        <Progress radius="none" className="w-full" color="primary" value={percent} />
      </div>
    );
  };

  const renderUnmatchedSection = (items: MatchResultItem[], title: string) => (
    <div className="border-warning-400/40 bg-warning-400/10 rounded-medium space-y-2 border p-3">
      <div className="text-warning flex items-center gap-1.5 text-sm font-medium">
        <RiErrorWarningLine size={16} className="flex-none" />
        <span>{title}</span>
      </div>
      <div className="rounded-small bg-default-100/60 max-h-[220px] overflow-auto p-2">
        {items.map(item => (
          <div
            key={`${item.song.title}-${item.song.artist}`}
            className="border-default-200/50 flex items-center justify-between gap-2 border-b py-1.5 last:border-b-0"
          >
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm">{item.song.title}</div>
              {item.song.artist ? <div className="text-foreground-400 truncate text-xs">{item.song.artist}</div> : null}
            </div>
            <Button size="sm" variant="flat" startContent={<RiSearchLine size={14} />} onPress={() => openSearch(item)}>
              去 B 站搜索
            </Button>
          </div>
        ))}
      </div>
    </div>
  );

  const renderUnmatchedBlock = (unmatched: MatchResultItem[]) => {
    if (!unmatched.length) return null;
    const failedItems = unmatched.filter(item => item.searchFailed);
    const pendingItems = unmatched.filter(item => item.pendingSearch && !item.searchFailed);
    const lowScoreItems = unmatched.filter(item => !item.searchFailed && !item.pendingSearch);

    return (
      <div className="space-y-2">
        {pendingItems.length ? (
          <div className="border-primary-400/30 bg-primary-400/10 rounded-medium space-y-2 border p-3">
            <div className="text-sm font-medium">还有 {pendingItems.length} 首未做全站搜索</div>
            <div className="text-foreground-400 text-xs">
              本地 Rhea_music 投稿与高置信源已匹配完成。B 站全站搜索严格串行（同一歌手多首会先分组预搜索，约每首 0.6
              秒，有歌手时优先「歌名 歌手」精准搜索，未确认时回退纯歌名搜索），{pendingItems.length} 首约需{" "}
              {Math.ceil((pendingItems.length * 0.6) / 60)}~{Math.ceil((pendingItems.length * 1.2) / 60)}{" "}
              分钟。也可以直接创建，剩余歌曲会自动转入后台搜索，不阻塞当前操作。
            </div>
            <Button size="sm" variant="flat" onPress={handleSearchRemaining}>
              立即在弹窗内搜索补全
            </Button>
          </div>
        ) : null}
        {failedItems.length
          ? renderUnmatchedSection(failedItems, "以下歌曲搜索请求失败（可能被 B 站风控），请稍后重试或手动搜索")
          : null}
        {lowScoreItems.length
          ? renderUnmatchedSection(lowScoreItems, "以下歌曲搜索不到或匹配度过低，请手动搜索")
          : null}
      </div>
    );
  };

  const renderMatchedList = (matched: MatchResultItem[]) => {
    if (!matched.length) {
      return <div className="text-foreground-400 text-xs">匹配列表已清空，可关闭后重新匹配。</div>;
    }
    return (
      <div className="space-y-2">
        <div className="text-foreground-400 text-sm">匹配到的 B 站歌曲（可试听后决定是否收藏）</div>
        <div className="rounded-small bg-default-100/60 max-h-[280px] overflow-auto p-2">
          {matched.map((item, index) => {
            const isCurrent = Boolean(item.bvid) && currentPlayBvid === item.bvid;
            return (
              <div
                key={`${item.song.sourceId ?? ""}-${item.song.title}-${item.song.artist}-${item.song.duration ?? ""}-${index}`}
                className="border-default-200/50 flex items-center justify-between gap-2 border-b py-1.5 last:border-b-0"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm">{item.song.title}</div>
                  <div className="text-foreground-400 truncate text-xs">
                    {item.biliTitle}
                    {item.biliAuthor ? ` · ${item.biliAuthor}` : ""}
                  </div>
                </div>
                <div className="flex flex-none items-center gap-1">
                  <span
                    className={`mr-1 text-xs ${item.source === "rhea" || item.source === "season" ? "text-success" : "text-foreground-400"}`}
                  >
                    {item.sourceLabel ||
                      (item.source === "rhea"
                        ? "Rhea_music（本地优先）"
                        : item.source === "season"
                          ? "高置信源（本地优先）"
                          : "B 站全站搜索")}
                  </span>
                  <span className="text-foreground-400 mr-1 text-xs">{item.score.toFixed(2)}</span>
                  <IconButton
                    size="sm"
                    variant="light"
                    color={isCurrent && isPlaying ? "primary" : "default"}
                    tooltip={isCurrent ? (isPlaying ? "暂停试听" : "播放试听") : "试听"}
                    onPress={() => handlePreview(item)}
                  >
                    {isCurrent && isPlaying ? <RiPauseFill size={16} /> : <RiPlayFill size={16} />}
                  </IconButton>
                  <IconButton
                    size="sm"
                    variant="light"
                    color="default"
                    tooltip="从列表移除（不收藏这首）"
                    onPress={() => handleRemoveMatched(item)}
                  >
                    <RiCloseLine size={16} />
                  </IconButton>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <Modal
      radius="md"
      size="lg"
      scrollBehavior="inside"
      isOpen={isOpen}
      onOpenChange={handleOpenChange}
      isDismissable={!matching && !creating}
      disableAnimation
    >
      <ModalContent>
        <ModalHeader className="py-3">导入外部歌单</ModalHeader>
        <ModalBody className="min-h-0 space-y-4">
          {phase === "input" ? (
            <>
              <Tabs
                aria-label="输入方式"
                selectedKey={inputMode}
                onSelectionChange={key => setInputMode(key as InputMode)}
                classNames={{
                  cursor: "rounded-medium",
                  tabList: "bg-default-200/80 dark:bg-default-100/10",
                }}
                radius="md"
                size="sm"
                variant="solid"
                fullWidth
              >
                <Tab key="link" title="歌单链接">
                  <Input
                    label="歌单链接"
                    labelPlacement="outside"
                    placeholder="粘贴网易云 / QQ 音乐 / 酷狗歌单链接"
                    value={linkValue}
                    onValueChange={setLinkValue}
                    onKeyDown={event => {
                      if (event.key === "Enter") void handleFetch();
                    }}
                    startContent={<RiImportLine size={16} className="text-foreground-400" />}
                    isDisabled={loading}
                  />
                  <p className="text-foreground-400 mt-2 text-xs">
                    网易云（music.163.com/#/playlist?id=…）、QQ
                    音乐（y.qq.com/n/ryqq/playlist/…）；酷狗支持网页版歌单地址（…/yy/special/single/…）与收藏列表分享链接（m.kugou.com/songlist/gcid_…，仅展示分享页前
                    10 首预览）
                  </p>
                </Tab>
                <Tab key="manual" title="手动输入">
                  <Textarea
                    label="歌曲列表"
                    labelPlacement="outside"
                    placeholder={"每行一首，格式「歌名 - 歌手」\n例如：\n夜曲 - 周杰伦\n稻香 - 周杰伦"}
                    value={manualValue}
                    onValueChange={setManualValue}
                    minRows={6}
                    isDisabled={loading}
                  />
                </Tab>
              </Tabs>
              <Button color="primary" onPress={handleFetch} isLoading={loading}>
                获取歌单
              </Button>
            </>
          ) : null}

          {phase === "preview" && playlist ? (
            <div className="space-y-3">
              <div className="flex gap-3">
                {playlist.coverUrl ? (
                  <Image radius="md" src={playlist.coverUrl} alt={playlist.title} width={100} height={100} />
                ) : null}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate font-medium">{playlist.title}</div>
                  <div className="text-foreground-400 text-xs">
                    {getExternalSourceLabel(playlist.source)} · {playlist.itemCount} 首
                    {playlist.totalCount !== undefined && playlist.totalCount > playlist.itemCount
                      ? playlist.previewOnly
                        ? `（分享页仅展示前 ${playlist.itemCount} 首预览，歌单共 ${playlist.totalCount} 首）`
                        : `（歌单共 ${playlist.totalCount} 首，实际获取 ${playlist.itemCount} 首，部分可能已下架或无版权）`
                      : ""}
                  </div>
                  {playlist.intro ? (
                    <div className="text-foreground-400 line-clamp-2 text-xs">{playlist.intro}</div>
                  ) : null}
                  {playlist.notice ? (
                    <div className="text-warning text-xs leading-relaxed">{playlist.notice}</div>
                  ) : null}
                </div>
              </div>
              <div className="text-foreground-400 text-xs">
                {playlist.items.length < DIRECT_SEARCH_PLAYLIST_LIMIT
                  ? `共 ${playlist.items.length} 首（少于 ${DIRECT_SEARCH_PLAYLIST_LIMIT} 首），点击后优先用 Rhea 主页与高置信源缓存本地匹配，剩余直接在全站搜索。`
                  : `共 ${playlist.items.length} 首：先在高置信源本地匹配（秒级），创建后剩余歌曲会自动在后台全站搜索补全。`}
              </div>
              <Button color="primary" onPress={handleMatch}>
                开始匹配
              </Button>
            </div>
          ) : null}

          {phase === "matching" ? (
            <div className="flex flex-col items-center justify-center gap-4 py-6">
              <Spinner color="primary" label="匹配中" />
              {renderProgressBar(matchProgress, "正在匹配歌曲")}
            </div>
          ) : null}

          {phase === "result" && matchResult ? (
            <div className="space-y-4">
              <div className="flex items-center justify-between text-sm">
                <span className="text-foreground-400">
                  共 {playlist?.itemCount ?? matchResult.matched.length + matchResult.unmatched.length} 首，匹配成功{" "}
                  {matchResult.matched.length} 首
                </span>
                {matchResult.unmatched.some(item => item.pendingSearch) ? (
                  <span className="text-primary">
                    待全站搜索 {matchResult.unmatched.filter(item => item.pendingSearch).length} 首
                  </span>
                ) : matchResult.unmatched.length ? (
                  <span className="text-warning">未匹配 {matchResult.unmatched.length} 首</span>
                ) : (
                  <span className="text-success flex items-center gap-1">
                    <RiCheckLine size={14} /> 全部匹配
                  </span>
                )}
              </div>

              <div className="border-warning-400/40 bg-warning-400/10 rounded-medium flex items-start gap-2 border p-3">
                <RiErrorWarningLine size={16} className="text-warning mt-0.5 flex-none" />
                <div className="space-y-1">
                  <div className="text-warning text-sm font-medium">匹配结果基于关键词，可能存在误差</div>
                  <div className="text-foreground-400 text-xs">
                    系统按歌名、歌手、版本与时长相似度自动匹配 B
                    站视频，同名歌曲、翻唱或搬运可能匹配错误，请先试听核对。
                    {backgroundPendingCount
                      ? ` 创建后，剩余 ${backgroundPendingCount} 首会自动在后台继续全站搜索补全。`
                      : ""}
                  </div>
                  {!bbpToken && user?.isLogin ? (
                    <div className="text-foreground-400 text-xs">
                      当前未登录 BBPlayer，会创建 B 站收藏夹；B 站收藏接口容易触发限速。登录 BBPlayer
                      后可直接创建共享歌单，不走 B 站收藏接口。
                    </div>
                  ) : null}
                </div>
              </div>

              {matchResult.unmatched.some(item => item.searchFailed) ? (
                <Button size="sm" variant="flat" color="warning" onPress={handleRetryFailed}>
                  重试搜索失败的 {matchResult.unmatched.filter(item => item.searchFailed).length} 首
                </Button>
              ) : null}

              {renderUnmatchedBlock(matchResult.unmatched)}
              {renderMatchedList(matchResult.matched)}
            </div>
          ) : null}

          {phase === "done" && created ? (
            <div className="space-y-4">
              <div className="border-success-400/40 bg-success-400/10 rounded-medium flex items-start gap-2 border p-3">
                <RiCheckLine size={18} className="text-success mt-0.5 flex-none" />
                <div className="space-y-1">
                  <div className="font-medium">
                    {created.target === "bbplayer" ? "BBPlayer 歌单" : "收藏夹"}「{created.title}」已创建
                  </div>
                  <div className="text-foreground-400 text-xs">
                    正在后台写入 {matchResult?.matched.length ?? 0} 首歌曲到
                    {created.target === "bbplayer" ? "歌单" : "收藏夹"}
                    {backgroundPendingCount ? `，并继续搜索补全剩余 ${backgroundPendingCount} 首` : ""}。
                    可以关闭弹窗继续使用软件，左侧列表旁的黄色感叹号可查看进度。
                  </div>
                </div>
              </div>
              {backgroundPendingCount ? (
                <div className="border-warning-400/40 bg-warning-400/10 rounded-medium flex items-start gap-2 border p-3">
                  <RiErrorWarningLine size={16} className="text-warning mt-0.5 flex-none" />
                  <div className="space-y-1">
                    <div className="text-warning text-sm font-medium">后台搜索补全已启动</div>
                    <div className="text-foreground-400 text-xs">
                      剩余 {backgroundPendingCount}{" "}
                      首正在后台继续全站搜索，不阻塞当前操作。运行期间左侧列表旁会显示黄色感叹号，
                      点击即可查看每首歌匹配到的 B 站视频并试听。
                    </div>
                  </div>
                </div>
              ) : null}
              {matchResult?.unmatched.length ? (
                <div className="text-foreground-400 text-xs">
                  仍有 {matchResult.unmatched.length} 首未匹配，可在歌单/收藏夹旁的匹配详情页查看候选或手动搜索。
                </div>
              ) : null}
            </div>
          ) : null}
        </ModalBody>
        {phase === "preview" || phase === "result" || phase === "done" ? (
          <ModalFooter>
            {phase === "preview" ? (
              <Button variant="light" onPress={handleBackToInput} isDisabled={loading}>
                取消
              </Button>
            ) : phase === "result" ? (
              <>
                <Button variant="light" onPress={handleBackToPreview} isDisabled={creating}>
                  取消
                </Button>
                <Button
                  color="primary"
                  onPress={handleCreateFavFolder}
                  isLoading={creating}
                  isDisabled={!matchResult?.matched.length}
                >
                  {bbpToken ? "创建 BBPlayer 歌单" : "创建收藏夹"}（{matchResult?.matched.length ?? 0} 首）
                </Button>
              </>
            ) : (
              <Button color="primary" onPress={() => handleOpenChange(false)}>
                完成
              </Button>
            )}
          </ModalFooter>
        ) : null}
      </ModalContent>
    </Modal>
  );
};

export default ExternalPlaylistModal;
