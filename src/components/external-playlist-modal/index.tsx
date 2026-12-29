import { useEffect, useState } from "react";

import { Button, Chip, Input, Progress, Spinner, Tab, Tabs, Textarea, addToast } from "@heroui/react";
import { RiCheckLine, RiErrorWarningLine, RiImportLine } from "@remixicon/react";

import {
  getExternalSourceLabel,
  parseExternalPlaylistLink,
  parseManualPlaylistText,
} from "@/common/utils/external-playlist";
import ExternalImportResultTable, { type ExternalMatchRow } from "@/components/external-import-result-table";
import Image from "@/components/image";
import { fetchExternalPlaylist } from "@/service/external-playlist";
import { startExternalPlaylistBackgroundSearch } from "@/service/external-playlist-background";
import { createExternalBbpPlaylist } from "@/service/external-playlist-bbp";
import { createExternalFavFolder } from "@/service/external-playlist-fav";
import {
  DIRECT_SEARCH_PLAYLIST_LIMIT,
  hasValidRheaCache,
  matchExternalPlaylist,
  type MatchResultItem,
} from "@/service/external-playlist-match";
import { hasValidTrustedSourceCache } from "@/service/trusted-sources";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";
import { useFavoritesStore } from "@/store/favorite";
import { useUser } from "@/store/user";

