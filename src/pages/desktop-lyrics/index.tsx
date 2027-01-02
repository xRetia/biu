import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  RiCloseLine,
  RiLockLine,
  RiLockUnlockLine,
  RiPauseFill,
  RiPlayFill,
  RiSkipBackFill,
  RiSkipForwardFill,
} from "@remixicon/react";
import clx from "classnames";
import { useShallow } from "zustand/react/shallow";

import type { DesktopLyricsViewSettings } from "@/common/utils/desktop-lyrics";
import type { MiniPlayerMainStateSnapshot } from "@/common/utils/mini-player";
import type { WebPlayerParams } from "@/service/web-player";

import {
  createDesktopLyricsChannel,
  DESKTOP_LYRICS_FONT_SIZE_MAX,
  DESKTOP_LYRICS_FONT_SIZE_MIN,
  DESKTOP_LYRICS_FONT_SIZE_STEP,
} from "@/common/utils/desktop-lyrics";
import { wordSungFraction } from "@/common/utils/lyric-words";
import { canReuseCachedLyrics, getLyricBindingKey } from "@/common/utils/lyrics-binding";
import { readLyricsCacheByKey, readLyricsCacheEntry } from "@/common/utils/lyrics-cache";
import { sanitizeRubyHtml } from "@/common/utils/str";
import {
  ensureLyricsTranslation,
  getExternalPlaylistBoundLyrics,
  getLyricsAuto,
  parseLrcToLines,
} from "@/components/lyrics/get-lyrics";
import { isJapaneseLyrics } from "@/components/lyrics/kana";
import { localLyricsCacheKey, resolveLocalLyrics } from "@/components/lyrics/local-lyrics";
import MarqueeText from "@/components/marquee-text";
import { useSettings } from "@/store/settings";
import { warmupTranslationToken } from "@/tauri/translate";

import { useTransparentDocument } from "./use-style";

/** 命中矩形向外扩张的余量：字号/文案宽度变化时不让穿透状态来回抖 */
const HIT_PADDING = 10;

/** 命中矩形向上多留的一条带子：工具条高 24 + 间距 4，再留点余量。工具条只在命中时出现，判定必须提前把它算进去 */
const TOOLBAR_RESERVE = 32;

/** 没有下一行时间戳时的兜底行时长（ms），用于逐行进度擦除 */
const FALLBACK_LINE_DURATION = 4000;

