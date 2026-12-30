import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { Button } from "@heroui/react";
import { RiExpandDiagonalLine, RiPauseFill, RiPlayFill, RiSkipBackFill, RiSkipForwardFill } from "@remixicon/react";
import clx from "classnames";
import { useShallow } from "zustand/react/shallow";

import type { MiniPlayerMainStateSnapshot } from "@/common/utils/mini-player";
import type { WebPlayerParams } from "@/service/web-player";

import { ReactComponent as LogoIcon } from "@/assets/icons/logo.svg";
import { getPlayModeList } from "@/common/constants/audio";
import { canReuseCachedLyrics, getLyricBindingKey } from "@/common/utils/lyrics-binding";
import { readLyricsCacheEntry } from "@/common/utils/lyrics-cache";
import { createBroadcastChannel, toggleMiniMode, type MiniPlayerViewSettings } from "@/common/utils/mini-player";
import Image from "@/components/image";
import { getExternalPlaylistBoundLyrics, getLyricsAuto, parseLrcToLines } from "@/components/lyrics/get-lyrics";
import { localLyricsCacheKey, resolveLocalLyrics } from "@/components/lyrics/local-lyrics";
import MarqueeLights from "@/components/marquee-lights";
import { usePlayProgress } from "@/store/play-progress";
import { useSettings } from "@/store/settings";
import { StoreNameMap } from "@shared/store";

import { usePlayState } from "./play-state";
import { useStyle } from "./use-style";

const PlayModeList = getPlayModeList(16);

/** 窗口四周留给自绘投影的透明边距（主进程开窗时按同一组值放大窗口）：上沿 0，左右各 10，下方 20 */
const [GUTTER_TOP, GUTTER_X, GUTTER_BOTTOM] = (new URLSearchParams(window.location.search).get("gutter") ?? "0,10,20")
  .split(",")
  .map(value => Number(value) || 0);

/** 胶囊圆角：两端全圆、中间直边（半径取面板高度的一半），光带跟着贴着胶囊轮廓走 */
const PANEL_RADIUS = Math.round((window.innerHeight - GUTTER_TOP - GUTTER_BOTTOM) / 2);

/** 玻璃上的圆形按钮：常态无底色，hover 时才浮出一层薄片 */
const glassBtn =
  "window-no-drag size-6 min-w-6 rounded-full bg-transparent! text-foreground/75 hover:bg-black/10! hover:text-primary! dark:text-foreground/85 dark:hover:bg-white/15!";

/** 无缝循环时两份文字之间的间隔 */
const MARQUEE_SEPARATOR = "\u00A0\u00A0\u00A0";
/** 滚动基准速度（像素/秒）：时长按文字宽度换算，写死秒数会让长句飞过去 */
const MARQUEE_PX_PER_SECOND = 40;
/** 一圈的时长下限（秒），短句滚得太快反而看不清 */
const MARQUEE_MIN_DURATION = 6;
/** 溢出后先静止展示句首的时间（ms） */
const MARQUEE_START_DELAY = 1400;

/**
 * 条件滚动文字：文字宽度 > 容器宽度时无缝滚动，否则居中静止。
 * 溢出时渲染双份文字 + marquee-scroll（translateX(-50%)）实现无缝循环。
 *
 * 宽度用探针量，不读分支内元素的 scrollWidth：分支一切换那些节点就脱离文档，
 * 读不到宽度还会让溢出判定来回翻转，滚动延迟永远被重置。
 */
const MarqueeText = memo(({ text, className }: { text: string; className?: string }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [textWidth, setTextWidth] = useState(0);
  const [isOverflow, setIsOverflow] = useState(false);
  const [canScroll, setCanScroll] = useState(false);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const measure = () => {
      const probe = document.createElement("span");
      probe.className = className ?? "";
      probe.style.cssText = "position:absolute;left:0;top:0;visibility:hidden;white-space:nowrap;";
      probe.textContent = text;
      container.appendChild(probe);
      const width = probe.offsetWidth;
      container.removeChild(probe);

      setTextWidth(width);
      setIsOverflow(width > container.clientWidth + 1);
    };

    measure();

    const ro = new ResizeObserver(measure);
    ro.observe(container);
    return () => ro.disconnect();
  }, [text, className]);

  // 换句重新计时，先看清句首再起滚动
  useEffect(() => {
    if (!isOverflow) {
      setCanScroll(false);
      return;
    }
    setCanScroll(false);
    const timer = setTimeout(() => setCanScroll(true), MARQUEE_START_DELAY);
    return () => clearTimeout(timer);
  }, [text, isOverflow]);

  const duration = Math.max(MARQUEE_MIN_DURATION, textWidth / MARQUEE_PX_PER_SECOND);
  const isScrolling = isOverflow && canScroll;

  // 容器节点在两个分支之间保持不变，探针和 ResizeObserver 才一直挂在同一个元素上
  // 溢出但尚未起滚时左对齐，保证停顿期间能看到句首；未溢出保持居中
  return (
    <div
      ref={containerRef}
      className={clx("overflow-hidden", !isScrolling && (isOverflow ? "flex justify-start" : "flex justify-center"))}
    >
      {isScrolling ? (
        // key 让换句时动画从头开始，否则新句子从上一句的位移中间冒出来
        <div key={text} className="flex w-max" style={{ animation: `marquee-scroll ${duration}s linear infinite` }}>
          <span className={className}>{text}</span>
          <span className={className} aria-hidden>
            {MARQUEE_SEPARATOR}
          </span>
          <span className={className} aria-hidden>
            {text}
          </span>
          <span className={className} aria-hidden>
            {MARQUEE_SEPARATOR}
          </span>
        </div>
      ) : (
        <span className={className}>{text}</span>
      )}
    </div>
  );
});

