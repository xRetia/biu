import { useEffect, useState } from "react";
import { useHref, useNavigate, useRoutes } from "react-router";

import { HeroUIProvider, ToastProvider } from "@heroui/react";
import { MotionConfig, MotionGlobalConfig } from "framer-motion";
import moment from "moment";

import { TERMS_VERSION } from "@shared/settings/app-settings";

import { handleDeepLink, retryPendingDeepLink } from "./common/utils/deep-link";
import { startDesktopLyricsController } from "./common/utils/desktop-lyrics";
import { toggleMiniMode } from "./common/utils/mini-player";
import { mapKeyToElectronAccelerator } from "./common/utils/shortcut";
import ImportFavLinkModal from "./components/import-fav-link-modal";
import LoginGuide from "./components/login-guide";
import SyncplayInviteModal from "./components/syncplay-invite-modal";
import TermsGate from "./components/terms-gate";
import Theme from "./components/theme";
import routes from "./routes";
import { warmRefreshCookieCheck } from "./service/request/request-interceptors";
import { useAppUpdateStore } from "./store/app-update";
import { useBBPTokenStore } from "./store/bbp-token";
import { usePlayList } from "./store/play-list";
import { usePlayProgress } from "./store/play-progress";
import { useSettings } from "./store/settings";
import { useShortcutSettings } from "./store/shortcuts";
import { useUser } from "./store/user";

import "moment/locale/zh-cn";

import "overlayscrollbars/overlayscrollbars.css";
import "./app.css";

moment.locale("zh-cn");

/** 覆盖窗（迷你播放器 / 桌面歌词）没有独立入口，条款确认统一在主窗口完成 */
const isOverlayWindow = () => {
  const { hash } = window.location;
  return hash.startsWith("#/mini-player") || hash.startsWith("#/desktop-lyrics");
};

function AppContent() {
  const routeElement = useRoutes(routes);
  const navigate = useNavigate();
  const setUpdate = useAppUpdateStore(s => s.setUpdate);

  // 需要刷新 Cookie 时先在启动阶段预热，让刷新与首屏渲染/接口并行，
  // 而不是让第一个接口请求串行等一轮 refreshCookie 链路
  useEffect(() => {
    warmRefreshCookieCheck();
  }, []);

  useEffect(() => {
    if (window.electron && window.electron.navigate) {
      const removeListener = window.electron.navigate(path => navigate(path));
      return removeListener;
    }
  }, [navigate]);

  // 分享链接：订阅主进程转发的 Biu 深链，并取走启动期间暂存的链接
  useEffect(() => {
    let disposed = false;
    const processLink = (link: string) => {
      if (disposed || !link) return;
      void handleDeepLink(link);
    };
    const flushPending = () => {
      const request = window.electron.takePendingDeepLinks?.();
      if (!request) return;
      void request
        .then(links => {
          if (!disposed) links?.forEach(processLink);
        })
        .catch(() => {});
    };
    const removeListener = window.electron.onDeepLink?.(link => {
      processLink(link);
      // 已通过事件送达的链接从暂存队列取走，避免下次启动重复执行
      flushPending();
    });
    flushPending();
    return () => {
      disposed = true;
      removeListener?.();
    };
  }, []);

  // 登录成功后继续处理因未登录而挂起的深链
  useEffect(() => {
    const offUser = useUser.subscribe((state, prev) => {
      if (state.user?.isLogin && !prev.user?.isLogin) void retryPendingDeepLink();
    });
    const offBbp = useBBPTokenStore.subscribe((state, prev) => {
      if (state.token && !prev.token) void retryPendingDeepLink();
    });
    return () => {
      offUser();
      offBbp();
    };
  }, []);

  // 桌面歌词：设置项驱动歌词条窗口的可见性、鼠标穿透与状态广播
  useEffect(() => {
    return startDesktopLyricsController();
  }, []);

  // 订阅来自主进程的任务栏缩略按钮命令
  useEffect(() => {
    if (window.electron && window.electron.onPlayerCommand) {
      const removeListener = window.electron.onPlayerCommand(cmd => {
        const { prev, next, togglePlay } = usePlayList.getState();
        if (cmd === "prev") {
          prev();
        } else if (cmd === "next") {
          next();
        } else if (cmd === "toggle") {
          togglePlay();
        }
      });
      return removeListener;
    }
  }, []);

  // 订阅来自主进程的全局快捷键命令
  useEffect(() => {
    if (window.electron && window.electron.onShortcutCommand) {
      return window.electron.onShortcutCommand(cmd => {
        const { prev, next, togglePlay, setVolume, volume } = usePlayList.getState();

        switch (cmd) {
          case "togglePlay":
            togglePlay();
            break;
          case "prev":
            prev();
            break;
          case "next":
            next();
            break;
          case "volumeUp":
            setVolume(Math.min(1, volume + 0.05));
            break;
          case "volumeDown":
            setVolume(Math.max(0, volume - 0.05));
            break;
          case "toggleMiniMode":
            toggleMiniMode();
            break;
          default:
            break;
        }
      });
    }
  }, []);

  // 监听应用内快捷键
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // 忽略在输入框中的按键
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) {
        return;
      }

      const shortcut = mapKeyToElectronAccelerator(e);
      if (!shortcut) return;

      const { shortcuts } = useShortcutSettings.getState();
      const matched = shortcuts.find(s => s.shortcut === shortcut);

      if (matched) {
        e.preventDefault();
        const { prev, next, togglePlay, setVolume, volume } = usePlayList.getState();
        switch (matched.id) {
          case "togglePlay":
            togglePlay();
            break;
          case "prev":
            prev();
            break;
          case "next":
            next();
            break;
          case "volumeUp":
            setVolume(Math.min(1, volume + 0.05));
            break;
          case "volumeDown":
            setVolume(Math.max(0, volume - 0.05));
            break;
          case "toggleMiniMode":
            toggleMiniMode();
            break;
          default:
            break;
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    const removeListener = window.electron.onUpdateAvailable(updateInfo => {
      setUpdate({
        isUpdateAvailable: true,
        latestVersion: updateInfo.latestVersion,
        releaseNotes: updateInfo.releaseNotes,
      });
    });

    return () => {
      removeListener();
    };
  }, []);

  useEffect(() => {
    const saveProgress = (force = false) => {
      if (usePlayProgress.getState().currentTime) {
        usePlayProgress.getState().saveCurrentTime(force);
      }
    };
    const handleBeforeUnload = () => saveProgress(true);
    const handlePageHide = () => saveProgress(true);
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") saveProgress(false);
    };

    window.addEventListener("beforeunload", handleBeforeUnload);
    window.addEventListener("pagehide", handlePageHide);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    // 清理函数
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      window.removeEventListener("pagehide", handlePageHide);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, []);

  return (
    <>
      <Theme>{routeElement}</Theme>
      <ImportFavLinkModal />
      <SyncplayInviteModal />
    </>
  );
}

