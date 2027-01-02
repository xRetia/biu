import { useEffect, useRef, useState, type ChangeEventHandler } from "react";

import { Button, Chip, Input, Progress, Spinner, Tab, Tabs, Textarea, addToast } from "@heroui/react";
import {
  RiCheckLine,
  RiCloseLine,
  RiErrorWarningLine,
  RiExternalLinkLine,
  RiFileTextLine,
  RiImportLine,
} from "@remixicon/react";

import {
  getExternalSourceLabel,
  parseManualPlaylistText,
  parsePlaylistOutJson,
} from "@/common/utils/external-playlist";
import ExternalImportResultTable, { type ExternalMatchRow } from "@/components/external-import-result-table";
import Image from "@/components/image";
import {
  checkKugouLoginQr,
  fetchExternalPlaylistFromLink,
  fetchKugouLoginQr,
  PLAYLIST_OUT_HOME_URL,
} from "@/service/external-playlist";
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
import { useKugouAuthStore } from "@/store/kugou-auth";
import { useUser } from "@/store/user";

interface Props {
  onFinished?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

type Phase = "input" | "preview" | "matching" | "result" | "done";
type InputMode = "link" | "manual";
type KugouLoginViewStatus = "idle" | "loading" | "waiting" | "scanned" | "success" | "expired" | "failed" | "error";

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
  const kugouToken = useKugouAuthStore(state => state.token);
  const kugouUserId = useKugouAuthStore(state => state.userid);
  const setKugouAuth = useKugouAuthStore(state => state.setAuth);
  const clearKugouAuth = useKugouAuthStore(state => state.clear);
  const kugouLoggedIn = Boolean(kugouToken && kugouUserId);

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
  const [kugouQr, setKugouQr] = useState<KugouLoginQrSession | null>(null);
  const [kugouLoginStatus, setKugouLoginStatus] = useState<KugouLoginViewStatus>("idle");
  const [kugouLoginLoading, setKugouLoginLoading] = useState(false);
  const jsonInputRef = useRef<HTMLInputElement>(null);

  const busy = matching || creating;
  const kugouQrCode = kugouQr?.qrcode;

  useEffect(() => {
    onBusyChange?.(busy);
    return () => {
      if (busy) onBusyChange?.(false);
    };
  }, [busy, onBusyChange]);

