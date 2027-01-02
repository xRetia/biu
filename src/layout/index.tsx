import React, { useEffect, useState } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { Outlet, useLocation } from "react-router";

import { useFullScreenCovered } from "@/common/hooks/use-full-screen-covered";
import log from "@/common/utils/log";
import ConfirmModal from "@/components/confirm-modal";
import Fallback from "@/components/error-fallback";
import { useListLyrics } from "@/components/lyrics/video/from-list";
import MarqueeLights from "@/components/marquee-lights";
import PlayBar from "@/layout/playbar";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import Navbar from "./navbar";
import SideNav from "./side";

const ListLyricsResult = React.lazy(() => import("@/components/lyrics/video/list-result"));
// 弹窗类重组件按需加载：首次打开前不进入启动 chunk 集合
const FavoritesSelectModal = React.lazy(() => import("@/components/favorites-select-modal"));
const VideoPagesDownloadSelectModal = React.lazy(() => import("@/components/video-pages-download-select-modal"));
const ReleaseNoteModal = React.lazy(() => import("@/components/release-note-modal"));
const ImagePreview = React.lazy(() => import("@/components/image-preview"));
const PlayListDrawer = React.lazy(() => import("@/components/music-playlist-drawer"));
const FullScreenPlayer = React.lazy(() => import("@/components/full-screen-player"));
const SyncplayModal = React.lazy(() => import("@/components/syncplay-modal"));

/** 首次打开后才挂载（之后保持挂载以保留关闭动画）；避免启动时加载未用到的弹窗 chunk。 */
function LazyMount({ when, children }: { when: boolean; children: React.ReactNode }) {
  const [mounted, setMounted] = useState(when);
  useEffect(() => {
    if (when && !mounted) setMounted(true);
  }, [when, mounted]);
  return mounted ? children : null;
}

function ListLyricsPreview() {
  const visible = useListLyrics(s => Boolean(s.request && !s.request.hidden));
  return visible ? (
    <React.Suspense fallback={null}>
      <ListLyricsResult />
    </React.Suspense>
  ) : null;
}

const Layout = () => {
  const updateUser = useUser(state => state.updateUser);
  const location = useLocation();
  const playbarCollapsed = useSettings(s => s.playbarCollapsed);
  const syncplayModalOpen = useModalStore(s => s.isSyncplayModalOpen);
  const setSyncplayModalOpen = useModalStore(s => s.setSyncplayModalOpen);
  const fullScreenOpen = useModalStore(s => s.isFullScreenPlayerOpen);
  const favSelectOpen = useModalStore(s => s.isFavSelectModalOpen);
  const videoPageDownloadOpen = useModalStore(s => s.isVideoPageDownloadModalOpen);
  const releaseNoteOpen = useModalStore(s => s.isReleaseNoteModalOpen);
  const playListDrawerOpen = useModalStore(s => s.isPlayListDrawerOpen);
  const imagePreviewOpen = useModalStore(s => Boolean(s.imagePreviewData));
  const init = usePlayList(s => s.init);
  const fullScreenCovered = useFullScreenCovered();

  useEffect(() => {
    updateUser();
    init();
  }, [init]);

  return (
    <ErrorBoundary
      FallbackComponent={Fallback}
      resetKeys={[location.pathname]}
      onError={(error, info) => {
        log.error("[ErrorBoundary]", error, info);
      }}
    >
      <div className="flex h-full flex-col">
        <MarqueeLights />
        <div className="flex min-h-0 w-full flex-1">
          <SideNav />
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            {/* 毛玻璃导航栏：absolute 悬浮于内容之上，内容可滚动穿过其下方。
                播放器盖住时只摘掉它的 backdrop-filter（见 Navbar 的 covered），
                元素本身继续绘制 —— 它是窗口的拖拽区之一。 */}
            <div className="absolute inset-x-0 top-0 z-40 h-16">
              <Navbar covered={fullScreenCovered} />
            </div>
            {/* 页面内容与播放栏在抽屉底下完全看不见，动画结束后整棵子树不再参与绘制 */}
            <div
              className={`main-content relative flex min-h-0 flex-1 flex-col overflow-hidden ${
                playbarCollapsed ? "playbar-collapsed" : ""
              } ${fullScreenCovered ? "invisible" : ""}`}
            >
              <div className="min-h-0 flex-1">
                <Outlet />
              </div>
              {/* 统一 wrapper 结构：折叠/展开只切换 class，不改变 DOM 层级，避免 PlayBar 重新挂载导致播放中断 */}
              <div
                className={`pointer-events-none absolute z-50 ${
                  playbarCollapsed ? "right-4 bottom-4" : "inset-x-0 bottom-0 px-4 pb-4"
                }`}
              >
                <div className={`pointer-events-auto ${playbarCollapsed ? "inline-block" : "w-full"}`}>
                  <PlayBar />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      {/* 每个懒加载组件独立 Suspense 边界，某个弹窗加载 chunk 时不会把其它弹窗一起切走 */}
      <ConfirmModal />
      <LazyMount when={favSelectOpen}>
        <React.Suspense fallback={null}>
          <FavoritesSelectModal />
        </React.Suspense>
      </LazyMount>
      <LazyMount when={videoPageDownloadOpen}>
        <React.Suspense fallback={null}>
          <VideoPagesDownloadSelectModal />
        </React.Suspense>
      </LazyMount>
      <LazyMount when={releaseNoteOpen}>
        <React.Suspense fallback={null}>
          <ReleaseNoteModal />
        </React.Suspense>
      </LazyMount>
      <LazyMount when={imagePreviewOpen}>
        <React.Suspense fallback={null}>
          <ImagePreview />
        </React.Suspense>
      </LazyMount>
      <LazyMount when={playListDrawerOpen}>
        <React.Suspense fallback={null}>
          <PlayListDrawer />
        </React.Suspense>
      </LazyMount>
      <LazyMount when={fullScreenOpen}>
        <React.Suspense fallback={null}>
          <FullScreenPlayer />
        </React.Suspense>
      </LazyMount>
      <ListLyricsPreview />
      <LazyMount when={syncplayModalOpen}>
        <React.Suspense fallback={null}>
          <SyncplayModal isOpen={syncplayModalOpen} onOpenChange={setSyncplayModalOpen} />
        </React.Suspense>
      </LazyMount>
    </ErrorBoundary>
  );
};

export default Layout;
