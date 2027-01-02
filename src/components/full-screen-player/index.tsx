import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { Drawer, DrawerBody, DrawerContent, Image, Modal, ModalBody, ModalContent, ModalHeader } from "@heroui/react";
import { RiArrowDownSLine, RiArrowLeftSLine, RiArrowRightSLine, RiCloseLine, RiSettings3Line } from "@remixicon/react";
import { useClickAway } from "ahooks";
import clsx from "classnames";
import { readableColor } from "color2k";
import { useShallow } from "zustand/shallow";

import { Themes } from "@/common/constants/theme";
import { hexToHsl, resolveTheme, isHex } from "@/common/utils/color";
import { formatUrlProtocol } from "@/common/utils/url";
import AudioWaveform from "@/components/audio-waveform";
import Lyrics from "@/components/lyrics";
import UtilityControls from "@/components/lyrics/utility-controls";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";

import Empty from "../empty";
import IconButton from "../icon-button";
import WindowAction from "../window-action";
import CommentPanel from "./comment-panel";
import { useGlassmorphism } from "./glassmorphism";
import PageList from "./page-list";
import PlayList from "./play-list";
import PlayerCapsule from "./player-capsule";
import FullScreenProgressBar from "./progress-bar";
import FullScreenPlayerSettingsPanel from "./settings-panel";

const platform = window.electron.getPlatform();