const CoverView = memo(() => {
  const cover = usePlayState(s => s.cover);
  const isPlaying = usePlayState(s => s.isPlaying);

  return (
    // 黑胶唱片：黑色盘托 + 中间圆形封面（唱片标）+ 固定高光，封面随播放旋转
    <div className="mini-cover relative size-11 flex-shrink-0">
      <div className={clx("vinyl-label", isPlaying && "vinyl-label--playing")}>
        {cover ? (
          <Image
            removeWrapper
            radius="none"
            src={cover}
            params="192w_192h_1c.avif"
            loading="eager"
            decoding="async"
            className="size-full"
            style={{
              transform: "translateZ(0)",
              backfaceVisibility: "hidden",
              willChange: "transform",
              contain: "paint",
            }}
          />
        ) : (
          // 无封面时显示 logo 占位
          <div className="flex size-full items-center justify-center bg-white/10">
            <LogoIcon className="text-foreground/35 size-4" />
          </div>
        )}
      </div>
      <span aria-hidden className="vinyl-groove" />
      <span aria-hidden className="vinyl-gloss" />
    </div>
  );
});

// 单行文本：默认显示当前歌词行，hover 时换成「歌名 - 歌手」，无歌词时始终显示歌名（沿用原版交互）
const InfoView = memo(
  ({
    title,
    ownerName,
    lyrics,
    activeLyricIndex,
    isHovered,
  }: {
    title?: string;
    ownerName?: string;
    lyrics: LyricLine[];
    activeLyricIndex: number;
    isHovered: boolean;
  }) => {
    const lyric = lyrics.length > 0 && activeLyricIndex >= 0 ? lyrics[activeLyricIndex]?.text?.trim() : "";
    const lyricStyle = "text-center text-[13px] leading-tight font-semibold tracking-tight whitespace-nowrap";
    const metaStyle = "text-center text-[13px] font-medium whitespace-nowrap";

    if (isHovered) {
      if (!title) return <span className="text-foreground/45 text-center text-[13px]">暂无播放内容</span>;
      return <MarqueeText text={ownerName ? `${title} - ${ownerName}` : title} className={metaStyle} />;
    }

    if (lyric) {
      return (
        <div key={`${activeLyricIndex}:${lyric}`} className="animate-[lyric-rise_260ms_ease-out]">
          <MarqueeText text={lyric} className={lyricStyle} />
        </div>
      );
    }

    if (!title) return <span className="text-foreground/45 text-center text-[13px]">暂无播放内容</span>;
    return <MarqueeText text={title} className={metaStyle} />;
  },
);

