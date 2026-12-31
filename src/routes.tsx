import { lazy, Suspense, type ComponentType } from "react";
import type { RouteObject } from "react-router";

import Layout from "./layout";

const lazyPage = (loader: () => Promise<{ default: ComponentType }>) => {
  const Page = lazy(loader);
  return (
    <Suspense fallback={null}>
      <Page />
    </Suspense>
  );
};

const routes: RouteObject[] = [
  {
    path: "/",
    element: <Layout />,
    children: [
      {
        index: true,
        element: lazyPage(() => import("./pages/music-recommend")),
      },
      {
        path: "later",
        element: lazyPage(() => import("./pages/later")),
      },
      {
        path: "history",
        element: lazyPage(() => import("./pages/history")),
      },
      {
        path: "follow",
        element: lazyPage(() => import("./pages/follow-list")),
      },
      {
        path: "collection/:id",
        element: lazyPage(() => import("./pages/video-collection")),
      },
      {
        path: "external-playlist/:mediaId",
        element: lazyPage(() => import("./pages/external-playlist-search")),
      },
      {
        path: "user/:id",
        element: lazyPage(() => import("./pages/user-profile")),
      },
      {
        path: "settings",
        element: lazyPage(() => import("./pages/settings")),
      },
      {
        path: "download-list",
        element: lazyPage(() => import("./pages/download-list")),
      },
      {
        path: "dynamic-feed",
        element: lazyPage(() => import("./pages/dynamic-feed")),
      },
      {
        path: "local-music",
        element: lazyPage(() => import("./pages/local-music")),
      },
      {
        path: "search",
        element: lazyPage(() => import("./pages/search")),
      },
      {
        path: "empty",
        element: lazyPage(() => import("./pages/empty")),
      },
    ],
  },
  {
    path: "mini-player",
    element: lazyPage(() => import("./pages/mini-player")),
  },
  {
    path: "desktop-lyrics",
    element: lazyPage(() => import("./pages/desktop-lyrics")),
  },
  {
    path: "tray-menu",
    element: lazyPage(() => import("./pages/tray-menu")),
  },
  {
    path: "*",
    element: lazyPage(() => import("./pages/not-found")),
  },
];

export default routes;
