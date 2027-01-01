import { useBBPPlaylistStore } from "@/store/bbp-playlist";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useExternalPlaylistImportStore } from "@/store/external-playlist-import";
import { useFavoritesStore } from "@/store/favorite";
import { useKugouAuthStore } from "@/store/kugou-auth";
import { useSearchHistory } from "@/store/search-history";
import { useToken } from "@/store/token";
import { useUser } from "@/store/user";

export type StorageItemId =
  | "audio"
  | "cover"
  | "videoFrames"
  | "lyrics"
  | "furigana"
  | "login"
  | "externalPlaylist"
  | "favoritesCache"
  | "searchHistory";

export interface StorageItemMeta {
  id: StorageItemId;
  name: string;
  description: string;
  /** 打开管理弹窗时默认勾选（即原先「清理缓存」的范围） */
  defaultSelected?: boolean;
  /** 清理后无法恢复（手动选择的歌词、账号登录、导入任务等），界面标红提示 */
  irreversible?: boolean;
}

export const STORAGE_ITEMS: StorageItemMeta[] = [
  {
    id: "audio",
    name: "播放音频缓存",
    description: "播放时缓存的音频文件，清理后按需重新获取",
    defaultSelected: true,
  },
  {
    id: "cover",
    name: "本地音乐封面缓存",
    description: "本地音乐提取的内嵌封面，清理后按需重新生成",
    defaultSelected: true,
  },
  {
    id: "videoFrames",
    name: "视频歌词临时画面",
    description: "提取视频歌词时下载的临时画面",
  },
  {
    id: "furigana",
    name: "假名注音词典",
    description: "日语假名注音词典，清理后下次注音时重新下载",
  },
  {
    id: "favoritesCache",
    name: "收藏夹与歌单缓存",
    description: "收藏夹与 BBPlayer 歌单的本地缓存，清理后重新联网获取",
  },
  // 以下为清理后无法恢复的数据，统一放在列表末尾并标红
  {
    id: "lyrics",
    name: "歌词缓存",
    description: "已匹配、手动选择与逐字升级的歌词，清理后无法恢复，只能重新搜索获取",
    irreversible: true,
  },
  {
    id: "login",
    name: "登录 Cookie 与账号状态",
    description: "B 站 Cookie、BBPlayer 与酷狗登录凭证，清理后无法恢复，需重新登录",
    irreversible: true,
  },
  {
    id: "externalPlaylist",
    name: "外部歌单导入数据",
    description: "导入任务、歌词绑定与匹配缓存，清理后未完成的导入无法恢复",
    irreversible: true,
  },
  {
    id: "searchHistory",
    name: "搜索历史",
    description: "搜索框中输入过的历史记录，清理后无法恢复",
    irreversible: true,
  },
];

/** 存放在 WebView localStorage 中、由前端清理的分类 */
const LOCAL_STORAGE_KEYS: Partial<Record<StorageItemId, string[]>> = {
  externalPlaylist: [
    "external-playlist-imports",
    "external-playlist:search-cache:v1",
    "external-playlist:search-cache:v2",
    "external-playlist:rhea-archives:v1",
    "external-playlist:match-cache:v2",
    "external-playlist:trusted-sources:v2",
  ],
  favoritesCache: ["favorites-cache", "fav-folder-items-cache", "bbp-playlist-cache"],
  searchHistory: ["search-history"],
};

export const isLocalStorageItem = (id: StorageItemId): boolean => Boolean(LOCAL_STORAGE_KEYS[id]);

/** 统计各 localStorage 分类占用（按 UTF-16 字符估算字节） */
export function measureLocalStorageItems(): Partial<Record<StorageItemId, number>> {
  const sizes: Partial<Record<StorageItemId, number>> = {};
  for (const [id, keys] of Object.entries(LOCAL_STORAGE_KEYS) as [StorageItemId, string[]][]) {
    let bytes = 0;
    for (const key of keys) {
      try {
        const value = window.localStorage.getItem(key);
        if (value !== null) bytes += (key.length + value.length) * 2;
      } catch {
        // localStorage 不可用时按 0 处理
      }
    }
    sizes[id] = bytes;
  }
  return sizes;
}

const emptyFavoritesState = {
  createdFavorites: [],
  collectedFavorites: [],
  createdOrder: [],
  collectedOrder: [],
  lastFetchAt: 0,
  lastFetchUserMid: "",
};

/** 清理 localStorage 分类：先重置对应 store 的内存状态，再移除持久化键 */
export function clearLocalStorageItems(ids: StorageItemId[]) {
  const selected = new Set(ids);
  if (selected.has("externalPlaylist")) {
    useExternalPlaylistImportStore.setState({ tasks: {}, bindings: {} });
  }
  if (selected.has("favoritesCache")) {
    useFavoritesStore.setState(emptyFavoritesState);
    useBBPPlaylistStore.getState().clearCache();
  }
  if (selected.has("searchHistory")) {
    useSearchHistory.getState().clear();
  }
  for (const id of selected) {
    for (const key of LOCAL_STORAGE_KEYS[id] ?? []) {
      try {
        window.localStorage.removeItem(key);
      } catch {
        // 忽略 localStorage 不可用
      }
    }
  }
}

/** 清理登录 Cookie 后重置前端的登录态与账号缓存 */
export function resetLoginState() {
  useUser.getState().clear();
  useToken.getState().clear();
  useBBPTokenStore.getState().clear();
  useKugouAuthStore.getState().clear();
  useFavoritesStore.setState(emptyFavoritesState);
  useBBPPlaylistStore.getState().clearCache();
  try {
    window.localStorage.removeItem("user-token");
  } catch {
    // 忽略 localStorage 不可用
  }
}