const MiniPlayer = () => {
  const { isSingle, isPlaying, title, playMode, ownerName } = usePlayState(
    useShallow(state => ({
      isSingle: state.isSingle,
      isPlaying: state.isPlaying,
      title: state.title,
      playMode: state.playMode,
      ownerName: state.ownerName,
    })),
  );
  const lyrics = usePlayState(s => s.lyrics);
  const [lyricOffset, setLyricOffset] = useState(0);
  const [isHovered, setIsHovered] = useState(false);
  const currentTime = usePlayProgress(s => s.currentTime);
  const setCurrentTime = usePlayProgress(s => s.setCurrentTime);
  const updatePlayState = usePlayState(state => state.update);
  const bcRef = useRef<BroadcastChannel>(null);

  // 光带开关：设置由主窗口唯一写入，本窗口只读 + 收推送
  const marqueeFromSettings = useSettings(s => s.marqueeEnabled);
  const [viewOverride, setViewOverride] = useState<MiniPlayerViewSettings | null>(null);
  const marqueeEnabled = viewOverride?.marquee ?? marqueeFromSettings;

  // 歌词加载去重：同一 bvid+cid 且绑定身份未变时只拉一次；切歌/绑定更新时以最新请求为准
  const loadedLyricsKeyRef = useRef<string>("");
  const lyricsRequestIdRef = useRef(0);
  const snapshotRef = useRef<MiniPlayerMainStateSnapshot | null>(null);

  const postMessage = (type: string, state?: any) => {
    if (!bcRef.current) return;
    bcRef.current.postMessage({
      from: "mini",
      data: {
        type,
        state,
      },
      ts: Date.now(),
    });
  };

  useStyle();

  const playModeIcon = useMemo(() => {
    return PlayModeList.find(item => item.value === playMode)?.icon;
  }, [playMode]);

  // 异步加载歌词（同曲同绑定去重；旧请求完成后不得覆盖新曲/新绑定结果）
  const loadLyrics = async (
    bvid: string,
    cid: string,
    songTitle: string,
    duration?: number,
    artist?: string,
    binding?: ExternalPlaylistLyricBinding,
    force = false,
  ) => {
    const bindingKey = getLyricBindingKey(binding);
    const requestKey = `${bvid}-${cid}|${bindingKey}`;
    if (!force && loadedLyricsKeyRef.current === requestKey) return;
    loadedLyricsKeyRef.current = requestKey;
    const requestId = ++lyricsRequestIdRef.current;

    // 切歌或切换绑定瞬间先清空上一版歌词，避免按新歌进度高亮旧歌词
    usePlayState.getState().update({ ...usePlayState.getState(), lyrics: [] });

    try {
      const cached = await readLyricsCacheEntry(bvid, cid);
      if (requestId !== lyricsRequestIdRef.current) return;
      const cachedUsable = canReuseCachedLyrics(cached, binding ? bindingKey : undefined);
      const lines = cachedUsable ? parseLrcToLines(cached.lyrics) : [];
      // 无缓存偏移时显式归零，避免残留上一首的偏移
      setLyricOffset(typeof cached?.offset === "number" ? cached.offset : 0);

      let nextLines = lines;
      if (!nextLines.length) {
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
        if (result?.lyrics.length) nextLines = result.lyrics;
      }

      if (requestId !== lyricsRequestIdRef.current) return;
      usePlayState.getState().update({ ...usePlayState.getState(), lyrics: nextLines });
    } catch {
      // 静默失败
    }
  };

  // 本地歌曲：无 bvid/cid，走 local-<playId> 缓存 + 同目录 .lrc + 互联网搜索链
  const loadLocalLyrics = async (key: string, state: MiniPlayerMainStateSnapshot) => {
    if (!state.playId) return;
    loadedLyricsKeyRef.current = key;
    const requestId = ++lyricsRequestIdRef.current;

    usePlayState.getState().update({ ...usePlayState.getState(), lyrics: [] });

    try {
      const result = await resolveLocalLyrics({
        id: state.playId,
        audioPath: state.localAudioPath,
        title: state.title || "",
        artist: state.ownerName,
        duration: state.duration || undefined,
      });
      if (requestId !== lyricsRequestIdRef.current) return;

      const store = await window.electron.getStore(StoreNameMap.LyricsCache);
      if (requestId !== lyricsRequestIdRef.current) return;
      const cached = store?.[key];
      setLyricOffset(typeof cached?.offset === "number" ? cached.offset : 0);

      if (result?.lyrics.length) {
        usePlayState.getState().update({ ...usePlayState.getState(), lyrics: result.lyrics });
      }
    } catch {
      // 静默失败
    }
  };

  useEffect(() => {
    bcRef.current = createBroadcastChannel();
    postMessage("init");

    bcRef.current.onmessage = ev => {
      const { from, type, offset, settings, state } = ev.data || {};
      if (from !== "main") return;

      // 0. 歌词偏移实时同步：主窗口调整歌词偏移时同步应用
      if (type === "lyricsOffset" && typeof offset === "number") {
        setLyricOffset(offset);
        return;
      }
      if (type === "settings" && settings) {
        setViewOverride(settings);
        return;
      }
      if (type === "lyricsCacheRefresh") {
        const current = snapshotRef.current;
        if (current?.bvid && current.cid && ev.data?.bvid === current.bvid) {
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
          current?.source === "local" &&
          current.playId &&
          ev.data?.localKey === localLyricsCacheKey(current.playId)
        ) {
          void loadLocalLyrics(ev.data.localKey, current);
        }
        return;
      }
      if (!state) return;

      snapshotRef.current = state;

      // 1. 播放进度（小窗只显示歌词，进度用于定位当前歌词行）
      if (typeof state.currentTime === "number") {
        setCurrentTime(state.currentTime);
      }

      // 2. 更新 play-state（isPlaying, title, cover 等）
      updatePlayState(state);

      // 3. 歌词去重加载：bvid/cid、歌词绑定（或本地 playId）变化时触发
      if (state.bvid && state.cid) {
        void loadLyrics(state.bvid, state.cid, state.title || "", state.duration, state.ownerName, state.lyricBinding);
      } else if (state.source === "local" && state.playId) {
        const key = localLyricsCacheKey(state.playId);
        if (loadedLyricsKeyRef.current !== key) {
          void loadLocalLyrics(key, state);
        }
      } else {
        // 无 bvid/cid → 清空歌词
        lyricsRequestIdRef.current += 1;
        loadedLyricsKeyRef.current = "";
        if (lyrics.length) {
          usePlayState.getState().update({ ...usePlayState.getState(), lyrics: [] });
        }
      }
    };

    return () => {
      if (!bcRef.current) return;
      bcRef.current.close();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const togglePlayMode = () => {
    postMessage("togglePlayMode");
  };

  const prev = () => {
    postMessage("prev");
  };

  const togglePlay = () => {
    postMessage("togglePlay");
  };

  const next = () => {
    postMessage("next");
  };

  // 倒序找最后一个 time <= 当前进度 + 偏移 的歌词行
  const activeLyricIndex = useMemo(() => {
    if (!lyrics.length) return -1;
    const currentMs = currentTime * 1000 + lyricOffset;
    for (let i = lyrics.length - 1; i >= 0; i -= 1) {
      if (currentMs >= lyrics[i].time) return i;
    }
    return 0;
  }, [currentTime, lyrics, lyricOffset]);

  return (
    <div className="window-drag h-screen w-screen overflow-hidden select-none" data-tauri-drag-region="deep">
      <div className="h-full w-full" style={{ padding: `${GUTTER_TOP}px ${GUTTER_X}px ${GUTTER_BOTTOM}px` }}>
        {/* 光带贴着胶囊面板边缘游走 */}
        <MarqueeLights
          mode="listen"
          thickness={3}
          bandCount={2}
          radius={PANEL_RADIUS}
          inset={{ top: GUTTER_TOP, right: GUTTER_X, bottom: GUTTER_BOTTOM, left: GUTTER_X }}
          zIndex={60}
          isPlaying={isPlaying}
          enabled={marqueeEnabled}
        />
        {/* 底板整块由页面画：半透明胶囊 + 1px 浅边框 + 自绘投影（#9） */}
        <div
          className={clx("mini-panel flex h-full w-full items-center gap-2.5 px-3")}
          style={{ borderRadius: PANEL_RADIUS }}
          onMouseEnter={() => setIsHovered(true)}
          onMouseLeave={() => setIsHovered(false)}
        >
          <CoverView />
          {/* 右栏：上行歌词、下行控件；行高填满面板，标题贴顶、控件贴底，
            两块之间的空隙由 justify-between 分配，不在上下留一圈无用的空白 */}
          <div className="flex h-full min-w-0 flex-1 flex-col justify-between py-1.5">
            <div className="flex h-4 items-center justify-center overflow-hidden">
              <InfoView
                title={title}
                ownerName={ownerName}
                lyrics={lyrics}
                activeLyricIndex={activeLyricIndex}
                isHovered={isHovered}
              />
            </div>
            <div className="flex items-center justify-between">
              <Button
                isIconOnly
                size="sm"
                variant="light"
                disableAnimation
                onPress={togglePlayMode}
                className={clx(glassBtn, "size-5 min-w-5")}
                aria-label="播放模式"
              >
                {playModeIcon}
              </Button>
              <div className="flex items-center gap-1.5">
                <Button
                  isDisabled={!title || isSingle}
                  isIconOnly
                  size="sm"
                  variant="light"
                  disableAnimation
                  onPress={prev}
                  className={glassBtn}
                  aria-label="上一首"
                >
                  <RiSkipBackFill size={13} />
                </Button>
                <Button
                  isDisabled={!title}
                  isIconOnly
                  size="sm"
                  variant="solid"
                  color="primary"
                  radius="full"
                  disableAnimation
                  onPress={() => {
                    togglePlay();
                  }}
                  className="window-no-drag mini-play size-6 min-w-6 text-white"
                  aria-label={isPlaying ? "暂停" : "播放"}
                >
                  {isPlaying ? <RiPauseFill size={12} /> : <RiPlayFill size={13} />}
                </Button>
                <Button
                  isDisabled={!title || isSingle}
                  isIconOnly
                  size="sm"
                  variant="light"
                  disableAnimation
                  onPress={() => {
                    next();
                  }}
                  className={glassBtn}
                  aria-label="下一首"
                >
                  <RiSkipForwardFill size={13} />
                </Button>
              </div>
              <Button
                isIconOnly
                size="sm"
                variant="light"
                disableAnimation
                onPress={toggleMiniMode}
                className={clx(glassBtn, "size-5 min-w-5")}
                aria-label="返回主界面"
              >
                <RiExpandDiagonalLine size={12} />
              </Button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

export default MiniPlayer;