const FullScreenPlayer = () => {
  const isOpen = useModalStore(s => s.isFullScreenPlayerOpen);
  const close = useModalStore(s => s.closeFullScreenPlayer);
  const { playId, list } = usePlayList(
    useShallow(state => ({
      playId: state.playId,
      list: state.list,
    })),
  );
  const primaryColor = useSettings(s => s.primaryColor);
  const themeMode = useSettings(s => s.themeMode);
  const {
    showLyrics,
    showSpectrum,
    showCover,
    showBlurredBackground,
    backgroundDim,
    backgroundColor,
    spectrumColor,
    lyricsColor,
  } = useFullScreenPlayerSettings(
    useShallow(s => ({
      showLyrics: s.showLyrics,
      showSpectrum: s.showSpectrum,
      showCover: s.showCover,
      showBlurredBackground: s.showBlurredBackground,
      backgroundDim: s.backgroundDim,
      backgroundColor: s.backgroundColor,
      spectrumColor: s.spectrumColor,
      lyricsColor: s.lyricsColor,
    })),
  );
  const playItem = list.find(item => item.id === playId);
  const isLocal = playItem?.source === "local";
  // 本地音频（音乐库）仍然走联网匹配；只有本地视频这类「同目录伴生视频」场景
  // 才只在本机找词，避免把音轨文件名当成搜索词发出去。
  const localAudio = isLocal && playItem?.type === "audio";
  const lyricsVisible = showLyrics && (!isLocal || localAudio || !!window.electron?.videoLyrics?.match);

  const [windowWidth, setWindowWidth] = useState(typeof window !== "undefined" ? window.innerWidth : 1000);
  const [windowHeight, setWindowHeight] = useState(typeof window !== "undefined" ? window.innerHeight : 800);
  const [isPageListOpen, setIsPageListOpen] = useState(false);
  const [isPlayListOpen, setIsPlayListOpen] = useState(false);
  const [isCommentOpen, setIsCommentOpen] = useState(false);
  const [isUiVisible, setIsUiVisible] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isLyricsSearchOpen, setIsLyricsSearchOpen] = useState(false);
  const [isLyricsControlsOpen, setIsLyricsControlsOpen] = useState(false);
  const pageListRef = useRef<HTMLDivElement>(null);
  const playListRef = useRef<HTMLDivElement>(null);
  const commentRef = useRef<HTMLDivElement>(null);
  const hideUiTimeoutRef = useRef<number | null>(null);
  const wasLyricsControlsOpenRef = useRef(false);

  useClickAway(() => {
    if (isPageListOpen) {
      setIsPageListOpen(false);
    }
  }, pageListRef);
  useClickAway(() => {
    if (isPlayListOpen) {
      setIsPlayListOpen(false);
    }
  }, playListRef);
  useClickAway(
    () => {
      // 图片预览打开时，点击预览层不应关闭评论面板
      if (useModalStore.getState().imagePreviewData) return;
      if (isCommentOpen) {
        setIsCommentOpen(false);
      }
    },
    commentRef,
    "mousedown",
  );

  useEffect(() => {
    if (!isOpen) return;

    const handleResize = () => {
      setWindowWidth(window.innerWidth);
      setWindowHeight(window.innerHeight);
    };
    window.addEventListener("resize", handleResize);

    // Initial check
    handleResize();

    return () => window.removeEventListener("resize", handleResize);
  }, [isOpen]);

  useEffect(() => {
    return () => {
      if (hideUiTimeoutRef.current) {
        window.clearTimeout(hideUiTimeoutRef.current);
        hideUiTimeoutRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (isOpen) {
      setIsUiVisible(true);
    }
  }, [isOpen]);

  // 播放器折叠时关闭评论弹窗，避免再次展开时仍停留在上次打开的状态
  useEffect(() => {
    if (!isOpen) {
      setIsCommentOpen(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isUiVisible && isSettingsOpen) {
      setIsSettingsOpen(false);
    }
  }, [isUiVisible, isSettingsOpen]);

  /**
   * 字号/偏移弹窗打开期间冻结自动隐藏，关闭后恢复普通计时。
   *
   * 调节时指针停在 body 级 portal 的弹窗上，DrawerBody 收不到 mousemove，
   * 「静止 3 秒」的定时器会照常触发 —— `showControls` 变 false 后整个控制组
   * 连同 Popover 和滑杆一起卸载，拖动中的滑杆随即丢失 pointer capture，
   * 表现为「按钮闪一下、调整脱手」。
   *
   * 只冻结「正在操作」的这段时间：弹窗一关就重新起 3 秒表，鼠标不在动也一样，
   * 免得控制栏关掉弹窗后永远挂着不消失。首次挂载（wasOpen=false）不主动起表，
   * 保持原来的「打开播放器后等首次鼠标移动再计时」。
   */
  useEffect(() => {
    const wasOpen = wasLyricsControlsOpenRef.current;
    wasLyricsControlsOpenRef.current = isLyricsControlsOpen;

    if (isLyricsControlsOpen) {
      if (hideUiTimeoutRef.current) {
        window.clearTimeout(hideUiTimeoutRef.current);
        hideUiTimeoutRef.current = null;
      }
      return;
    }

    if (!wasOpen || isSettingsOpen) return;

    if (hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
    }
    hideUiTimeoutRef.current = window.setTimeout(() => {
      setIsUiVisible(false);
    }, 3000);
  }, [isLyricsControlsOpen, isSettingsOpen]);

  const handleMouseEnter = () => {
    if (hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
      hideUiTimeoutRef.current = null;
    }
    if (!isUiVisible) {
      setIsUiVisible(true);
    }
  };

  /** 打开评论面板：收起左右侧滑面板 */
  const openComments = () => {
    setIsPageListOpen(false);
    setIsPlayListOpen(false);
    setIsUiVisible(true);
    setIsCommentOpen(true);
  };

  const scheduleHideUi = (delay: number) => {
    if (isSettingsOpen || isLyricsControlsOpen) return;
    if (hideUiTimeoutRef.current) {
      window.clearTimeout(hideUiTimeoutRef.current);
    }
    hideUiTimeoutRef.current = window.setTimeout(() => {
      setIsUiVisible(false);
    }, delay);
  };

  const handleMouseLeave = () => {
    scheduleHideUi(3000);
  };

  const coverSrc = formatUrlProtocol(playItem?.pageCover || playItem?.cover);
  const { effectsProfile, bgLayerA, bgLayerB, activeBgLayer, cssVars, blurredCover, overlayAlpha } = useGlassmorphism(
    coverSrc,
    primaryColor,
    isOpen,
    // 没手动调过压暗值就传 undefined，由 glassmorphism 按封面亮度自适应
    backgroundDim === undefined ? undefined : backgroundDim / 100,
  );
  /** 换歌交叉淡入时两层各自对应一张预先糊好的小图，渲染路径里没有 filter: blur */
  const blurredA = blurredCover(bgLayerA.coverSrc);
  const blurredB = blurredCover(bgLayerB.coverSrc);

  const computedForegroundHex = useMemo(() => {
    if (showBlurredBackground) return undefined;
    const baseBg =
      backgroundColor && isHex(backgroundColor) ? backgroundColor : Themes[resolveTheme(themeMode)].colors!.background;
    try {
      return readableColor(baseBg as string);
    } catch {
      return undefined;
    }
  }, [backgroundColor, themeMode, showBlurredBackground]);

  const themeVars = useMemo(() => {
    const vars: React.CSSProperties = {
      ...cssVars,
      ["--heroui-primary" as any]: hexToHsl(primaryColor),
      ["--heroui-primary-foreground" as any]: hexToHsl(readableColor(primaryColor)),
    };
    if (computedForegroundHex) {
      vars["--heroui-foreground" as any] = hexToHsl(computedForegroundHex);
    }
    return vars;
  }, [cssVars, primaryColor, computedForegroundHex]);

  const appTheme = useMemo(() => resolveTheme(themeMode), [themeMode]);

  if (!playItem) return null;

  const coverSize = Math.max(220, Math.min(windowWidth * 0.42, windowHeight * 0.42, 480));

  return (
    <Drawer
      isOpen={isOpen}
      onClose={close}
      placement="bottom"
      size="full"
      backdrop="transparent"
      radius="none"
      isDismissable={false}
      hideCloseButton
    >
      <DrawerContent
        className={clsx("bg-background text-foreground relative h-full overflow-hidden", {
          dark: showBlurredBackground || appTheme === "dark",
          light: !showBlurredBackground && appTheme === "light",
        })}
        style={{
          ...themeVars,
          cursor: isUiVisible ? "auto" : "none",
        }}
      >
        {onClose =>
          !isOpen ? (
            <Empty />
          ) : (
            <DrawerBody
              className="group/player relative flex flex-row gap-0 overflow-hidden bg-transparent p-0"
              onMouseEnter={handleMouseEnter}
              onMouseLeave={handleMouseLeave}
              onFocusCapture={() => setIsUiVisible(true)}
              onMouseMove={() => {
                if (!isUiVisible) {
                  setIsUiVisible(true);
                }
                scheduleHideUi(3000);
              }}
            >
              {/* 不要给 DrawerBody 加 inert：inert 节点不参与鼠标命中检测，
                  隐藏后 onMouseMove/onMouseEnter 收不到，isUiVisible 永远回不到 true */}
              {!showBlurredBackground && (
                <div aria-hidden className="absolute inset-0 -z-10" style={{ backgroundColor: backgroundColor }} />
              )}
              {showBlurredBackground && (
                // 背景是静态图，非当前层用 visibility: hidden 而不是只给 opacity: 0 ——
                // opacity:0 的层仍可能参与合成，visibility:hidden 才真正不绘制；
                // visibility 用 0s 延迟到淡出结束再切，交叉淡入效果保持不变。
                //
                // 这里曾试过 `will-change: transform` 把背景提成独立合成层，想让它
                // 「只光栅化一次」。实测无效：13.5% → 13.5%（背景图本身只占 0.4%，
                // 毛玻璃 0.3%）。真正的成本源是频谱画布在抽屉子树里每帧触发整窗合成，
                // 已在频谱那边用 Portal 移出抽屉解决，见下方 showSpectrum 的注释。
                <div aria-hidden className="pointer-events-none absolute inset-0 -z-10 overflow-hidden">
                  <div
                    className="absolute inset-0"
                    style={{
                      opacity: activeBgLayer === "a" ? 1 : 0,
                      visibility: activeBgLayer === "a" ? "visible" : "hidden",
                      // 进入时立刻可见再淡入；离开时先淡出，结束才切 visibility
                      transition:
                        activeBgLayer === "a"
                          ? `opacity ${effectsProfile.transitionMs}ms ease, visibility 0s linear 0s`
                          : `opacity ${effectsProfile.transitionMs}ms ease, visibility 0s linear ${effectsProfile.transitionMs}ms`,
                    }}
                  >
                    {blurredA && (
                      <div
                        className="absolute inset-0 bg-cover bg-center"
                        style={{ backgroundImage: `url(${blurredA})`, opacity: 0.92 }}
                      />
                    )}
                    <div className="absolute inset-0" style={{ background: bgLayerA.gradientBackground }} />
                  </div>
                  <div
                    className="absolute inset-0"
                    style={{
                      opacity: activeBgLayer === "b" ? 1 : 0,
                      visibility: activeBgLayer === "b" ? "visible" : "hidden",
                      transition:
                        activeBgLayer === "b"
                          ? `opacity ${effectsProfile.transitionMs}ms ease, visibility 0s linear 0s`
                          : `opacity ${effectsProfile.transitionMs}ms ease, visibility 0s linear ${effectsProfile.transitionMs}ms`,
                    }}
                  >
                    {blurredB && (
                      <div
                        className="absolute inset-0 bg-cover bg-center"
                        style={{ backgroundImage: `url(${blurredB})`, opacity: 0.92 }}
                      />
                    )}
                    <div className="absolute inset-0" style={{ background: bgLayerB.gradientBackground }} />
                  </div>
                </div>
              )}
              <div
                className={`absolute top-0 right-0 left-0 z-20 flex w-full items-center justify-between gap-2 px-4 py-4 transition-opacity duration-200 ${isUiVisible ? "opacity-100" : "pointer-events-none opacity-0"}`}
              >
                <div className="window-no-drag flex items-center space-x-2 rounded-full border border-white/12 bg-black/25 py-1 pr-3 pl-1 shadow-[0_10px_30px_-10px_rgb(0_0_0/0.5)] backdrop-blur-xl">
                  <IconButton title="关闭弹窗" onPress={onClose} className="text-white">
                    <RiArrowDownSLine size={24} />
                  </IconButton>
                  <h2 className="max-w-[40vw] truncate text-base font-medium text-white select-none">
                    {playItem.pageTitle || playItem.title}
                  </h2>
                  <IconButton
                    title="设置"
                    tooltip="设置"
                    className="text-white"
                    onPress={() => {
                      if (hideUiTimeoutRef.current) {
                        window.clearTimeout(hideUiTimeoutRef.current);
                        hideUiTimeoutRef.current = null;
                      }
                      setIsUiVisible(true);
                      setIsSettingsOpen(true);
                    }}
                  >
                    <RiSettings3Line size={20} />
                  </IconButton>
                </div>
                {/* 封面关闭时：播放器胶囊紧贴窗口控制按钮右侧 */}
                <div className="flex items-center gap-2">
                  {!isLocal && !showCover && <PlayerCapsule compact />}
                  <div className="window-no-drag flex items-center rounded-full border border-white/12 bg-black/25 px-1 backdrop-blur-xl">
                    {platform === "linux" || platform === "windows" ? <WindowAction /> : null}
                  </div>
                </div>
              </div>

              <div className="flex h-full w-full items-center justify-center">
                {!isLocal && showCover && (
                  <div
                    className={clsx(
                      "flex h-full w-full items-center px-12",
                      showLyrics ? "justify-end" : "justify-center",
                    )}
                  >
                    <div className="flex flex-col items-center gap-6">
                      <Image
                        src={coverSrc}
                        fallbackSrc={formatUrlProtocol(playItem?.cover)}
                        radius="lg"
                        className="transition-shadow ease-out"
                        classNames={{
                          wrapper: "pointer-events-none",
                          img: "w-full h-full object-cover select-none pointer-events-none",
                        }}
                        style={{
                          width: coverSize,
                          height: coverSize,
                          boxShadow: `0 28px 90px -35px rgb(var(--glow-rgb) / 0.55), 0 10px 32px -18px rgb(0 0 0 / 0.55)`,
                          transition: `box-shadow ${effectsProfile.transitionMs}ms ease`,
                          aspectRatio: "1 / 1",
                        }}
                      />
                      {/* 封面下方：播放控件胶囊（不自动隐藏） */}
                      <PlayerCapsule />
                    </div>
                  </div>
                )}

                {lyricsVisible && (
                  <div
                    className={clsx(
                      "h-full w-full overflow-hidden py-24 pr-[130px] pl-12",
                      !showCover || isLocal ? "flex items-center justify-center" : "",
                    )}
                  >
                    <Lyrics
                      color={lyricsColor}
                      centered={!showCover || isLocal}
                      localOnly={!localAudio && isLocal}
                      showControls={isUiVisible}
                      onOpenComments={playItem.type === "mv" ? openComments : undefined}
                      onSearchOpenChange={setIsLyricsSearchOpen}
                      onControlsOpenChange={setIsLyricsControlsOpen}
                    />
                  </div>
                )}
              </div>

              {/* 歌词未显示时仍保留评论和音量控制。 */}
              {isUiVisible && !lyricsVisible && (
                <div className="pointer-events-none absolute inset-0 z-20 flex items-end justify-end px-12 py-24">
                  <div className="pointer-events-auto mr-[2px] mb-[75px]">
                    <UtilityControls onOpenComments={playItem.type === "mv" ? openComments : undefined} />
                  </div>
                </div>
              )}

              {showSpectrum &&
                // 频谱画布必须渲染到 body 上，不能用普通子节点。
                //
                // 抽屉根节点（HeroUI DrawerContent）是 `overflow: auto` 的全屏滚动容器，
                // 里面任何一帧重绘都会连带整块 1920×1080 重新合成。实测：同一块
                // 1420×50、同样 30fps 绘制的画布，放在抽屉里 GPU 13.53%，挂到 body 上
                // 只有 2.65% —— 视觉位置完全一致（都是 (250, 990)），差 5 倍。
                // 而且降帧率无效：60fps→5fps GPU 只从 9.5% 变到 10.8%，停掉才归零，
                // 说明成本是「每次更新触发一次整窗合成」，与频率无关。
                //
                // 之前试过 will-change / contain / isolation / position:fixed，全部无效
                // （13.5% → 13.5%）；只有真正离开抽屉的 DOM 子树才有用，所以这里用 Portal。
                //
                // 代价是它不再属于抽屉的层叠上下文，会盖在弹窗上面，所以下面的
                // 评论面板/设置/歌词搜索打开时先把它摘掉 —— 上游这几种情况下
                // 频谱本来就压在面板下面看不见，视觉一致。
                !isCommentOpen &&
                !isSettingsOpen &&
                !isLyricsSearchOpen &&
                createPortal(
                  <div
                    className="pointer-events-none flex w-full justify-center"
                    style={{
                      position: "fixed",
                      left: 0,
                      right: 0,
                      bottom: isUiVisible ? 20 : 8,
                      zIndex: 60,
                      transition: "bottom 300ms ease",
                    }}
                  >
                    <div className="max-w-8xl mx-auto flex w-full justify-center px-6">
                      <AudioWaveform
                        width={Math.min(1400, Math.max(600, Math.round(windowWidth * 0.85)))}
                        height={30}
                        barCount={Math.max(80, Math.min(200, Math.round((windowWidth * 0.85) / 4)))}
                        barColor={spectrumColor || "currentColor"}
                      />
                    </div>
                  </div>,
                  document.body,
                )}

              {/* 底部进度条：贴紧窗口最底部，带辉光 */}
              <div
                className={clsx(
                  "absolute inset-x-0 bottom-0 z-40 transition-opacity duration-300 ease-out",
                  isUiVisible ? "pointer-events-auto opacity-100" : "pointer-events-none opacity-0",
                )}
              >
                <FullScreenProgressBar isDisabled={!isUiVisible} />
              </div>

              {/* 右侧：分集列表按钮，箭头 < */}
              {isUiVisible && playItem.hasMultiPart && !isPageListOpen && (
                <div className="absolute top-1/2 right-0 z-20 -translate-y-1/2">
                  <IconButton
                    className="h-24 w-6 min-w-0 rounded-l-xl rounded-r-none bg-white/10 px-0 backdrop-blur-md transition-colors hover:bg-white/20"
                    onPress={() => {
                      setIsPlayListOpen(false);
                      setIsPageListOpen(true);
                    }}
                    tooltip="显示分集列表"
                    tooltipProps={{
                      placement: "left",
                    }}
                  >
                    <RiArrowLeftSLine size={24} className="text-white/80" />
                  </IconButton>
                </div>
              )}

              <PageList
                ref={pageListRef}
                className={`absolute top-1/2 right-0 z-30 -translate-y-1/2 rounded-r-none transition-all duration-300 ease-out ${
                  isPageListOpen
                    ? "translate-x-0 opacity-100"
                    : "pointer-events-none invisible translate-x-full opacity-0"
                }`}
                style={{
                  width: 280,
                  height: "min(60vh, 420px)",
                }}
                onClose={() => setIsPageListOpen(false)}
              />

              {/* 左侧：播放列表按钮，箭头 > */}
              {isUiVisible && !isPlayListOpen && (
                <div className="absolute top-1/2 left-0 z-20 -translate-y-1/2">
                  <IconButton
                    className="h-24 w-6 min-w-0 rounded-l-none rounded-r-xl bg-white/10 px-0 backdrop-blur-md transition-colors hover:bg-white/20"
                    onPress={() => {
                      setIsPageListOpen(false);
                      setIsPlayListOpen(true);
                    }}
                    tooltip="显示播放列表"
                    tooltipProps={{
                      placement: "right",
                    }}
                  >
                    <RiArrowRightSLine size={24} className="text-white/80" />
                  </IconButton>
                </div>
              )}

              <PlayList
                ref={playListRef}
                className={`absolute top-1/2 left-0 z-30 -translate-y-1/2 rounded-l-none transition-all duration-300 ease-out ${
                  isPlayListOpen
                    ? "translate-x-0 opacity-100"
                    : "pointer-events-none invisible -translate-x-full opacity-0"
                }`}
                style={{
                  width: 320,
                  height: "min(60vh, 420px)",
                }}
                onClose={() => setIsPlayListOpen(false)}
              />

              {/* 底部：评论面板，从下往上滑出 */}
              <CommentPanel
                ref={commentRef}
                className={`window-no-drag absolute inset-x-0 bottom-0 z-50 transition-all duration-300 ease-out ${
                  isCommentOpen
                    ? "translate-y-0 opacity-100"
                    : "pointer-events-none invisible translate-y-full opacity-0"
                }`}
                style={{
                  height: "min(80vh, 700px)",
                  borderRadius: "var(--heroui-radius-medium) var(--heroui-radius-medium) 0 0",
                }}
                onClose={() => setIsCommentOpen(false)}
              />

              <Modal
                disableAnimation
                isOpen={isSettingsOpen}
                onOpenChange={setIsSettingsOpen}
                radius="lg"
                size="md"
                placement="center"
                hideCloseButton
                isDismissable
                classNames={{
                  base: "bg-black/25 backdrop-blur-2xl backdrop-saturate-150 border border-white/12 shadow-[0_10px_30px_-10px_rgb(0_0_0/0.5)]",
                }}
                className="text-white"
                style={{
                  ["--heroui-foreground" as any]: hexToHsl("#ffffff"),
                }}
              >
                <ModalContent>
                  <ModalHeader className="flex-row justify-between gap-4 text-left">
                    <h2 className="text-lg font-semibold">播放器设置</h2>
                    {/* 与播放器内其他玻璃胶囊同一套材质，避免用 HeroUI 默认那个纯黑 X */}
                    <IconButton
                      title="关闭"
                      tooltip="关闭"
                      aria-label="关闭播放器设置"
                      className="size-8 min-w-8 rounded-full border border-white/12! bg-white/10! text-white/80 hover:bg-white/20! hover:text-white!"
                      onPress={() => setIsSettingsOpen(false)}
                    >
                      <RiCloseLine size={18} />
                    </IconButton>
                  </ModalHeader>
                  <ModalBody>
                    <FullScreenPlayerSettingsPanel autoDim={overlayAlpha} />
                  </ModalBody>
                </ModalContent>
              </Modal>
            </DrawerBody>
          )
        }
      </DrawerContent>
    </Drawer>
  );
};

export default FullScreenPlayer;
