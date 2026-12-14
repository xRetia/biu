import React from "react";
import { createPortal } from "react-dom";

import { Tooltip, Switch } from "@heroui/react";
import { RiQuestionLine } from "@remixicon/react";

import { getPlayModeList, PlayMode } from "@/common/constants/audio";
import IconButton from "@/components/icon-button";
import { usePlayList } from "@/store/play-list";

const PlayModeList = getPlayModeList(18);

/** 主界面：普通毛玻璃（不含 glass-menu 标记，避免控件 hover 高亮） */
const defaultGlassContent =
  "bg-background/70 backdrop-blur-2xl backdrop-saturate-150 border border-white/10 dark:border-white/5";

/** 全屏播放器：胶囊同款深色毛玻璃 */
const darkGlassContent =
  "bg-black/25 backdrop-blur-2xl backdrop-saturate-150 border border-white/12 shadow-[0_10px_30px_-10px_rgb(0_0_0/0.5)]";

/** base slot：只负责定位，不需要背景/边框（避免和 content 叠加出双框） */
const baseClass = "bg-transparent border-0 shadow-none";

interface MusicPlayModeProps {
  /** "default" = 主界面普通毛玻璃；"dark" = 全屏播放器胶囊同款深色毛玻璃 */
  variant?: "default" | "dark";
}

