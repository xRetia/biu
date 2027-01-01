import moment from "moment";
import { create } from "zustand";
import { persist } from "zustand/middleware";

import { StoreNameMap } from "@shared/store";

interface TokenState {
  /** 刷新 cookie 使用 */
  tokenData?: {
    refresh_token?: string;
  };
  /** 下次检测刷新时间 */
  nextCheckRefreshTime?: number;
}

interface Action {
  updateToken: (info: Partial<TokenState>) => void;
  clear: () => void;
}

const LEGACY_LOCAL_KEY = "user-token";

/** refresh_token 存加密 store；首次读取时把旧版本 localStorage 里的 token 迁走并删除明文。 */
const tokenStorage = {
  getItem: async () => {
    try {
      const store = await window.electron?.getStore(StoreNameMap.UserToken);
      if (store && typeof store === "object") {
        return { state: store };
      }
      const legacy = window.localStorage.getItem(LEGACY_LOCAL_KEY);
      if (legacy) {
        const parsed: unknown = JSON.parse(legacy);
        const state =
          parsed && typeof parsed === "object" && "state" in parsed ? (parsed as { state?: unknown }).state : parsed;
        if (state && typeof state === "object") {
          await window.electron?.setStore?.(StoreNameMap.UserToken, state as StoreDataMap[StoreNameMap.UserToken]);
          window.localStorage.removeItem(LEGACY_LOCAL_KEY);
          return { state };
        }
      }
    } catch {
      // 读取失败按未登录处理
    }
    return { state: undefined };
  },

  setItem: async (_, value) => {
    if (value.state && window.electron?.setStore) {
      await window.electron.setStore(StoreNameMap.UserToken, value.state as StoreDataMap[StoreNameMap.UserToken]);
    }
  },

  removeItem: async () => {
    await window.electron?.clearStore?.(StoreNameMap.UserToken);
  },
};

export const useToken = create<TokenState & Action>()(
  persist(
    set => ({
      tokenData: {},
      nextCheckRefreshTime: moment().unix(),
      updateToken: async (info: Partial<TokenState>) => {
        set(state => ({ ...state, ...info }));
      },
      clear: () => {
        set({
          tokenData: undefined,
          nextCheckRefreshTime: undefined,
        });
      },
    }),
    {
      name: LEGACY_LOCAL_KEY,
      storage: tokenStorage,
      partialize: state => ({
        tokenData: state.tokenData,
        nextCheckRefreshTime: state.nextCheckRefreshTime,
      }),
    },
  ),
);