/** 译文副行颜色：跟随未唱色但降到 0.78 透明度，和原文拉开层次（非 #RRGGBB 时退回半透明白） */
const secondaryColor = (value: string) => {
  const match = value.trim().match(/^#([0-9a-f]{6})$/i);
  if (!match) return "rgba(255, 255, 255, 0.78)";
  const n = Number.parseInt(match[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, 0.78)`;
};

/**
 * 裁切框与文字之间的横向留白：`0 8px 22px` 那层柔光向左右各铺约 24px，
 * 留白不足时溢出裁切会把这一圈光切平（和纵向被方框切掉是同一个毛病）。
 * 主进程把歌词条窗口撑成「一行上限 + 两侧各这一份留白」，遮罩也正好在这段距离里渐隐。
 */
const SHADOW_GUTTER = 32;

const ToolbarButton = ({
  label,
  onPress,
  children,
}: {
  label: string;
  onPress: () => void;
  children: React.ReactNode;
}) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    onMouseDown={e => e.stopPropagation()}
    onClick={onPress}
    className="window-no-drag flex size-6 items-center justify-center rounded-full text-white/80 hover:bg-white/20 hover:text-white"
  >
    {children}
  </button>
);

/**
 * 量出一行歌词的真实宽度。容器会被窗口宽度夹住并裁掉溢出，
 * 读不到完整文字宽度，所以用同样式的不透明探针元素单独测。
 */
const measureLyricWidth = (
  container: HTMLElement,
  text: string,
  fontSize: number,
  fontFamily: string,
  html?: string,
) => {
  const probe = document.createElement("span");
  probe.className = "desktop-lyrics-text [&_rt]:text-[0.5em] [&_rt]:font-normal";
  probe.style.cssText = "position:absolute;top:0;left:0;visibility:hidden;white-space:nowrap;";
  probe.style.fontSize = `${fontSize}px`;
  probe.style.fontFamily = fontFamily;
  // 注音的 rt 常常比被注的字还宽，量纯文本会让上色分界和滚动距离都算短
  if (html) probe.innerHTML = html;
  else probe.textContent = text;
  container.appendChild(probe);
  const width = probe.offsetWidth;
  container.removeChild(probe);
  return width;
};

/**
 * 一行歌词的一份内容：当前句用「已唱色 → 未唱色」两段渐变在行内进度处换色。
 *
 * 分界不写进 React：上色层只读 `--lyric-active-frac`（每帧由 rAF 写在节点上）
 * 与 `--lyric-text-w`（换行/换字号时在这里写一次），逐帧推进既不重排也不重新渲染。
 * 用 px 而不是百分比换算：滚动时这一份的盒子可能比文字本身宽（首尾留白），
 * 只有按文字真实宽度换算，分界才一直落在正确的字上。
 *
 * 当前句叠两层（描边层 + 上色层），任何一层都不裁切，投影才不会被切平；
 * 非当前句整行同色，一层就够。
 */
const LyricLineCopy = ({
  text,
  fontSize,
  fontFamily,
  color,
  activeColor,
  current,
  textWidth,
  html,
}: {
  text: string;
  fontSize: number;
  fontFamily: string;
  color: string;
  activeColor: string;
  current: boolean;
  textWidth: number;
  /** 假名注音的 ruby 片段；没有时按纯文本渲染 */
  html?: string;
}) => {
  const fontStyle = { fontSize, fontFamily };
  const body = html ? { dangerouslySetInnerHTML: { __html: html } } : { children: text };

  if (!current) {
    return (
      <div className="relative">
        <span
          className="desktop-lyrics-text block whitespace-nowrap [&_rt]:text-[0.5em] [&_rt]:font-normal"
          style={{ ...fontStyle, color }}
          {...body}
        />
      </div>
    );
  }

  const fillStyle = {
    ...fontStyle,
    ["--lyric-color" as keyof React.CSSProperties]: color,
    ["--lyric-active-color" as keyof React.CSSProperties]: activeColor,
    ["--lyric-text-w" as keyof React.CSSProperties]: `${textWidth}px`,
  } as React.CSSProperties;

  return (
    <div className="relative">
      <span
        className="desktop-lyrics-text desktop-lyrics-text--halo block whitespace-nowrap [&_rt]:text-[0.5em] [&_rt]:font-normal"
        style={fontStyle}
        {...body}
      />
      <span
        className="desktop-lyrics-text desktop-lyrics-text--fill whitespace-nowrap [&_rt]:text-[0.5em] [&_rt]:font-normal"
        style={fillStyle}
        {...body}
      />
    </div>
  );
};

/**
 * 一行歌词：窗口宽度就是用户设的「一行最多占多少屏幕」（+ 两侧留白），
 * 装不下的句子先静止展示句首、再无缝滚动，而不是把整屏宽度占满。
 * 滚动时渲染两份同内容，marquee-scroll 的 translateX(-50%) 正好位移一份，首尾相接无空白。
 */
const LyricLineView = ({
  text,
  fontSize,
  fontFamily,
  color,
  activeColor,
  current,
  html,
  className,
}: {
  text: string;
  fontSize: number;
  fontFamily: string;
  color: string;
  activeColor: string;
  current: boolean;
  html?: string;
  className?: string;
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [textWidth, setTextWidth] = useState(0);
  /** 文字比可写区宽出多少（px）：这就是拖尾最多要走的距离，也是要不要左对齐的判据 */
  const [overflowW, setOverflowW] = useState(0);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = () => {
      const width = measureLyricWidth(container, text, fontSize, fontFamily, html);
      // clientWidth 含左右留白，可写的文字宽度要把它扣掉
      setTextWidth(width);
      setOverflowW(Math.max(0, width - (container.clientWidth - SHADOW_GUTTER * 2)));
    };

    measure();

    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [text, fontSize, fontFamily, html]);

  const copyProps = { text, fontSize, fontFamily, color, activeColor, current, textWidth, html };

  return (
    <div
      ref={containerRef}
      // 窗口宽度 = 用户设的一行上限 + 两侧留白，所以这里的裁切框正好铺满窗口。
      // 只横向裁切：overflow-y 保持 visible，否则字下那圈柔光投影会被这一层方框切平。
      // 断口由 .desktop-lyrics-row 的遮罩渐隐，不是一条硬边（纵向留白也在那条规则里）。
      className={clx(
        "desktop-lyrics-row relative flex w-full overflow-x-clip overflow-y-visible px-8",
        // 药丸是 w-fit，工具条一出现就把整条撑宽（它比短歌词宽得多），行不自己居中的话
        // 几个字的歌词会贴在这大条的左边。要滚起来时反过来必须顶到左边
        overflowW > 0 ? "justify-start" : "justify-center",
        current && "desktop-lyrics-row--current",
        className,
      )}
    >
      {/* 一份文案，位移由已唱比例给（见 app.css .desktop-lyrics-track）：
          不再渲染两份做无限循环，起点和终点都锁在同一个时钟上 */}
      <div
        className="desktop-lyrics-track flex-none"
        style={{ ["--lyric-overflow-w" as keyof React.CSSProperties]: `${overflowW}px` }}
      >
        <LyricLineCopy {...copyProps} />
      </div>
    </div>
  );
};

const DesktopLyrics = () => {
  useTransparentDocument();

  const persisted = useSettings(
    useShallow(s => ({
      fontFamily: s.desktopLyricsFontFamily,
      fontSize: s.desktopLyricsFontSize,
      locked: s.desktopLyricsLocked,
      color: s.desktopLyricsColor,
      activeColor: s.desktopLyricsActiveColor,
      lineMode: s.desktopLyricsLineMode,
      furigana: s.showLyricsFurigana,
      showTranslation: s.desktopLyricsShowTranslation,
    })),
  );

  // 本窗口只乐观更新 UI，落盘统一交给主窗口：
  // 两个窗口各持一份内存 settings，歌词条直接写盘会把主窗口的旧值覆盖回去
  const [local, setLocal] = useState<DesktopLyricsViewSettings | null>(null);
  const view = local ?? persisted;
  const { fontFamily, fontSize, locked, color, activeColor, lineMode, furigana, showTranslation } = view;

  const [snapshot, setSnapshot] = useState<MiniPlayerMainStateSnapshot | null>(null);
  const [lyrics, setLyrics] = useState<LyricLine[]>([]);
  const [translatedLyrics, setTranslatedLyrics] = useState<LyricLine[]>([]);
  const [activeLyricIndex, setActiveLyricIndex] = useState(-1);
  const [isPointerInside, setIsPointerInside] = useState(false);

  const bcRef = useRef<BroadcastChannel | null>(null);
  const pillRef = useRef<HTMLDivElement | null>(null);
  const loadedKeyRef = useRef("");
  const lyricsCacheKeyRef = useRef("");
  const lyricsRequestIdRef = useRef(0);
  const snapshotRef = useRef<MiniPlayerMainStateSnapshot | null>(null);
  const hitRectKeyRef = useRef("");

  /**
   * 播放时钟。主窗口那侧的进度来自 audio 的 timeupdate，实测只有 3.5Hz（每 276ms 一次），
   * 直接照它上色就是一顿一顿的 PPT，而且边界永远落后半拍到一拍。
   * 所以快照到达时锚定一次，之后本窗口按帧外推：真实时间差 × 倍速。
   */
  const clockRef = useRef({ baseMs: 0, anchor: 0, playing: false, rate: 1, durationMs: 0 });
  const lyricsRef = useRef<LyricLine[]>([]);
  const fillNodesRef = useRef<HTMLElement[]>([]);
  const trackNodesRef = useRef<HTMLElement[]>([]);
  const offsetRef = useRef(0);
  const activeIndexRef = useRef(-1);
  const frameIntervalRef = useRef(1000 / 90);

  /** 本窗口估算的「此刻」歌词时间（已含偏移） */
  const estimateLyricsMs = (now: number) => {
    const clock = clockRef.current;
    const elapsed = clock.playing ? (now - clock.anchor) * clock.rate : 0;
    const mediaMs = clock.baseMs + elapsed;
    return (clock.durationMs > 0 ? Math.min(mediaMs, clock.durationMs) : mediaMs) + offsetRef.current;
  };

  // 换行/重渲染后刷新缓存的节点列表，rAF 帧内不再做全文档 querySelectorAll
  useLayoutEffect(() => {
    fillNodesRef.current = Array.from(document.querySelectorAll<HTMLElement>(".desktop-lyrics-text--fill"));
    trackNodesRef.current = Array.from(
      document.querySelectorAll<HTMLElement>(".desktop-lyrics-row--current .desktop-lyrics-track"),
    );
  });

  const writeProgress = (frac: number) => {
    const value = frac.toFixed(4);
    for (const el of fillNodesRef.current) {
      el.style.setProperty("--lyric-active-frac", value);
    }
    // 上色和滚动写同一个数：两者同源于这个时钟，短行/长行都不会出现「已唱走完了字还没滚到」
    for (const el of trackNodesRef.current) {
      el.style.setProperty("--lyric-scroll-frac", value);
    }
  };

  /** 定位当前行 + 写上色分界；只有换行才惊动 React，逐帧推进只动一个自定义属性 */
  const syncLyricClock = (now: number) => {
    const lines = lyricsRef.current;
    const currentMs = estimateLyricsMs(now);

    let index = lines.length ? 0 : -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (currentMs >= lines[i].time) {
        index = i;
        break;
      }
    }

    if (index !== activeIndexRef.current) {
      activeIndexRef.current = index;
      setActiveLyricIndex(index);
    }

    if (index < 0) {
      writeProgress(0);
      return;
    }

    const line = lines[index];
    if (line.words?.length) {
      // 有逐字时间时按每个字的真实时间推进渐变色带；否则退回整行匀速上色
      writeProgress(wordSungFraction(line.words, currentMs));
      return;
    }

    const start = line.time;
    const end = lines[index + 1]?.time ?? start + FALLBACK_LINE_DURATION;
    writeProgress(end <= start ? 1 : Math.min(1, Math.max(0, (currentMs - start) / (end - start))));
  };

  // 逐帧推进上色边界（固定 90 FPS 门控）
  useEffect(() => {
    let rafId = 0;
    let lastAt = 0;

    const tick = () => {
      rafId = requestAnimationFrame(tick);
      const now = performance.now();
      if (now - lastAt < frameIntervalRef.current) return;
      lastAt = now;
      syncLyricClock(now);
    };

    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, []);

  const send = (
    type: "close" | "toggleLock" | "toggleTranslation" | "fontSize" | "togglePlay" | "prev" | "next",
    payload?: Record<string, number>,
  ) => {
    bcRef.current?.postMessage({
      from: "desktop-lyrics",
      data: payload ? { type, ...payload } : { type },
      ts: Date.now(),
    });
  };

  const backfillMissingTranslation = (
    cacheKey: string,
    lines: LyricLine[],
    requestId: number,
    refresh: { bvid?: string; localKey?: string },
  ) => {
    if (!cacheKey || !lines.length) return;
    void ensureLyricsTranslation(cacheKey, lines, refresh).then(translated => {
      if (requestId !== lyricsRequestIdRef.current || !translated.length) return;
      setTranslatedLyrics(prev => (prev.length ? prev : translated));
    });
  };

  // 异步加载歌词（与迷你播放器同源：先读缓存，未命中再搜索；过期请求不覆盖当前曲目）
  const loadLyrics = async (
    bvid: string,
    cid: string,
    songTitle: string,
    duration?: number,
    artist?: string,
    binding?: ExternalPlaylistLyricBinding,
    force = false,
  ) => {
    const key = `${bvid}-${cid}|${getLyricBindingKey(binding)}`;
    if (!force && loadedKeyRef.current === key) return;
    loadedKeyRef.current = key;
    const requestId = ++lyricsRequestIdRef.current;
    lyricsCacheKeyRef.current = `${bvid}-${cid}`;
    warmupTranslationToken();

    // 切歌或切换绑定瞬间先清空上一首的歌词；缓存刷新（如补翻完成）保留当前行避免闪一下标题
    if (!force) {
      offsetRef.current = 0;
      lyricsRef.current = [];
      setLyrics([]);
      setTranslatedLyrics([]);
    }

    try {
      const cached = await readLyricsCacheEntry(bvid, cid);
      if (requestId !== lyricsRequestIdRef.current) return;
      offsetRef.current = typeof cached?.offset === "number" ? cached.offset : 0;
      const cachedUsable = canReuseCachedLyrics(cached, binding ? getLyricBindingKey(binding) : undefined);
      let lines = cachedUsable ? parseLrcToLines(cached.lyrics) : [];
      let tLines = cachedUsable && cached?.tLyrics ? parseLrcToLines(cached.tLyrics) : [];
      if (!lines.length) {
        const params: WebPlayerParams = { cid: Number(cid) };
        if (bvid) params.bvid = bvid;
        const result = binding
          ? await getExternalPlaylistBoundLyrics({
              binding,
              params,
              keyword: binding.title || songTitle || "",
              bvid,
              cid,
              duration: binding.duration ?? duration,
              artist: binding.artist || artist,
            })
          : await getLyricsAuto({ params, keyword: songTitle || "", bvid, cid, duration, artist });
        if (result?.lyrics.length) {
          lines = result.lyrics;
          tLines = result.tLyrics ?? [];
        }
      }

      if (requestId !== lyricsRequestIdRef.current) return;
      lyricsRef.current = lines;
      setLyrics(lines);
      setTranslatedLyrics(tLines);
      syncLyricClock(performance.now());
      if (!tLines.length) backfillMissingTranslation(`${bvid}-${cid}`, lines, requestId, { bvid });
    } catch {
      if (requestId !== lyricsRequestIdRef.current) return;
      // 静默失败：歌词条无歌词时回落到标题
      lyricsRef.current = [];
    }
  };

  // 本地歌曲：无 bvid/cid，走 local-<playId> 缓存 + 同目录 .lrc + 互联网搜索链
  const loadLocalLyrics = async (key: string, state: MiniPlayerMainStateSnapshot, force = false) => {
    if (!state.playId) return;
    loadedKeyRef.current = key;
    const requestId = ++lyricsRequestIdRef.current;
    lyricsCacheKeyRef.current = key;
    warmupTranslationToken();

    if (!force) {
      offsetRef.current = 0;
      lyricsRef.current = [];
      setLyrics([]);
      setTranslatedLyrics([]);
    }

    try {
      const result = await resolveLocalLyrics({
        id: state.playId,
        audioPath: state.localAudioPath,
        title: state.title || "",
        artist: state.ownerName,
        duration: state.duration || undefined,
      });
      if (requestId !== lyricsRequestIdRef.current) return;

      const cached = await readLyricsCacheByKey(key);
      if (requestId !== lyricsRequestIdRef.current) return;
      offsetRef.current = typeof cached?.offset === "number" ? cached.offset : 0;

      const lines = result?.lyrics ?? [];
      const tLines = result?.tLyrics?.length ? result.tLyrics : cached?.tLyrics ? parseLrcToLines(cached.tLyrics) : [];
      lyricsRef.current = lines;
      setLyrics(lines);
      setTranslatedLyrics(tLines);
      syncLyricClock(performance.now());
      if (!tLines.length) backfillMissingTranslation(key, lines, requestId, { localKey: key });
    } catch {
      if (requestId !== lyricsRequestIdRef.current) return;
      // 静默失败：歌词条无歌词时回落到标题
      lyricsRef.current = [];
    }
  };

  useEffect(() => {
    const channel = createDesktopLyricsChannel();
    bcRef.current = channel;

    channel.onmessage = ev => {
      const { from, type, offset, state } = ev.data || {};
      if (from !== "main") return;

      if (type === "lyricsOffset" && typeof offset === "number") {
        offsetRef.current = offset;
        syncLyricClock(performance.now());
        return;
      }

      // 主窗口是设置的唯一写入方，渲染参数以它推来的整包为准
      if (type === "settings" && ev.data.settings) {
        setLocal(ev.data.settings);
        return;
      }
      if (type === "lyricsCacheRefresh") {
        const current = snapshotRef.current;
        if (ev.data.bvid && ev.data.bvid === current?.bvid && current?.bvid && current.cid) {
          void loadLyrics(
            current.bvid,
            current.cid,
            current.title || "",
            current.duration,
            current.ownerName,
            current.lyricBinding,
            true,
          );
        } else if (
          ev.data.localKey &&
          current?.source === "local" &&
          current.playId &&
          ev.data.localKey === localLyricsCacheKey(current.playId)
        ) {
          void loadLocalLyrics(ev.data.localKey, current, true);
        }
        return;
      }

      if (type !== "state" || !state) return;

      const next = state as MiniPlayerMainStateSnapshot;
      const previousSnapshot = snapshotRef.current;
      snapshotRef.current = next;
      setSnapshot(next);

      // 主窗口进度约 4Hz，直接用每一包重设时钟会让边界来回跳。
      // 只在切歌、暂停/恢复、倍速变化或明显 seek（>500ms）时重锚，其他情况按小误差平滑跟随。
      const now = performance.now();
      const previous = clockRef.current;
      const incomingMs = (next.currentTime ?? 0) * 1000;
      const rate = next.rate > 0 ? next.rate : 1;
      const estimate = previous.anchor
        ? previous.baseMs + (previous.playing ? (now - previous.anchor) * previous.rate : 0)
        : incomingMs;
      const diff = incomingMs - estimate;
      const trackChanged =
        previousSnapshot?.playId !== next.playId ||
        previousSnapshot?.bvid !== next.bvid ||
        previousSnapshot?.cid !== next.cid;
      const reset =
        !previous.anchor ||
        trackChanged ||
        previous.playing !== Boolean(next.isPlaying) ||
        previous.rate !== rate ||
        Math.abs(diff) > 500;

      clockRef.current = reset
        ? {
            baseMs: incomingMs,
            anchor: now,
            playing: Boolean(next.isPlaying),
            rate,
            durationMs: (next.duration ?? 0) * 1000,
          }
        : {
            baseMs: estimate + diff * 0.15,
            anchor: now,
            playing: Boolean(next.isPlaying),
            rate,
            durationMs: (next.duration ?? 0) * 1000,
          };
      syncLyricClock(now);

      if (next.bvid && next.cid) {
        void loadLyrics(next.bvid, next.cid, next.title || "", next.duration, next.ownerName, next.lyricBinding);
      } else if (next.source === "local" && next.playId) {
        const key = localLyricsCacheKey(next.playId);
        if (loadedKeyRef.current !== key) {
          void loadLocalLyrics(key, next);
        }
      } else if (loadedKeyRef.current) {
        lyricsRequestIdRef.current += 1;
        loadedKeyRef.current = "";
        lyricsCacheKeyRef.current = "";
        lyricsRef.current = [];
        setLyrics([]);
        setTranslatedLyrics([]);
      }
    };

    channel.postMessage({ from: "desktop-lyrics", data: { type: "init" }, ts: Date.now() });

    return () => {
      channel.close();
      bcRef.current = null;
    };
  }, []);

  /**
   * 命中矩形交给主进程：穿透中的窗口收不到任何鼠标事件（Windows 的 forward 实测为 0 个），
   * 所以「指针在不在字上」只能由主进程拿真实光标位置来判，判中了才取消穿透并回推 hover。
   * 矩形按歌词真实排版算，外面再包一圈余量，上方多留一条工具带的宽度。
   */
  const reportHitRect = () => {
    const pill = pillRef.current;
    if (!pill) return;

    const rect = pill.getBoundingClientRect();
    const next = {
      x: Math.round(rect.left - HIT_PADDING),
      y: Math.round(rect.top - HIT_PADDING - TOOLBAR_RESERVE),
      width: Math.round(rect.width + HIT_PADDING * 2),
      height: Math.round(rect.height + HIT_PADDING * 2 + TOOLBAR_RESERVE),
    };
    const key = `${next.x}|${next.y}|${next.width}|${next.height}`;
    if (key === hitRectKeyRef.current) return;

    hitRectKeyRef.current = key;
    void window.electron.setDesktopLyricsHitRect?.(next);
  };

  // 每次提交后：先把上色分界落到新节点上（换行时别让上一句的分界闪一帧），再看命中矩形要不要报
  useLayoutEffect(() => {
    syncLyricClock(performance.now());
    reportHitRect();
  });

  useEffect(() => {
    if (locked) {
      setIsPointerInside(false);
      return;
    }
    return window.electron.onDesktopLyricsHit?.(hit => setIsPointerInside(hit));
  }, [locked]);

  const translationMap = useMemo(() => {
    const map = new Map<number, string>();
    translatedLyrics.forEach(item => {
      if (item.text.trim()) map.set(item.time, item.text.trim());
    });
    return map;
  }, [translatedLyrics]);

  const title = snapshot?.title;
  const activeLine = activeLyricIndex >= 0 ? (lyrics[activeLyricIndex]?.text.trim() ?? "") : "";
  const nextLine = activeLyricIndex >= 0 ? (lyrics[activeLyricIndex + 1]?.text.trim() ?? "") : "";
  // 原文始终作为主行；开启「译」时在原文下方按同一时间戳补一行译文副行，无译文则不占空行
  const activeTranslation = activeLyricIndex >= 0 ? (translationMap.get(lyrics[activeLyricIndex]?.time) ?? "") : "";
  const nextTranslation = activeLyricIndex >= 0 ? (translationMap.get(lyrics[activeLyricIndex + 1]?.time) ?? "") : "";
  const text = activeLine || title || "";
  const translationColor = secondaryColor(color);
  const isPlaying = snapshot?.isPlaying ?? false;
  const ownerName = snapshot?.ownerName;
  const titleLabel = title ? (ownerName ? `${title} - ${ownerName}` : title) : "";

  /**
   * 假名注音：跟主界面同一个开关（镜像推过来），转换走 Rust 后端 lindera 引擎。
   * 只取当前句和下一句，按行文本缓存在本窗口；空串表示「转换失败」，不再重试。
   */
  const isJapanese = useMemo(() => isJapaneseLyrics(lyrics), [lyrics]);
  const furiganaRef = useRef<Record<string, string>>({});
  const [furiganaMap, setFuriganaMap] = useState<Record<string, string>>({});
  const [furiganaDictStatus, setFuriganaDictStatus] = useState<
    "unknown" | "ready" | "missing" | "downloading" | "failed"
  >("unknown");
  const [furiganaReadyToken, setFuriganaReadyToken] = useState(0);

  useEffect(() => {
    furiganaRef.current = {};
    setFuriganaMap({});
  }, [title]);

  useEffect(() => {
    if (!furigana || !isJapanese) return;
    const api = window.electron;
    if (!api.prepareFurigana || !api.getFuriganaStatus) {
      setFuriganaDictStatus("ready");
      return;
    }
    let disposed = false;
    const off = api.onFuriganaStatus?.(next => {
      if (disposed) return;
      setFuriganaDictStatus(next.status);
      if (next.status === "ready") setFuriganaReadyToken(token => token + 1);
    });
    void api
      .getFuriganaStatus()
      .then(status => {
        if (disposed) return;
        setFuriganaDictStatus(status.status);
        if (status.status === "ready") {
          setFuriganaReadyToken(token => token + 1);
          return;
        }
        if (status.status !== "downloading") void api.prepareFurigana?.();
      })
      .catch(() => {
        if (!disposed) setFuriganaDictStatus("ready");
      });
    return () => {
      disposed = true;
      off?.();
    };
  }, [furigana, isJapanese]);

  useEffect(() => {
    if (!furigana || !isJapanese || furiganaDictStatus !== "ready") return;
    const missing = [activeLine, nextLine].filter(line => line && !(line in furiganaRef.current));
    if (!missing.length) return;
    let cancelled = false;
    missing.forEach(line => {
      void window.electron.addFurigana(line).then(
        html => {
          if (cancelled) return;
          furiganaRef.current[line] = sanitizeRubyHtml(html);
          setFuriganaMap({ ...furiganaRef.current });
        },
        () => {
          if (cancelled) return;
          furiganaRef.current[line] = "";
          setFuriganaMap({ ...furiganaRef.current });
        },
      );
    });
    return () => {
      cancelled = true;
    };
  }, [furigana, isJapanese, activeLine, nextLine, furiganaDictStatus, furiganaReadyToken]);

  const handleToggleTranslation = () => {
    const next = !showTranslation;
    setLocal({ ...view, showTranslation: next });
    send("toggleTranslation");

    // 译文还没就绪时主动补一次（跨窗口单飞，已翻过的直接读缓存立即返回）
    if (next && !translatedLyrics.length && lyrics.length) {
      const requestId = lyricsRequestIdRef.current;
      const key = lyricsCacheKeyRef.current;
      const isLocal = snapshotRef.current?.source === "local";
      void ensureLyricsTranslation(key, lyrics, {
        bvid: isLocal ? undefined : snapshotRef.current?.bvid,
        localKey: isLocal ? key : undefined,
      }).then(result => {
        if (requestId !== lyricsRequestIdRef.current || !result.length) return;
        setTranslatedLyrics(result);
      });
    }
  };

  // 双行：当前句在上、下一句在下，和主歌词列表的阅读顺序一致。
  // 之前按序号奇偶交换两行来避免文字移动，会让下一句跑到当前句上面，看起来像歌词错了一行。
  const isDouble = lineMode === "double" && Boolean(activeLine) && Boolean(nextLine);
  const rows = (
    isDouble
      ? [
          { line: activeLine, translation: activeTranslation, current: true },
          { line: nextLine, translation: nextTranslation, current: false },
        ]
      : [{ line: text, translation: activeTranslation, current: true }]
  ).map(row => ({ ...row, html: furiganaMap[row.line] || undefined }));

  // 无播放内容时整条留空，不画出可见矩形
  if (!title) return null;

  return (
    // flex 而不是 absolute + left-1/2：定位元素算宽度时可用空间只剩半屏，
    // 一条 70% 宽的歌词会被挤到 50% 就开始滚动；flex 项拿到的可用宽度是整个窗口。
    <div className="relative flex h-screen w-screen items-end justify-center overflow-hidden select-none">
      <div
        ref={pillRef}
        data-tauri-drag-region={!locked && isPointerInside ? "deep" : undefined}
        className={clx(
          // mb-10：给文字下那圈柔光投影（约 30px）留出窗口内的绘制空间，贴边会被窗口边缘切掉
          // w-fit：短歌词时这条只包住字，命中判定不摊满整屏；min-w-0 才允许被裁切框夹住
          "mb-10 flex w-fit min-w-0 flex-col items-center",
          isDouble && showTranslation ? "gap-3" : "gap-1",
          !locked && isPointerInside && "window-drag",
        )}
      >
        {!locked && isPointerInside && (
          // relative z-10：.desktop-lyrics-row 用 margin-top:-32px 把投影纳进遮罩盒子里，
          // 于是每一行的盒子会向上盖住工具条这一条（实测点击落在 row 上而不是按钮上）。
          // 工具条必须显式抬一层，才打得中按钮。
          <div
            className="desktop-lyrics-toolbar window-no-drag relative z-10 flex items-center gap-0.5 px-2"
            data-tauri-drag-region="false"
          >
            {/* 歌名不缩写，超长交给跑马灯；220px 是标题区上限，再宽会把按钮推出可视区 */}
            <div className="max-w-[220px] min-w-0 shrink-0 overflow-hidden px-1">
              <MarqueeText active className="text-[12px] leading-none font-semibold text-white/85" title={titleLabel}>
                {titleLabel}
              </MarqueeText>
            </div>
            <span className="mx-1 h-3 w-px flex-none bg-white/25" />
            <ToolbarButton label="上一曲" onPress={() => send("prev")}>
              <RiSkipBackFill size={13} />
            </ToolbarButton>
            <ToolbarButton label={isPlaying ? "暂停" : "播放"} onPress={() => send("togglePlay")}>
              {isPlaying ? <RiPauseFill size={13} /> : <RiPlayFill size={13} />}
            </ToolbarButton>
            <ToolbarButton label="下一曲" onPress={() => send("next")}>
              <RiSkipForwardFill size={13} />
            </ToolbarButton>
            <span className="mx-1 h-3 w-px flex-none bg-white/25" />
            <ToolbarButton
              label={locked ? "取消锁定" : "锁定（鼠标穿透）"}
              onPress={() => {
                setLocal({ ...view, locked: !locked });
                send("toggleLock");
              }}
            >
              {locked ? <RiLockLine size={14} /> : <RiLockUnlockLine size={14} />}
            </ToolbarButton>
            <ToolbarButton
              label={showTranslation ? "隐藏译文副行（当前：原文 + 译文）" : "显示译文（原文下方）"}
              onPress={handleToggleTranslation}
            >
              <span
                className={clx(
                  "flex size-5 items-center justify-center rounded-full text-[11px] leading-none font-bold",
                  showTranslation ? "bg-white text-black" : "text-white/80",
                )}
              >
                译
              </span>
            </ToolbarButton>
            <ToolbarButton
              label="减小字号"
              onPress={() => {
                const next = Math.max(DESKTOP_LYRICS_FONT_SIZE_MIN, fontSize - DESKTOP_LYRICS_FONT_SIZE_STEP);
                setLocal({ ...view, fontSize: next });
                send("fontSize", { value: next });
              }}
            >
              <span className="text-[11px] leading-none font-semibold">A-</span>
            </ToolbarButton>
            <ToolbarButton
              label="增大字号"
              onPress={() => {
                const next = Math.min(DESKTOP_LYRICS_FONT_SIZE_MAX, fontSize + DESKTOP_LYRICS_FONT_SIZE_STEP);
                setLocal({ ...view, fontSize: next });
                send("fontSize", { value: next });
              }}
            >
              <span className="text-[13px] leading-none font-semibold">A+</span>
            </ToolbarButton>
            <ToolbarButton
              label="关闭桌面歌词"
              onPress={() => {
                send("close");
              }}
            >
              <RiCloseLine size={14} />
            </ToolbarButton>
          </div>
        )}

        {rows.map(row => (
          <div
            key={`${row.current ? "c" : "n"}-${row.line}`}
            className={clx("flex w-full flex-col items-center", showTranslation && row.translation && "gap-1")}
          >
            <LyricLineView
              text={row.line}
              fontSize={fontSize}
              fontFamily={fontFamily}
              color={color}
              activeColor={activeColor}
              current={row.current}
              html={row.html}
            />
            {showTranslation && row.translation ? (
              <LyricLineView
                text={row.translation}
                fontSize={Math.max(13, Math.round(fontSize * 0.62))}
                fontFamily={fontFamily}
                color={translationColor}
                activeColor={activeColor}
                current={row.current}
                className="desktop-lyrics-translation"
              />
            ) : null}
          </div>
        ))}
      </div>
    </div>
  );
};

export default DesktopLyrics;
