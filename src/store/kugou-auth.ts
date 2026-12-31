import { create } from "zustand";
import { persist } from "zustand/middleware";

import { StoreNameMap } from "@shared/store";

interface KugouAuthState {
  token?: string;
  userid?: string;
}

interface KugouAuthAction {
  setAuth: (token: string, userid: string) => void;
  clear: () => void;
}

/** 酷狗扫码登录凭证：仅用于请求 PlaylistOut 解析完整酷狗歌单 */
export const useKugouAuthStore = create<KugouAuthState & KugouAuthAction>()(
  persist(
    set => ({
      token: undefined,
      userid: undefined,
      setAuth: (token, userid) =>
        set(() => ({
          token,
          userid,
        })),
      clear: () =>
        set(() => ({
          token: undefined,
          userid: undefined,
        })),
    }),
    {
      name: "kugou-auth",
      partialize: state => ({
        token: state.token,
        userid: state.userid,
      }),
      storage: {
        getItem: async () => {
          const store = await window.electron.getStore(StoreNameMap.KugouAccount);

          return {
            state: store,
          };
        },
        setItem: async (_, value) => {
          if (value.state) {
            await window.electron.setStore(StoreNameMap.KugouAccount, value.state);
          }
        },
        removeItem: async () => {
          await window.electron.clearStore(StoreNameMap.KugouAccount);
        },
      },
    },
  ),
);