  useEffect(() => {
    if (!kugouQrCode) return;

    let stopped = false;
    let timer: number | undefined;

    const poll = async () => {
      try {
        const result = await checkKugouLoginQr(kugouQrCode);
        if (stopped) return;

        if (result.status === "success") {
          if (!result.token || !result.userid) {
            setKugouLoginStatus("failed");
            setKugouQr(null);
            addToast({ title: "酷狗登录失败", description: "登录结果缺少凭证，请重新获取二维码", color: "danger" });
            return;
          }
          setKugouAuth(result.token, result.userid);
          setKugouQr(null);
          setKugouLoginStatus("idle");
          addToast({
            title: "酷狗登录成功",
            description: "重新获取酷狗歌单即可导入完整曲目",
            color: "success",
          });
          return;
        }

        setKugouLoginStatus(result.status);
        if (result.status === "expired" || result.status === "failed") {
          setKugouQr(null);
          addToast({
            title: result.status === "expired" ? "酷狗二维码已过期" : "酷狗登录失败",
            description: result.message || "请重新获取二维码",
            color: "warning",
          });
          return;
        }
        timer = window.setTimeout(() => void poll(), 2000);
      } catch (error: any) {
        if (stopped) return;
        setKugouQr(null);
        setKugouLoginStatus("error");
        addToast({ title: "酷狗登录失败", description: error?.message || "请稍后重试", color: "danger" });
      }
    };

    void poll();
    return () => {
      stopped = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [kugouQrCode, setKugouAuth]);

  const resetState = () => {
    setPhase("input");
    setLinkValue("");
    setManualValue("");
    setPlaylist(null);
    setMatchProgress(null);
    setMatchResult(null);
    setCreated(null);
    setKugouQr(null);
    setKugouLoginStatus("idle");
    setKugouLoginLoading(false);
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

  const openKugouLogin = async () => {
    setKugouQr(null);
    setKugouLoginLoading(true);
    setKugouLoginStatus("loading");
    try {
      const session = await fetchKugouLoginQr();
      setKugouQr(session);
      setKugouLoginStatus("waiting");
    } catch (error: any) {
      setKugouQr(null);
      setKugouLoginStatus("error");
      addToast({ title: "获取酷狗二维码失败", description: error?.message || "请稍后重试", color: "danger" });
    } finally {
      setKugouLoginLoading(false);
    }
  };

  const closeKugouLogin = () => {
    setKugouQr(null);
    setKugouLoginStatus("idle");
  };

  const handleKugouLogout = () => {
    clearKugouAuth();
    closeKugouLogin();
    addToast({ title: "已退出酷狗", color: "success" });
  };

  const getKugouLoginStatusText = () => {
    switch (kugouLoginStatus) {
      case "loading":
        return "正在获取二维码…";
      case "waiting":
        return "等待使用酷狗 App 扫码";
      case "scanned":
        return "已扫码，请在手机上确认";
      case "success":
        return "登录成功";
      case "expired":
        return "二维码已过期，请刷新后重试";
      case "failed":
        return "登录失败，请刷新后重试";
      case "error":
        return "获取二维码失败，请稍后重试";
      default:
        return "";
    }
  };

  const handleJsonFileChange: ChangeEventHandler<HTMLInputElement> = async event => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    setLoading(true);
    try {
      const parsed = parsePlaylistOutJson(await file.text());
      setPlaylist(parsed);
      setPhase("preview");
    } catch (error: any) {
      addToast({
        title: "导入 JSON 失败",
        description: error?.message || "文件解析失败，请检查文件格式",
        color: "danger",
      });
    } finally {
      setLoading(false);
    }
  };

  const handleFetch = async () => {
    if (inputMode === "link") {
      if (!linkValue.trim()) {
        addToast({ title: "请输入歌单链接", color: "warning" });
        return;
      }

      setLoading(true);
      try {
        const auth = kugouToken && kugouUserId ? { token: kugouToken, userid: kugouUserId } : undefined;
        const result = await fetchExternalPlaylistFromLink(linkValue, auth);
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
    closeKugouLogin();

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

  const renderKugouLoginPanel = () => {
    if (!kugouQr && kugouLoginStatus === "idle") return null;

    return (
      <div className="border-divider rounded-medium space-y-3 border p-3">
        <div className="flex items-center justify-between gap-2">
          <div className="text-sm font-medium">酷狗扫码登录</div>
          <Button isIconOnly size="sm" variant="light" aria-label="关闭酷狗登录" onPress={closeKugouLogin}>
            <RiCloseLine size={16} />
          </Button>
        </div>
        <div className="flex gap-3">
          <div className="bg-default-100 flex h-36 w-36 flex-none items-center justify-center overflow-hidden rounded-md">
            {kugouQr?.qrcodeImg ? (
              <img src={kugouQr.qrcodeImg} alt="酷狗登录二维码" className="h-36 w-36 object-contain" />
            ) : kugouLoginStatus === "loading" ? (
              <Spinner size="sm" color="primary" />
            ) : (
              <RiErrorWarningLine size={28} className="text-warning" />
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-2">
            <p className="text-foreground-400 text-xs leading-relaxed">
              使用酷狗 App 扫码登录。登录后重新获取酷狗普通歌单，可拿全完整曲目；不登录只能获取前 10 首预览。
            </p>
            <p className="text-foreground-400 text-xs">{getKugouLoginStatusText()}</p>
            <Button size="sm" variant="flat" onPress={() => void openKugouLogin()} isLoading={kugouLoginLoading}>
              刷新二维码
            </Button>
          </div>
        </div>
      </div>
    );
  };

  const pendingCount = matchResult?.unmatched.filter(item => item.pendingSearch && !item.searchFailed).length ?? 0;
  const searchFailedCount = matchResult?.unmatched.filter(item => item.searchFailed).length ?? 0;
  const lowScoreCount = matchResult?.unmatched.filter(item => !item.pendingSearch && !item.searchFailed).length ?? 0;
  const backgroundPendingCount = pendingCount + searchFailedCount;

  return (
    <div className="space-y-4">
      {phase !== "input" && renderKugouLoginPanel()}
      {phase === "input" ? (
        <>
          <div className="bg-danger/10 rounded-medium flex items-start gap-2 p-3">
            <RiErrorWarningLine size={16} className="text-danger mt-0.5 flex-none" />
            <div className="space-y-1">
              <div className="text-danger text-sm font-medium">支持多平台歌单</div>
              <div className="text-foreground-400 text-xs leading-relaxed">
                网易云、QQ 音乐、酷狗、酷我、汽水、咪咕、Spotify、Apple Music、YouTube
                音乐的歌单链接、分享短链或分享文本，统一由 PlaylistOut 解析。
              </div>
              <div className="text-foreground-400 text-xs leading-relaxed">
                酷狗登录后可导入完整歌单；酷狗收藏列表分享链接（m.kugou.com/songlist/gcid_…）仅展示前 10 首预览。
              </div>
            </div>
          </div>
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
                placeholder="粘贴外部歌单链接或分享文本"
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
          <div className="space-y-1.5">
            <div className="text-sm font-medium">通过 PlaylistOut 导入</div>
            <p className="text-foreground-400 text-xs">导入 PlaylistOut 导出的 JSON，或前往 PlaylistOut 获取歌单链接</p>
            <div className="flex gap-2">
              <input
                ref={jsonInputRef}
                type="file"
                accept=".json,application/json"
                hidden
                onChange={handleJsonFileChange}
              />
              <Button
                variant="flat"
                startContent={<RiExternalLinkLine size={16} />}
                onPress={() => void window.electron.openExternal(PLAYLIST_OUT_HOME_URL)}
              >
                前往 PlaylistOut
              </Button>
              <Button
                variant="flat"
                startContent={<RiFileTextLine size={16} />}
                onPress={() => jsonInputRef.current?.click()}
                isDisabled={loading}
              >
                导入 JSON
              </Button>
            </div>
          </div>
          {renderKugouLoginPanel()}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {kugouLoggedIn ? (
              <>
                <span className="text-success text-xs">酷狗已登录</span>
                <Button variant="light" onPress={handleKugouLogout}>
                  退出酷狗
                </Button>
              </>
            ) : (
              <Button onPress={() => void openKugouLogin()} isLoading={kugouLoginLoading}>
                登录酷狗 (可选)
              </Button>
            )}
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
                    ? `（仅展示前 ${playlist.itemCount} 首预览，歌单共 ${playlist.totalCount} 首）`
                    : `（歌单共 ${playlist.totalCount} 首，实际获取 ${playlist.itemCount} 首，部分可能已下架或无版权）`
                  : ""}
              </div>
              {playlist.intro ? <div className="text-foreground-400 line-clamp-2 text-xs">{playlist.intro}</div> : null}
              {playlist.notice ? <div className="text-warning text-xs leading-relaxed">{playlist.notice}</div> : null}
            </div>
          </div>
          {playlist.source === "kugou" && playlist.previewOnly ? (
            <div className="border-warning-400/40 bg-warning-400/10 rounded-medium flex flex-wrap items-center justify-between gap-2 border p-2.5">
              <div className="text-foreground-400 flex-1 basis-64 text-xs leading-relaxed">
                {kugouLoggedIn
                  ? "已登录酷狗，点击按钮重新获取完整歌单。"
                  : `酷狗未登录只能获取前 ${playlist.itemCount} 首预览，登录后可导入完整歌单。`}
              </div>
              <Button
                size="sm"
                variant="flat"
                color="warning"
                isDisabled={loading}
                isLoading={kugouLoginLoading}
                onPress={() => {
                  if (kugouLoggedIn) {
                    void handleFetch();
                  } else {
                    void openKugouLogin();
                  }
                }}
              >
                {kugouLoggedIn ? "重新获取完整歌单" : "登录酷狗"}
              </Button>
            </div>
          ) : null}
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