export function App() {
  const navigate = useNavigate();
  const overlayWindow = isOverlayWindow();
  const [settingsHydrated, setSettingsHydrated] = useState(() => overlayWindow || useSettings.persist.hasHydrated());
  const termsAcceptedVersion = useSettings(s => s.termsAcceptedVersion);
  const loginGuideCompleted = useSettings(s => s.loginGuideCompleted);
  const uiCompatMode = useSettings(s => s.uiCompatMode);

  // UI 兼容模式：让 framer-motion 的动画直接落到末帧、不再逐帧合成，从根源消除
  // 部分 AMD 显卡 + WebView2 下 Tooltip 缩放/淡入的闪屏。只影响动画本身，
  // 不切换任何 HeroUI 组件的 DOM 结构（早期写法给 HeroUIProvider 传 disableAnimation
  // 会改掉 Tooltip/Popover/Modal 的包装层与类名，导致布局错乱，不能用）。
  useEffect(() => {
    MotionGlobalConfig.skipAnimations = Boolean(uiCompatMode);
  }, [uiCompatMode]);

  // 主窗口设置异步从本地存储水合：完成后才能判断是否展示首次启动条款页，避免已同意用户看到闪屏
  useEffect(() => {
    if (overlayWindow || useSettings.persist.hasHydrated()) {
      setSettingsHydrated(true);
      return;
    }
    return useSettings.persist.onFinishHydration(() => setSettingsHydrated(true));
  }, [overlayWindow]);

  return (
    <HeroUIProvider navigate={navigate} useHref={useHref} locale="zh-CN">
      <MotionConfig reducedMotion="user">
        <ToastProvider
          placement="top-right"
          toastOffset={64}
          maxVisibleToasts={3}
          toastProps={{
            timeout: 2000,
            color: "primary",
            classNames: {
              base: ["backdrop-blur-2xl backdrop-saturate-150 border border-white/10 dark:border-white/5 shadow-lg"],
            },
          }}
          regionProps={{
            classNames: {
              base: "z-[99999]",
            },
          }}
        />
        {overlayWindow || settingsHydrated ? (
          !overlayWindow && (termsAcceptedVersion ?? 0) < TERMS_VERSION ? (
            <Theme>
              <TermsGate />
            </Theme>
          ) : !overlayWindow && !loginGuideCompleted ? (
            <Theme>
              <LoginGuide />
            </Theme>
          ) : (
            <AppContent />
          )
        ) : null}
      </MotionConfig>
    </HeroUIProvider>
  );
}
