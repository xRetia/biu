import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { addToast, Spinner, useDisclosure } from "@heroui/react";
import { RiCharacterRecognitionLine, RiTBoxLine, RiTranslate } from "@remixicon/react";
import clsx from "classnames";
import { debounce } from "es-toolkit";

import type { WebPlayerParams } from "@/service/web-player";

import { postDesktopLyricsOffset } from "@/common/utils/desktop-lyrics";
import { canReuseCachedLyrics, getLyricBindingKey } from "@/common/utils/lyrics-binding";
import {
  broadcastLyricsCacheRefresh,
  readLyricsCacheByKey,
  readLyricsCacheEntry,
  saveWordUpgrade,
  updateLyricsCacheByKey,
} from "@/common/utils/lyrics-cache";
import { postLyricsOffset } from "@/common/utils/mini-player";
import { escapeHtml, sanitizeRubyHtml } from "@/common/utils/str";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";
import { audio, usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";
import { useSettings } from "@/store/settings";
import { warmupTranslationToken } from "@/tauri/translate";

import IconButton from "../icon-button";
import LyricsSearchModal from "../lyrics-search-modal";
import FontSizeControl from "./font-size-control";
import {
  ensureLyricsTranslation,
  getExternalPlaylistBoundLyrics,
  getLyricsAuto,
  hasWordTiming,
  parseLrcToLines,
  serializeLrcToText,
  setKugouKrcEnabled,
  upgradeCachedLyricsToWordsWithStatus,
  wordUpgradeSourceKey,
} from "./get-lyrics";
import { isJapaneseLyrics } from "./kana";
import { fileUrlToPath, resolveLocalLyrics, songLyricsCacheKey } from "./local-lyrics";
import OffsetControl from "./offset-control";
import UtilityControls from "./utility-controls";
import { useVideoTask } from "./video/one-click";
import QuickVideoButton from "./video/quick-button";

type PlayItem = ReturnType<ReturnType<typeof usePlayList.getState>["getPlayItem"]>;

/** 当前歌曲是否有可写的歌词缓存：本地歌曲走 local-<id>，在线歌曲需要合法的 bvid + 数字 cid */
const hasLyricsCacheTarget = (playItem: PlayItem) => {
  if (!songLyricsCacheKey(playItem)) return false;
  if (playItem?.source === "local") return true;
  const cid = playItem?.cid ? Number(playItem.cid) : undefined;
  return cid !== undefined && !Number.isNaN(cid);
};

const activeTextBase = "text-white drop-shadow-[0_4px_24px_rgba(0,0,0,0.35)]";

const DEFAULT_FONT_SIZE = 20;
const NO_LINES: LyricLine[] = [];
const DEFAULT_OFFSET = 0;
/** 用户停止滚动/触摸后回正到当前行的延迟 */
const USER_SCROLL_RECENTER_DELAY_MS = 2000;

/** 逐字扫光：未唱到的字的不透明度，唱到时从它过渡到 1 */
const SWEEP_DIM_OPACITY = 0.4;
const SWEEP_CJK_PATTERN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

interface SweepUnit {
  text: string;
  start: number;
  end: number;
}

/** 逐字扫光的渲染单元：CJK 按单字切，拉丁词保持整体，避免行内把单词拆开 */
function splitSweepUnits(text: string) {
  const chars = Array.from(text);
  if (!chars.some(char => SWEEP_CJK_PATTERN.test(char))) return [text];
  return chars;
}

/**
 * 把一行歌词的词时间摊平成渲染单元的起止时间：
 * 每个词的时长按字数分给它的单元；词与词重叠时截断到下一个词的开始，
 * 只有这样唱到的位置才只会向前走，不会因为某个词的结束时间异常而倒退或提前亮。
 */
function buildSweepUnits(words: LyricWord[]): SweepUnit[] {
  const units: SweepUnit[] = [];

  words.forEach((word, wordIndex) => {
    const nextStart = wordIndex + 1 < words.length ? words[wordIndex + 1].start : Number.POSITIVE_INFINITY;
    let end = word.end > word.start ? word.end : nextStart;
    if (Number.isFinite(nextStart)) end = Math.min(end, nextStart);
    if (!Number.isFinite(end) || end <= word.start) {
      end = word.start + Math.max(120, 60 * Array.from(word.text).length);
    }

    const parts = splitSweepUnits(word.text);
    const weights = parts.map(part => Math.max(Array.from(part).length, 1));
    const totalWeight = weights.reduce((sum, weight) => sum + weight, 0) || 1;
    const span = Math.max(end - word.start, 1);
    let cursor = word.start;

    parts.forEach((part, partIndex) => {
      const duration = span * (weights[partIndex] / totalWeight);
      units.push({ text: part, start: cursor, end: cursor + duration });
      cursor += duration;
    });
  });

  // 行首/行尾空白去掉，与 line.text 的 trim 保持一致
  if (units.length) {
    units[0] = { ...units[0], text: units[0].text.trimStart() };
    const last = units[units.length - 1];
    units[units.length - 1] = { ...last, text: last.text.trimEnd() };
  }

  return units.filter(unit => unit.text.length > 0);
}

/** 检测字符是否为假名（平假名 / 片假名 / 半角片假名） */
const Lyrics = ({
  color,
  centered,
  showControls,
  localOnly,
  onOpenComments,
  onSearchOpenChange,
  onControlsOpenChange,
}: {
  color?: string;
  centered?: boolean;
  showControls?: boolean;
  /** 纯本地入口：只读同目录 .lrc，不联网匹配（本地视频等同目录伴生场景用）。 */
  localOnly?: boolean;
  /** 打开评论面板（仅在线视频曲目提供） */
  onOpenComments?: () => void;
  /** 歌词搜索弹窗开关变化（父级据此隐藏挂在 body 上的频谱，避免盖住弹窗） */
  onSearchOpenChange?: (open: boolean) => void;
  /** 字号/偏移调节弹窗开关变化（父级据此暂停自动隐藏 UI，避免拖动中途控件被卸载） */
  onControlsOpenChange?: (open: boolean) => void;
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const lineRefs = useRef<Record<number, HTMLDivElement | null>>({});
  /** 用户手动滚动/触摸期间暂停自动跟随，停止操作 2 秒后回正到当前行 */
  const userScrollingRef = useRef(false);
  const recenterTimerRef = useRef<number | null>(null);
  const activeIndexRef = useRef(-1);
  const [centerPadding, setCenterPadding] = useState(0);
  const playId = usePlayList(s => s.playId);
  /**
   * 歌词抓取依赖的歌曲标识（bvid-cid / local-<id>）。
   *
   * 队列里的 MV 条目在 `expandPages()` 异步补齐 `cid` 之前没有 `cid`：切歌（自动播下一首）
   * 时抓取 effect 先跑，读到的条目还没有 `cid` 就早退；之后 `cid` 补齐只会更新列表数组，
   * `playId` 没变，不会再抓 —— 表现就是「往后的歌全都没有歌词，切走再切回来才有」。
   * 加了这个 selector，`cid` 一到 key 就从 "" 变成 "bvid-cid"，抓取 effect 随之重跑。
   */
  const lyricsKey = usePlayList(s => songLyricsCacheKey(s.getPlayItem()));
  const currentBvid = usePlayList(s => s.getPlayItem()?.bvid);
  /** 当前歌曲若来自外部歌单导入，监听其原平台歌词绑定；绑定在后台补全完成后到达时要重新抓取 */
  const externalLyricBindingKey = useExternalPlaylistImportStore(s => {
    const binding = currentBvid ? s.bindings[currentBvid] : undefined;
    return binding ? getLyricBindingKey(binding) : "";
  });
  const [savedLyrics, setLyrics] = useState<LyricLine[]>([]);
  const [savedTranslation, setTranslatedLyrics] = useState<LyricLine[]>([]);
  // 视频歌词识别途中先显示已读出的句子。取消或失败后自动回到原歌词，不写缓存也不送去翻译。
  const draft = useVideoTask(s => (s.pending?.key === lyricsKey ? s.pending?.draft : undefined));
  const lyrics: LyricLine[] = draft ?? savedLyrics;
  const translatedLyrics = draft ? NO_LINES : savedTranslation;
  const [offset, setOffset] = useState<number>(DEFAULT_OFFSET);
  const [fontSize, setFontSize] = useState<number>(DEFAULT_FONT_SIZE);
  const showTranslation = useSettings(s => s.showLyricsTranslation);
  const showFurigana = useSettings(s => s.showLyricsFurigana);
  const kugouKrcLyrics = useSettings(s => s.kugouKrcLyrics);
  const updateSettings = useSettings(s => s.update);

  useEffect(() => {
    setKugouKrcEnabled(kugouKrcLyrics);
  }, [kugouKrcLyrics]);
  const [isLoading, setIsLoading] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [isFontSizeOpen, setIsFontSizeOpen] = useState(false);
  const [isOffsetOpen, setIsOffsetOpen] = useState(false);
  const [translationRetryToken, setTranslationRetryToken] = useState(0);
  const translationAttemptRef = useRef<{ signature: string; retryToken: number } | null>(null);

  /**
   * 后台恢复用的歌词抓取账本。
   *
   * 抓取只在 `playId` 变化时触发一次（见下方 effect）。窗口放到后台
   * （`document.hidden`）期间如果正好切歌、或者抓取没跑起来 / 没拿到歌词，
   * 回到前台没有任何重试入口，界面就会一直停在「暂无歌词」。
   * 这里记下这次抓取属于哪首歌、是否跨过后台、是否已结束，回到前台时
   * 据此决定要不要再拉一次。
   */
  const [reloadToken, setReloadToken] = useState(0);
  const cancelLyricsLoad = useRef<(() => void) | null>(null);
  const lyricsRef = useRef<LyricLine[]>([]);
  const lyricsAttemptRef = useRef<{ key: string; completed: boolean; inBackground: boolean } | null>(null);
  /** 本次会话已尝试过后台升级逐字的缓存 key，避免 effect 重跑时重复请求 */
  const wordUpgradeRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    lyricsRef.current = lyrics;
  }, [lyrics]);

  /**
   * 字号/偏移弹窗打开期间，父级不能按「鼠标静止 3 秒」自动隐藏控制栏。
   * Popover 是 body 级 portal，调节时指针停在弹窗上不动很常见，定时器一到
   * 整个控制组（连同 Popover 与滑杆）被卸载，拖动就脱手了。
   */
  const isAdjusting = isFontSizeOpen || isOffsetOpen;
  useEffect(() => {
    onControlsOpenChange?.(isAdjusting);
  }, [isAdjusting, onControlsOpenChange]);
  useEffect(() => {
    return () => onControlsOpenChange?.(false);
  }, [onControlsOpenChange]);

  // 注音缓存：歌词原文 -> ruby HTML 片段
  const furiganaMapRef = useRef<Record<string, string>>({});
  const [furiganaMap, setFuriganaMap] = useState<Record<string, string>>({});

  /** 当前歌词是否为日语（假名占比 ≥ 15%） */
  const isJapanese = useMemo(() => isJapaneseLyrics(lyrics), [lyrics]);

  const [furiganaDictStatus, setFuriganaDictStatus] = useState<
    "unknown" | "ready" | "missing" | "downloading" | "failed"
  >("unknown");
  const [furiganaReadyToken, setFuriganaReadyToken] = useState(0);

  // 开启假名注音时确保词典模块已就绪；缺失时由后端下载并提示「正在下载假名模块中」
  useEffect(() => {
    if (!showFurigana || !isJapanese) return;

    const api = window.electron;
    if (!api.prepareFurigana || !api.getFuriganaStatus) {
      setFuriganaDictStatus("ready");
      return;
    }

    let disposed = false;
    const off = api.onFuriganaStatus?.(next => {
      if (disposed) return;
      setFuriganaDictStatus(next.status);
      if (next.status === "ready") {
        setFuriganaReadyToken(token => token + 1);
      } else if (next.status === "failed") {
        addToast({ color: "danger", title: "假名模块下载失败", description: next.error ?? undefined });
      }
    });

    void api
      .getFuriganaStatus()
      .then(status => {
        if (disposed) return;
        setFuriganaDictStatus(status.status);
        if (status.status === "downloading") return;
        if (status.status === "ready") {
          setFuriganaReadyToken(token => token + 1);
        }
        void api.prepareFurigana?.();
      })
      .catch(() => {
        if (!disposed) setFuriganaDictStatus("ready");
      });

    return () => {
      disposed = true;
      off?.();
    };
  }, [showFurigana, isJapanese]);

  const {
    isOpen: isSearchOpen,
    onOpen: onOpenSearch,
    onClose: onCloseSearch,
    onOpenChange: setIsSearchOpen,
  } = useDisclosure();

  // 通知父级：搜索弹窗是 body 级 Modal，会盖在挂在 body 上的频谱之上，
  // 需要让频谱先隐身，视觉效果才与上游（频谱在抽屉内、天然被盖住）一致。
  useEffect(() => {
    onSearchOpenChange?.(isSearchOpen);
  }, [isSearchOpen, onSearchOpenChange]);

  const parseLrc = useCallback((raw?: string | null) => parseLrcToLines(raw), []);

  useEffect(() => {
    let canceled = false;
    const cancel = () => {
      canceled = true;
    };
    cancelLyricsLoad.current = cancel;
    // 切歌瞬间先清空上一首的歌词：歌词抓取要 100ms~2s（缓存命中除外），
    // 这段空窗期如果继续渲染旧歌词，会按新歌的进度高亮，看起来像"前几秒还是上一首的歌词"。
    setLyrics([]);
    setTranslatedLyrics([]);
    setOffset(DEFAULT_OFFSET);
    setFontSize(DEFAULT_FONT_SIZE);
    // 切歌时清空注音缓存
    furiganaMapRef.current = {};
    setFuriganaMap({});

    const playItem = usePlayList.getState().getPlayItem();
    const songKey = songLyricsCacheKey(playItem);

    /** 旧缓存只有行级歌词时，后台试着用网易云 YRC 升级成逐字歌词并回写缓存 */
    const upgradeCachedWords = (
      item: NonNullable<PlayItem>,
      cacheKey: string,
      cached: MusicLyrics,
      lines: LyricLine[],
      tLines: LyricLine[],
    ) => {
      if (
        !cacheKey ||
        cached.externalSource === "user" ||
        (cached.wordsChecked && cached.wordsCheckedWith === wordUpgradeSourceKey()) ||
        hasWordTiming(lines) ||
        wordUpgradeRef.current.has(cacheKey)
      ) {
        return;
      }
      wordUpgradeRef.current.add(cacheKey);
      void (async () => {
        try {
          const outcome = await upgradeCachedLyricsToWordsWithStatus(lines, tLines, {
            artist: item.ownerName,
            duration: item.duration,
            title: item.pageTitle || item.title,
          });
          if (canceled) return;
          // 超时/网络失败无法确认是否有逐字版本：不写 wordsChecked，下次加载继续重试
          if (!outcome.result && !outcome.conclusive) {
            wordUpgradeRef.current.delete(cacheKey);
            return;
          }
          const upgraded = outcome.result;
          const { applied } = await saveWordUpgrade(
            cacheKey,
            cached,
            wordUpgradeSourceKey(),
            upgraded
              ? {
                  lyrics: serializeLrcToText(upgraded.lyrics),
                  tLyrics: serializeLrcToText(upgraded.tLyrics),
                }
              : undefined,
          );
          if (!applied || !upgraded) return;
          broadcastLyricsCacheRefresh(item.bvid, item.source === "local" ? cacheKey : undefined);
          if (!canceled && songLyricsCacheKey(usePlayList.getState().getPlayItem()) === cacheKey) {
            setLyrics(upgraded.lyrics);
            setTranslatedLyrics(upgraded.tLyrics);
          }
        } catch {
          // 后台升级失败不影响当前歌词
        }
      })();
    };

    const fetchLyrics = async () => {
      if (playItem?.source === "local" && playItem.id) {
        setIsLoading(true);
        const attempt = { key: songKey, completed: false, inBackground: Boolean(document.hidden) };
        lyricsAttemptRef.current = attempt;
        try {
          const cached = await readLyricsCacheByKey(songKey);
          if (canceled) return;
          if (cached) {
            setOffset(typeof cached.offset === "number" ? cached.offset : DEFAULT_OFFSET);
            setFontSize(typeof cached.fontSize === "number" ? cached.fontSize : DEFAULT_FONT_SIZE);
          }
          const result = await resolveLocalLyrics({
            localOnly,
            id: playItem.id,
            audioPath: fileUrlToPath(playItem.audioUrl),
            title: playItem.title,
            artist: playItem.ownerName,
            duration: playItem.duration,
          });
          if (canceled) return;
          setLyrics(result?.lyrics ?? []);
          setTranslatedLyrics(result?.tLyrics ?? []);
        } catch {
          if (canceled) return;
          setLyrics([]);
          setTranslatedLyrics([]);
        } finally {
          if (!canceled) {
            attempt.completed = true;
            attempt.inBackground = attempt.inBackground || Boolean(document.hidden);
            setIsLoading(false);
          }
        }
        return;
      }

      if (!playItem?.cid) {
        setLyrics([]);
        setTranslatedLyrics([]);
        setIsLoading(false);
        return;
      }

      const cidAsNumber = Number(playItem.cid);
      if (Number.isNaN(cidAsNumber)) {
        setLyrics([]);
        setTranslatedLyrics([]);
        setIsLoading(false);
        return;
      }

      setIsLoading(true);

      const attempt = { key: songKey, completed: false, inBackground: Boolean(document.hidden) };
      lyricsAttemptRef.current = attempt;

      try {
        const binding = playItem.bvid ? useExternalPlaylistImportStore.getState().bindings[playItem.bvid] : undefined;
        const rawCached = playItem.bvid ? await readLyricsCacheEntry(playItem.bvid, String(playItem.cid)) : undefined;
        const cached = canReuseCachedLyrics(rawCached, binding ? getLyricBindingKey(binding) : undefined)
          ? rawCached
          : null;
        if (canceled) return;

        // 偏移与字号是用户对这首 B 站视频的显示设置：即使歌词来源变化需要重抓，也沿用这些设置。
        if (rawCached) {
          setOffset(typeof rawCached.offset === "number" ? rawCached.offset : DEFAULT_OFFSET);
          setFontSize(typeof rawCached.fontSize === "number" ? rawCached.fontSize : DEFAULT_FONT_SIZE);
        }

        if (cached) {
          const hasLyrics = Boolean(cached.lyrics);
          const hasTranslated = Boolean(cached.tLyrics);
          if (hasLyrics || hasTranslated) {
            const cachedLines = parseLrc(cached.lyrics);
            const cachedTLines = parseLrc(cached.tLyrics);
            setLyrics(cachedLines);
            setTranslatedLyrics(cachedTLines);
            setIsLoading(false);
            if (playItem) upgradeCachedWords(playItem, songKey, cached, cachedLines, cachedTLines);
            return;
          }
        }

        const params: WebPlayerParams = { cid: cidAsNumber };

        if (playItem.bvid) params.bvid = playItem.bvid;

        const aidAsNumber = playItem.aid ? Number(playItem.aid) : undefined;
        if (aidAsNumber && !Number.isNaN(aidAsNumber)) {
          params.aid = aidAsNumber;
        }

        const keyword = binding?.title || playItem.pageTitle || playItem.title;
        const result = binding
          ? await getExternalPlaylistBoundLyrics({
              binding,
              params,
              keyword,
              bvid: playItem.bvid,
              cid: playItem.cid,
              duration: binding.duration ?? playItem.duration,
              artist: binding.artist || playItem.ownerName,
            })
          : await getLyricsAuto({
              params,
              keyword,
              bvid: playItem.bvid,
              cid: playItem.cid,
              duration: playItem.duration,
              artist: playItem.ownerName,
            });

        if (canceled) return;

        if (!result?.lyrics.length) {
          setLyrics([]);
          setTranslatedLyrics([]);
          return;
        }

        setLyrics(result.lyrics);
        setTranslatedLyrics(result.tLyrics);
      } catch {
        if (canceled) return;
        setLyrics([]);
        setTranslatedLyrics([]);
      } finally {
        if (!canceled) {
          attempt.completed = true;
          attempt.inBackground = attempt.inBackground || Boolean(document.hidden);
          setIsLoading(false);
        }
      }
    };

    // 与缓存读取/平台搜歌并行预热翻译令牌，避免搜到歌词后再串行等一轮令牌请求
    if (!localOnly) warmupTranslationToken();
    void fetchLyrics();

    return cancel;
  }, [parseLrc, playId, lyricsKey, reloadToken, externalLyricBindingKey, kugouKrcLyrics, localOnly]);

  /**
   * 回到前台时检查当前这首歌的歌词抓取账本：
   * - 账本还属于上一首歌（后台期间切歌、抓取 effect 没跑起来）→ 重新抓取
   * - 跨过后台且一条歌词都没有（后台里的抓取失败或没搜到）→ 补拉一次
   * 前台正常完成的抓取不动，抓取成功有歌词的更不重复请求。
   */
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) return;

      const playItem = usePlayList.getState().getPlayItem();
      const key = songLyricsCacheKey(playItem);
      if (!key) return;

      const attempt = lyricsAttemptRef.current;
      // 账本还属于上一首歌（后台期间切歌、抓取 effect 没跑起来）
      const isMissedSong = !attempt || attempt.key !== key;
      // 跨过后台且一条歌词都没有（后台里的抓取失败或没搜到）
      const isEmptyAfterBackground = Boolean(attempt?.inBackground) && !lyricsRef.current.length;

      if (isMissedSong || isEmptyAfterBackground) {
        setReloadToken(count => count + 1);
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => document.removeEventListener("visibilitychange", handleVisibilityChange);
  }, []);

  const lyricsSignature = useMemo(() => lyrics.map(line => `${line.time}:${line.text}`).join("\n"), [lyrics]);

  /**
   * 开启翻译但当前歌词没有译文（旧缓存只存了原文、手动采用无译文歌词、上次机翻失败）时，
   * 经跨窗口单飞补翻并按原行时间戳对齐展示（写回缓存并广播给桌面歌词）。失败不循环重试，重新开关翻译或切歌时再试。
   */
  useEffect(() => {
    if (!showTranslation || draft || isLoading || !lyrics.length || translatedLyrics.length) return;

    const attempted = translationAttemptRef.current;
    if (attempted?.signature === lyricsSignature && attempted.retryToken === translationRetryToken) return;
    translationAttemptRef.current = { signature: lyricsSignature, retryToken: translationRetryToken };

    let disposed = false;
    let settled = false;
    const playItem = usePlayList.getState().getPlayItem();
    const localKey = playItem?.source === "local" ? lyricsKey : undefined;
    void ensureLyricsTranslation(lyricsKey, lyrics, { bvid: playItem?.bvid, localKey }).then(result => {
      settled = true;
      if (disposed || !result.length) return;
      setTranslatedLyrics(prev => (prev.length ? prev : result));
    });

    return () => {
      disposed = true;
      // 视频歌词草稿可能在译文返回前临时顶替显示。恢复原歌词后要能重新取得译文。
      if (!settled) translationAttemptRef.current = null;
    };
  }, [
    showTranslation,
    draft,
    isLoading,
    lyrics,
    translatedLyrics.length,
    lyricsSignature,
    lyricsKey,
    translationRetryToken,
  ]);

  const translationMap = useMemo(() => {
    if (!translatedLyrics?.length) return new Map<number, string>();
    const map = new Map<number, string>();
    translatedLyrics.forEach(item => {
      map.set(item.time, item.text);
    });
    return map;
  }, [translatedLyrics]);

  /**
   * 当前行号：用 rAF 直接读 `audio.currentTime`，而不是等约 4Hz 的 timeupdate。
   * 后者最多会让换行晚 250ms，表现为歌词总慢半拍；只有行号真的变化时才 setState，
   * 重渲染频率仍保持在换行频率。
   */
  useEffect(() => {
    const compute = (seconds: number) => {
      if (!lyrics.length) return -1;
      const currentMs = seconds * 1000 + offset;
      for (let i = lyrics.length - 1; i >= 0; i -= 1) {
        if (currentMs >= lyrics[i].time) return i;
      }
      return 0;
    };

    let lastIndex = -2;
    let rafId = 0;
    const update = () => {
      const seconds =
        typeof audio?.currentTime === "number" && Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : usePlayProgress.getState().currentTime;
      const next = compute(seconds);
      if (next !== lastIndex) {
        lastIndex = next;
        setActiveIndex(next);
      }
    };

    update();
    const tick = () => {
      update();
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);

    return () => cancelAnimationFrame(rafId);
  }, [lyrics, offset]);

  // 当前行的逐字扫光单元：没有逐字时间的歌词为 null，仍按行级高亮
  const activeSweep = useMemo(() => {
    if (activeIndex < 0) return null;
    const words = lyrics[activeIndex]?.words;
    return words?.length ? buildSweepUnits(words) : null;
  }, [activeIndex, lyrics]);

  // 当前行开了假名注音时走 ruby HTML，不渲染逐字 span，rAF 循环也不必启动
  const activeFuriganaHtml =
    showFurigana && isJapanese && activeIndex >= 0 ? furiganaMap[lyrics[activeIndex]?.text] : undefined;
  const sweepActive = Boolean(activeSweep?.length) && !activeFuriganaHtml;

  const sweepRefs = useRef<Array<HTMLSpanElement | null>>([]);

  /**
   * 当前行逐字扫光：每帧按播放位置算每个字的进度，直接改 span 的 opacity，
   * 不走 React 重渲染（和上面的行号订阅一样，避免 60fps 重绘整份歌词列表）。
   * 播放位置直接读 audio.currentTime —— usePlayProgress 走 timeupdate，约 4Hz，不够平滑。
   */
  useEffect(() => {
    if (!sweepActive || !activeSweep?.length) return;

    let rafId = 0;
    let disposed = false;
    const applied: number[] = [];

    const apply = () => {
      const seconds =
        typeof audio?.currentTime === "number" && Number.isFinite(audio.currentTime)
          ? audio.currentTime
          : usePlayProgress.getState().currentTime;
      const posMs = seconds * 1000 + offset;

      for (let i = 0; i < activeSweep.length; i += 1) {
        const node = sweepRefs.current[i];
        if (!node) continue;
        const unit = activeSweep[i];
        const raw = (posMs - unit.start) / Math.max(unit.end - unit.start, 1);
        const progress = raw <= 0 ? 0 : raw >= 1 ? 1 : raw;
        const opacity = SWEEP_DIM_OPACITY + (1 - SWEEP_DIM_OPACITY) * progress;
        if (applied[i] === undefined || Math.abs(applied[i] - opacity) >= 0.004) {
          node.style.opacity = opacity.toFixed(3);
          applied[i] = opacity;
        }
      }
    };

    const tick = () => {
      if (disposed) return;
      apply();
      rafId = requestAnimationFrame(tick);
    };

    apply();
    rafId = requestAnimationFrame(tick);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
    };
  }, [activeSweep, offset, sweepActive]);

  const persistLyricsCache = useMemo(
    () =>
      debounce(async (playItem: PlayItem, nextOffset?: number, nextFontSize?: number) => {
        try {
          const key = songLyricsCacheKey(playItem);
          if (!key) return;
          await updateLyricsCacheByKey(key, previous => ({
            ...previous,
            offset: nextOffset ?? 0,
            fontSize: nextFontSize ?? 0,
          }));
        } catch {
          addToast({ color: "danger", title: "保存失败" });
        }
      }, 500),
    [],
  );

  const handleOffsetChange = useCallback(
    (next: number) => {
      setOffset(next);

      const playItem = usePlayList.getState().getPlayItem();
      if (!hasLyricsCacheTarget(playItem)) return;

      // 实时同步偏移给小窗模式与桌面歌词（无对应窗口时静默忽略）
      postLyricsOffset(next);
      postDesktopLyricsOffset(next);
      persistLyricsCache(playItem, next, fontSize);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fontSize, persistLyricsCache, playId],
  );

  const handleFontSizeChange = useCallback(
    (next: number) => {
      setFontSize(next);

      const playItem = usePlayList.getState().getPlayItem();
      if (!hasLyricsCacheTarget(playItem)) return;

      persistLyricsCache(playItem, offset, next);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [offset, persistLyricsCache, playId],
  );

  const handleToggleTranslation = useCallback(() => {
    const next = !showTranslation;
    updateSettings({ showLyricsTranslation: next });
    if (next && !translatedLyrics.length) {
      setTranslationRetryToken(token => token + 1);
    }
  }, [showTranslation, translatedLyrics.length, updateSettings]);

  const handleToggleFurigana = useCallback(() => {
    if (!isJapanese) return;
    if (!showFurigana && furiganaDictStatus !== "ready") {
      setFuriganaDictStatus("downloading");
    }
    updateSettings({ showLyricsFurigana: !showFurigana });
  }, [isJapanese, showFurigana, furiganaDictStatus, updateSettings]);

  // 注意：不要在非日语歌词时把 showLyricsFurigana 写回 false。
  // 切歌瞬间 lyrics 尚未加载，isJapanese 一定为 false，若在此处持久化关闭，
  // 用户开启的假名注音偏好在每次切歌后都会丢失（表现为"每次都要重新开启"）。
  // 非日语场景通过按钮禁用 + 显示层守卫来处理，偏好保持不变，
  // 切回日语歌词时自动恢复注音。

  // 注音开启后，歌词加载完成或切歌时自动补齐注音
  useEffect(() => {
    if (!showFurigana || !lyrics.length || !isJapanese) return;
    if (furiganaDictStatus !== "ready") return;

    const pending = lyrics.map(line => line.text).filter(text => !furiganaMapRef.current[text]);
    if (!pending.length) return;

    pending.forEach(text => {
      window.electron
        .addFurigana(text)
        .then(html => {
          furiganaMapRef.current[text] = sanitizeRubyHtml(html);
          setFuriganaMap({ ...furiganaMapRef.current });
        })
        .catch(() => {
          furiganaMapRef.current[text] = escapeHtml(text);
          setFuriganaMap({ ...furiganaMapRef.current });
        });
    });
  }, [lyrics, showFurigana, isJapanese, furiganaDictStatus, furiganaReadyToken]);

  const updateCenterPadding = useCallback(() => {
    if (activeIndex < 0) {
      setCenterPadding(0);
      return;
    }

    const measure = () => {
      const containerHeight = containerRef.current?.clientHeight ?? 0;
      const lineHeight = lineRefs.current[activeIndex]?.clientHeight ?? 0;
      if (containerHeight > 0 && lineHeight > 0) {
        const padding = Math.max(0, containerHeight / 2 - lineHeight / 2);
        setCenterPadding(padding);
        return true;
      }
      return false;
    };

    if (!measure()) {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = requestAnimationFrame(() => {
        rafIdRef.current = null;
        void measure();
      });
    }
  }, [activeIndex]);

  const applyLyrics = useCallback(
    (nextLyrics?: string, nextTLyrics?: string) => {
      // 手动采用不会改变 playId，显式作废仍在等待的自动请求（包含空结果和失败）。
      cancelLyricsLoad.current?.();
      setIsLoading(false);
      setLyrics(parseLrc(nextLyrics));
      setTranslatedLyrics(parseLrc(nextTLyrics));
      if (nextLyrics && !nextTLyrics) setTranslationRetryToken(token => token + 1);
    },
    [parseLrc],
  );

  // 切歌后新歌词还没到时，这里仍是上一首的内容，因此连同所属歌曲一起给出。
  // 提取途中的草稿只有前几句，不能拿去修改后存成整首。
  const shownLyrics = useCallback(() => {
    const attempt = lyricsAttemptRef.current;
    return {
      key: attempt?.completed ? attempt.key : undefined,
      lyrics: serializeLrcToText(savedLyrics),
      tLyrics: savedTranslation.length ? serializeLrcToText(savedTranslation) : undefined,
    };
  }, [savedLyrics, savedTranslation]);

  const handleLyricsAdopted = useCallback(
    (text?: string, translation?: string) => {
      applyLyrics(text, translation);
      onCloseSearch();
    },
    [applyLyrics, onCloseSearch],
  );

  useEffect(
    () =>
      useVideoTask.subscribe((next, prev) => {
        const change = next.change;
        if (
          !change ||
          change === prev.change ||
          change.key !== songLyricsCacheKey(usePlayList.getState().getPlayItem())
        )
          return;
        applyLyrics(change.lyrics, change.tLyrics);
        if (change.offset === undefined) return;
        setOffset(change.offset);
        postLyricsOffset(change.offset);
        postDesktopLyricsOffset(change.offset);
      }),
    [applyLyrics],
  );

  useEffect(() => {
    return () => {
      const cancelable = persistLyricsCache as { cancel?: () => void };
      cancelable.cancel?.();
    };
  }, [persistLyricsCache]);

  useEffect(() => {
    updateCenterPadding();
  }, [updateCenterPadding, fontSize, lyrics.length]);

  useEffect(() => {
    return () => {
      if (rafIdRef.current !== null) {
        cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };
  }, [activeIndex]);

  useEffect(() => {
    const handleResize = () => updateCenterPadding();
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [updateCenterPadding]);

  useEffect(() => {
    activeIndexRef.current = activeIndex;
  }, [activeIndex]);

  /**
   * 把当前行滚到容器中间 —— 保持上游的 `scrollTo({ behavior: "smooth" })`。
   *
   * 手感完全交给浏览器原生实现：它的时长随距离变化（实测 `17 * sqrt(px)` 毫秒，
   * 约 70px 的一行是 140ms，900px 是 510ms，上限约 710ms），曲线是 S 型。
   * 任何自己写的固定时长过渡都对不上这个节奏，所以这里不做替换。
   *
   * 成本问题改在「内部实现」上解决，见下方每行的 `will-change`：
   * 真正贵的不是滚动本身（一次换行滚一行只要 0.9ms），而是字号 1x → 1.5x 的
   * 300ms 过渡会让 40 行歌词逐帧重排重绘（实测 12 次换行 377 次 layout）。
   */
  const scrollActiveLineToCenter = useCallback(() => {
    const wrapper = containerRef.current;
    const index = activeIndexRef.current;
    if (!wrapper || index < 0) return;
    const el = lineRefs.current[index];
    if (!el) return;
    const top = el.offsetTop - wrapper.clientHeight / 2 + el.clientHeight / 2;
    wrapper.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
  }, []);

  /**
   * 歌词换行时自动跟随当前行；用户手动滚动/触摸期间不抢滚动位置，
   * 由下面的 2 秒定时器在用户停止操作后回正。
   */
  useEffect(() => {
    if (activeIndex < 0) return;
    if (userScrollingRef.current) return;
    scrollActiveLineToCenter();
  }, [activeIndex, centerPadding, scrollActiveLineToCenter]);

  useEffect(() => {
    const wrapper = containerRef.current;
    if (!wrapper) return;

    const markUserOperating = () => {
      userScrollingRef.current = true;
      if (recenterTimerRef.current !== null) {
        window.clearTimeout(recenterTimerRef.current);
      }
      recenterTimerRef.current = window.setTimeout(() => {
        recenterTimerRef.current = null;
        userScrollingRef.current = false;
        scrollActiveLineToCenter();
      }, USER_SCROLL_RECENTER_DELAY_MS);
    };

    wrapper.addEventListener("wheel", markUserOperating, { passive: true });
    wrapper.addEventListener("touchstart", markUserOperating, { passive: true });
    wrapper.addEventListener("touchmove", markUserOperating, { passive: true });

    return () => {
      wrapper.removeEventListener("wheel", markUserOperating);
      wrapper.removeEventListener("touchstart", markUserOperating);
      wrapper.removeEventListener("touchmove", markUserOperating);
      if (recenterTimerRef.current !== null) {
        window.clearTimeout(recenterTimerRef.current);
        recenterTimerRef.current = null;
      }
    };
  }, [scrollActiveLineToCenter]);

  // 切歌时清掉上一首遗留的用户滚动状态，避免新歌被旧状态卡住
  useEffect(() => {
    userScrollingRef.current = false;
    if (recenterTimerRef.current !== null) {
      window.clearTimeout(recenterTimerRef.current);
      recenterTimerRef.current = null;
    }
  }, [playId]);

  const renderLine = (line: LyricLine, index: number) => {
    const isActive = index === activeIndex;
    const translation = showTranslation ? translationMap.get(line.time) : undefined;
    const activeWeight = isActive ? "font-extrabold" : "font-normal";
    const activeShadow = isActive ? activeTextBase : "";
    // 显示层守卫：偏好开启且当前歌词为日语时才应用注音，非日语歌词保持原文
    const furiganaHtml = showFurigana && isJapanese ? furiganaMap[line.text] : undefined;

    return (
      <div
        key={`${line.time}-${index}`}
        ref={node => {
          lineRefs.current[index] = node;
        }}
        className={clsx(
          "w-full transform-none py-2 transition-all duration-300 ease-out",
          centered ? "text-center" : "text-left",
          isActive ? "opacity-100" : "opacity-60",
        )}
        style={{
          fontSize: isActive ? fontSize * 1.5 : fontSize,
          transform: "none",
          /**
           * 每行各自一块合成层 —— 这里唯一的性能改动，观感与上游完全一致。
           *
           * 换行时当前行字号 1x → 1.5x 走 300ms 过渡，行高每帧都在变，下面所有行
           * 都得跟着重新布局、重新光栅化，等于整份 40 行歌词逐帧重画一遍。
           *
           * 给每行 `will-change: transform`（等价于 `translateZ(0)`）后，浏览器把每行
           * 缓存成独立纹理，没变形的行只做一次合成器平移。实测 10 次换行（真机、
           * 真过渡、原生 smooth 滚动）：
           *   上游原样      光栅化 1174ms  绘制 337ms
           *   每行合成层    光栅化  711ms  绘制 188ms   （降 39% / 44%）
           * 行高确实变了，layout 次数省不掉（180 → 212 次，波动范围内）。
           * 对比过 `contain: paint`、`contain: layout style paint`、`content-visibility: auto`
           * （后者反而 4743ms —— 每帧进出可见区触发重建），都不如它。
           *
           * 试过只给当前行前后 ±12 行加层来减少纹理数量，但每次换行都会有一行
           * 新建图层、一行销毁图层，用户实测这个版本反而出现周期性 GPU 尖峰，
           * 所以退回「所有行常驻图层」。
           */
          willChange: "transform",
        }}
      >
        <div
          className={clsx("leading-snug break-words whitespace-pre-wrap", activeWeight, activeShadow)}
          style={{ color: color || undefined }}
        >
          {furiganaHtml ? (
            <span
              dangerouslySetInnerHTML={{ __html: furiganaHtml }}
              className="[&_rt]:text-[0.55em] [&_rt]:font-normal [&_rt]:text-white/60"
            />
          ) : isActive && sweepActive && activeSweep ? (
            // 逐字扫光：每个字/词一个 span，opacity 由上面的 rAF 按播放位置直接更新
            activeSweep.map((unit, unitIndex) => (
              <span
                key={unitIndex}
                ref={node => {
                  sweepRefs.current[unitIndex] = node;
                }}
                style={{ opacity: SWEEP_DIM_OPACITY }}
              >
                {unit.text}
              </span>
            ))
          ) : (
            line.text
          )}
        </div>
        {translation ? (
          <div className="mt-1 text-sm break-words whitespace-pre-wrap text-white/80">{translation}</div>
        ) : null}
      </div>
    );
  };

  return (
    <>
      <div className="group/lyrics relative flex h-full w-full items-center justify-center overflow-hidden">
        {!isSearchOpen && <QuickVideoButton item={usePlayList.getState().getPlayItem()} overlay />}
        {showFurigana && isJapanese && furiganaDictStatus === "downloading" && (
          <div className="pointer-events-none absolute top-4 left-1/2 z-50 -translate-x-1/2">
            <div className="bg-background/80 text-foreground/90 flex items-center gap-2 rounded-full border border-white/10 px-4 py-1.5 text-xs shadow-lg backdrop-blur-xl">
              <Spinner size="sm" />
              <span>正在下载假名模块中，请稍后</span>
            </div>
          </div>
        )}
        <div
          ref={containerRef}
          className="no-scrollbar relative h-full w-full max-w-4xl overflow-y-auto"
          style={{
            WebkitMaskImage:
              "linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.15) 6%, rgba(0,0,0,0.5) 12%, black 24%, black 76%, rgba(0,0,0,0.5) 88%, rgba(0,0,0,0.15) 94%, transparent 100%)",
            maskImage:
              "linear-gradient(to bottom, transparent 0%, rgba(0,0,0,0.15) 6%, rgba(0,0,0,0.5) 12%, black 24%, black 76%, rgba(0,0,0,0.5) 88%, rgba(0,0,0,0.15) 94%, transparent 100%)",
          }}
        >
          {lyrics.length ? (
            <div
              className="space-y-2"
              style={{
                paddingTop: centerPadding,
                paddingBottom: centerPadding,
              }}
            >
              {lyrics.map((line, index) => renderLine(line, index))}
            </div>
          ) : (
            <div className="text-foreground/70 flex h-full items-center justify-center">
              {isLoading ? "歌词加载中..." : "暂无歌词"}
            </div>
          )}
        </div>

        {showControls && (
          <div className="text-foreground/80 pointer-events-none fixed right-[50px] bottom-[75px] z-50 flex flex-col items-center text-sm transition-opacity duration-200">
            {/* 第一组：查看评论 + 音量调节（常驻功能） */}
            <UtilityControls onOpenComments={onOpenComments} />

            {/* 第二组：歌词显示选项 */}
            <div className="pointer-events-auto mt-5 flex flex-col items-center gap-3">
              <IconButton
                type="button"
                aria-label={showTranslation ? "隐藏歌词翻译" : "显示歌词翻译"}
                tooltip={showTranslation ? "隐藏翻译" : "显示翻译"}
                tooltipProps={{ placement: "left" }}
                className={clsx(
                  "min-w-0 rounded-full text-xs font-semibold",
                  showTranslation
                    ? "bg-foreground/20 text-foreground hover:bg-foreground/30"
                    : "bg-foreground/10 text-foreground/50 hover:bg-foreground/20",
                )}
                onPress={handleToggleTranslation}
              >
                <RiTranslate size={16} />
              </IconButton>
              <IconButton
                type="button"
                isDisabled={!isJapanese}
                aria-label={showFurigana ? "隐藏汉字假名标注" : "显示汉字假名标注"}
                tooltip={isJapanese ? (showFurigana ? "关闭假名注音" : "开启假名注音") : "仅日语歌词可开启"}
                tooltipProps={{ placement: "left" }}
                className={clsx(
                  "min-w-0 rounded-full text-xs font-semibold",
                  !isJapanese
                    ? "bg-foreground/5 text-foreground/30 cursor-not-allowed"
                    : showFurigana
                      ? "bg-foreground/20 text-foreground hover:bg-foreground/30"
                      : "bg-foreground/10 text-foreground/50 hover:bg-foreground/20",
                )}
                onPress={handleToggleFurigana}
              >
                <RiCharacterRecognitionLine size={16} />
              </IconButton>
            </div>

            {/* 第三组：歌词调整工具 */}
            <div className="pointer-events-auto mt-5 flex flex-col items-center gap-3">
              <FontSizeControl value={fontSize} onChange={handleFontSizeChange} onOpenChange={setIsFontSizeOpen} />
              <OffsetControl value={offset} onChange={handleOffsetChange} onOpenChange={setIsOffsetOpen} />
              <IconButton
                type="button"
                onPress={onOpenSearch}
                tooltip="歌词搜索"
                tooltipProps={{ placement: "left" }}
                className="bg-foreground/20 text-foreground hover:bg-foreground/30 min-w-0 rounded-full text-xs font-semibold"
              >
                <RiTBoxLine size={16} />
              </IconButton>
            </div>
          </div>
        )}
      </div>
      <LyricsSearchModal
        isOpen={isSearchOpen}
        onOpenChange={setIsSearchOpen}
        onLyricsAdopted={handleLyricsAdopted}
        shown={shownLyrics}
        offset={offset}
      />
    </>
  );
};

export default Lyrics;
