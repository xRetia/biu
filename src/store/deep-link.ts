import { create } from "zustand";

interface DeepLinkState {
  /** 因未登录而暂存的深链，登录成功后自动执行 */
  pendingLink: string | null;
  setPendingLink: (link: string | null) => void;
}

export const useDeepLinkStore = create<DeepLinkState>()(set => ({
  pendingLink: null,
  setPendingLink: link => set({ pendingLink: link }),
}));