interface Props {
  onFinished?: () => void;
  onBusyChange?: (busy: boolean) => void;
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

const buildResultRows = (result: {
  matched: MatchResultItem[];
  unmatched: MatchResultItem[];
  removed: MatchResultItem[];
}): ExternalMatchRow[] => {
  const rows: ExternalMatchRow[] = [];
  result.matched.forEach((item, index) => {
    rows.push({
      key: `matched-${item.bvid || item.aid}-${index}`,
      title: item.song.title,
      artist: item.song.artist,
      state: "success",
      result: {
        videoTitle: item.biliTitle,
        author: item.biliAuthor || undefined,
        sourceLabel: item.sourceLabel,
      },
    });
  });
  result.unmatched.forEach((item, index) => {
    const key = `unmatched-${item.song.sourceId ?? ""}-${index}`;
    if (item.searchFailed) {
      rows.push({ key, title: item.song.title, artist: item.song.artist, state: "problem", reason: "搜索请求失败" });
    } else if (item.pendingSearch) {
      rows.push({ key, title: item.song.title, artist: item.song.artist, state: "waiting" });
    } else {
      rows.push({
        key,
        title: item.song.title,
        artist: item.song.artist,
        state: "problem",
        reason: "未匹配到可信结果",
      });
    }
  });
  result.removed.forEach((item, index) => {
    rows.push({
      key: `removed-${item.song.sourceId ?? ""}-${index}`,
      title: item.song.title,
      artist: item.song.artist,
      state: "removed",
      reason: "已移除，未导入",
    });
  });
  return rows;
};

const ExternalPlaylistImportFlow = ({ onFinished, onBusyChange }: Props) => {
  const user = useUser(state => state.user);
  const bbpToken = useBBPTokenStore(state => state.token);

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

  const busy = matching || creating;

  useEffect(() => {
    onBusyChange?.(busy);
    return () => {
      if (busy) onBusyChange?.(false);
    };
  }, [busy, onBusyChange]);

  const resetState = () => {
    setPhase("input");
    setLinkValue("");
    setManualValue("");
    setPlaylist(null);
    setMatchProgress(null);
    setMatchResult(null);
    setCreated(null);
  };

  /** 完成导入流程：重置本地状态并通知父级关闭弹窗 */
  const handleFinish = () => {
    resetState();
    setMatching(false);
    setCreating(false);
    setLoading(false);
    onFinished?.();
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
        description: "结果可能存在误差，创建后自动后台搜索补全",
        color: "warning",
      });
    } catch (error: any) {
      setPhase("preview");
      addToast({ title: "匹配失败", description: error?.message || "请稍后重试", color: "danger" });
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

      setCreated(createdTarget);
      setPhase("done");
      // 收藏夹/歌单本身已经创建完成，歌曲写入与后续全站搜索都放到后台执行，不阻塞弹窗和主界面
      void startExternalPlaylistBackgroundSearch(taskKey);

      addToast({
        title: createdTarget.target === "bbplayer" ? "BBPlayer 歌单创建成功" : "收藏夹创建成功",
        description: `${matchResult.matched.length} 首导入中，完成后自动弹出结果`,
        color: "success",
      });
    } catch (error: any) {
      addToast({ title: "创建失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setCreating(false);
    }
  };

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

  const pendingCount = matchResult?.unmatched.filter(item => item.pendingSearch && !item.searchFailed).length ?? 0;
  const searchFailedCount = matchResult?.unmatched.filter(item => item.searchFailed).length ?? 0;
  const lowScoreCount = matchResult?.unmatched.filter(item => !item.pendingSearch && !item.searchFailed).length ?? 0;
  const backgroundPendingCount = pendingCount + searchFailedCount;

  return (
    <div className="space-y-4">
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
                  if (event.key === "Enter") {
                    event.preventDefault();
                    void handleFetch();
                  }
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
          <div className="flex justify-end">
            <Button color="primary" onPress={handleFetch} isLoading={loading}>
              获取歌单
            </Button>
          </div>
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
              {playlist.intro ? <div className="text-foreground-400 line-clamp-2 text-xs">{playlist.intro}</div> : null}
              {playlist.notice ? <div className="text-warning text-xs leading-relaxed">{playlist.notice}</div> : null}
            </div>
          </div>
          <div className="text-foreground-400 text-xs">
            共 {playlist.items.length} 首
            {playlist.items.length >= DIRECT_SEARCH_PLAYLIST_LIMIT
              ? "，先本地匹配，创建后剩余自动后台搜索"
              : "，将直接搜索匹配"}
          </div>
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
          <div className="flex flex-wrap items-center gap-2">
            <Chip size="sm" variant="flat" color="success">
              成功 {matchResult.matched.length}
            </Chip>
            <Chip size="sm" variant="flat" color="primary">
              待后台搜索 {pendingCount}
            </Chip>
            <Chip size="sm" variant="flat" color="warning">
              搜索失败 {searchFailedCount}
            </Chip>
            <Chip size="sm" variant="flat" color="default">
              未匹配 {lowScoreCount}
            </Chip>
          </div>

          <div className="border-warning-400/40 bg-warning-400/10 rounded-medium flex items-start gap-2 border p-3">
            <RiErrorWarningLine size={16} className="text-warning mt-0.5 flex-none" />
            <div className="space-y-1">
              <div className="text-warning text-sm font-medium">需要注意</div>
              <div className="text-foreground-400 text-xs">
                按歌名、歌手、时长自动匹配，同名歌、翻唱可能匹配错，创建后可试听核对。
                {matchResult.unmatched.some(item => item.pendingSearch)
                  ? `剩余 ${backgroundPendingCount} 首创建后在后台自动搜索。`
                  : ""}
              </div>
              {!bbpToken && user?.isLogin ? (
                <div className="text-foreground-400 text-xs">未登录 BBPlayer，将创建 B 站收藏夹，容易触发限速。</div>
              ) : null}
            </div>
          </div>

          {searchFailedCount ? (
            <Button size="sm" variant="flat" color="warning" onPress={handleRetryFailed}>
              重试搜索失败的 {searchFailedCount} 首
            </Button>
          ) : null}

          <ExternalImportResultTable rows={buildResultRows(matchResult)} />
        </div>
      ) : null}

      {phase === "done" && created ? (
        <div className="border-success-400/40 bg-success-400/10 rounded-medium flex items-start gap-2 border p-3">
          <RiCheckLine size={18} className="text-success mt-0.5 flex-none" />
          <div className="space-y-1">
            <div className="font-medium">「{created.title}」已创建</div>
            <div className="text-foreground-400 text-xs">导入在后台进行，可关闭窗口；完成后会自动弹出导入结果。</div>
          </div>
        </div>
      ) : null}

      {phase === "preview" || phase === "result" || phase === "done" ? (
        <div className="flex items-center justify-end gap-2">
          {phase === "preview" ? (
            <>
              <Button color="primary" onPress={handleMatch}>
                开始匹配
              </Button>
              <Button variant="flat" color="default" onPress={handleBackToInput} isDisabled={loading}>
                取消
              </Button>
            </>
          ) : phase === "result" ? (
            <>
              <Button
                color="primary"
                onPress={handleCreateFavFolder}
                isLoading={creating}
                isDisabled={!matchResult?.matched.length}
              >
                创建收藏夹
              </Button>
              <Button variant="flat" color="default" onPress={handleBackToPreview} isDisabled={creating}>
                取消
              </Button>
            </>
          ) : (
            <Button color="primary" onPress={handleFinish}>
              完成
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
};

export { ExternalPlaylistImportFlow };