const MusicPlayMode = ({ variant = "default" }: MusicPlayModeProps) => {
  const playMode = usePlayList(s => s.playMode);
  const togglePlayMode = usePlayList(s => s.togglePlayMode);
  const shouldKeepPagesOrderInRandomPlayMode = usePlayList(s => s.shouldKeepPagesOrderInRandomPlayMode);
  const setShouldKeepPagesOrderInRandomPlayMode = usePlayList(s => s.setShouldKeepPagesOrderInRandomPlayMode);
  const useShuffleBagRandom = usePlayList(s => s.useShuffleBagRandom);
  const setUseShuffleBagRandom = usePlayList(s => s.setUseShuffleBagRandom);
  const [isOpen, setIsOpen] = React.useState(false);
  const [showAlgorithmHelp, setShowAlgorithmHelp] = React.useState(false);
  const [helpStyle, setHelpStyle] = React.useState<React.CSSProperties>({});
  const closeTimer = React.useRef<number | null>(null);
  const helpCloseTimer = React.useRef<number | null>(null);
  const helpButtonRef = React.useRef<HTMLButtonElement | null>(null);

  React.useEffect(() => {
    if (!isOpen) {
      setShowAlgorithmHelp(false);
      if (helpCloseTimer.current) {
        clearTimeout(helpCloseTimer.current);
        helpCloseTimer.current = null;
      }
    }
  }, [isOpen]);

  React.useEffect(() => {
    return () => {
      if (helpCloseTimer.current) {
        clearTimeout(helpCloseTimer.current);
      }
    };
  }, []);

  const openAlgorithmHelp = () => {
    if (helpCloseTimer.current) {
      clearTimeout(helpCloseTimer.current);
      helpCloseTimer.current = null;
    }

    const rect = helpButtonRef.current?.getBoundingClientRect();
    if (rect) {
      const width = Math.min(340, window.innerWidth - 16);
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - width - 8));
      const estimatedHeight = 160;
      const top =
        rect.bottom + estimatedHeight + 8 > window.innerHeight
          ? Math.max(8, rect.top - estimatedHeight - 8)
          : rect.bottom + 8;

      setHelpStyle({ position: "fixed", top, left, width, zIndex: 9999 });
    }

    setShowAlgorithmHelp(true);
  };

  const closeAlgorithmHelpWithDelay = () => {
    if (helpCloseTimer.current) {
      clearTimeout(helpCloseTimer.current);
    }
    helpCloseTimer.current = window.setTimeout(() => {
      setShowAlgorithmHelp(false);
      helpCloseTimer.current = null;
    }, 150);
  };

  const closeAlgorithmHelp = () => {
    if (helpCloseTimer.current) {
      clearTimeout(helpCloseTimer.current);
      helpCloseTimer.current = null;
    }
    setShowAlgorithmHelp(false);
  };

  const openPopover = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
    setIsOpen(true);
  };

  const closePopoverWithDelay = () => {
    if (closeTimer.current) {
      clearTimeout(closeTimer.current);
    }
    closeTimer.current = window.setTimeout(() => {
      setIsOpen(false);
      closeTimer.current = null;
    }, 150);
  };

  if (playMode === PlayMode.Random) {
    const contentClass = variant === "dark" ? darkGlassContent : defaultGlassContent;

    return (
      <Tooltip
        disableAnimation
        isOpen={isOpen}
        onOpenChange={setIsOpen}
        placement="top"
        closeDelay={150}
        classNames={{
          base: baseClass,
          content: contentClass,
        }}
        content={
          <div
            onMouseEnter={openPopover}
            onMouseLeave={closePopoverWithDelay}
            className="flex max-w-[360px] flex-col gap-2 px-3 py-2"
          >
            <Switch
              size="sm"
              disableAnimation
              isSelected={shouldKeepPagesOrderInRandomPlayMode}
              onValueChange={setShouldKeepPagesOrderInRandomPlayMode}
              classNames={{
                wrapper: variant === "dark" ? "text-white" : undefined,
              }}
            >
              <span className={variant === "dark" ? "text-white/90" : "text-foreground/90"}>保持分集顺序</span>
            </Switch>

            <div className="flex items-start gap-1">
              <Switch
                size="sm"
                disableAnimation
                isSelected={useShuffleBagRandom}
                onValueChange={setUseShuffleBagRandom}
                classNames={{
                  wrapper: variant === "dark" ? "text-white" : undefined,
                }}
              >
                <span className={variant === "dark" ? "text-white/90" : "text-foreground/90"}>新版随机</span>
              </Switch>

              <button
                ref={helpButtonRef}
                type="button"
                aria-label="新版随机说明"
                className={`flex h-4 w-4 flex-none items-center justify-center rounded-full ${
                  variant === "dark" ? "text-white/55 hover:text-white" : "text-foreground/50 hover:text-foreground"
                }`}
                onMouseEnter={openAlgorithmHelp}
                onMouseLeave={closeAlgorithmHelpWithDelay}
                onFocus={openAlgorithmHelp}
                onBlur={closeAlgorithmHelpWithDelay}
              >
                <RiQuestionLine size={14} />
              </button>

              {showAlgorithmHelp
                ? createPortal(
                    <div
                      data-react-aria-top-layer="true"
                      className={`${contentClass} rounded-large p-3 text-xs leading-relaxed shadow-[0_10px_30px_-10px_rgb(0_0_0/0.35)] ${
                        variant === "dark" ? "text-white/75" : "text-foreground/75"
                      }`}
                      style={helpStyle}
                      onMouseEnter={() => {
                        openPopover();
                        openAlgorithmHelp();
                      }}
                      onMouseLeave={() => {
                        closeAlgorithmHelp();
                        closePopoverWithDelay();
                      }}
                    >
                      <p>
                        <span className={variant === "dark" ? "font-medium text-white" : "text-foreground font-medium"}>
                          真随机（默认）
                        </span>
                        ：每次独立抽取，允许重复。更意外，但可能反复听到同几首，长期覆盖不均匀。
                      </p>
                      <p className="mt-1.5">
                        <span className={variant === "dark" ? "font-medium text-white" : "text-foreground font-medium"}>
                          新版随机
                        </span>
                        ：歌曲按随机顺序播放，一轮内每首最多播一次；上一首 / 下一首沿播放历史双向切换，
                        走到记录两端后继续抽新歌。一轮播完后开启新一轮。
                      </p>
                    </div>,
                    document.body,
                  )
                : null}
            </div>
          </div>
        }
      >
        <IconButton
          className="flex-none"
          aria-label="播放模式"
          onPress={togglePlayMode}
          onMouseEnter={openPopover}
          onMouseLeave={closePopoverWithDelay}
        >
          {PlayModeList.find(item => item.value === playMode)?.icon}
        </IconButton>
      </Tooltip>
    );
  }

  return (
    <IconButton className="flex-none" aria-label="播放模式" onPress={togglePlayMode}>
      {PlayModeList.find(item => item.value === playMode)?.icon}
    </IconButton>
  );
};

export default MusicPlayMode;
