import { create } from "zustand";

interface DeepLinkState {
  /** 因未登录而暂存的深链，登录成功后重新打开导入弹窗 */
  pendingLink: string | null;
  setPendingLink: (link: string | null) => void;
  /** 当前导入弹窗中的链接：null 表示关闭，空字符串表示手动粘贴 */
  importLink: string | null;
  importSeq: number;
  openImportModal: (link?: string) => void;
  closeImportModal: () => void;
}

export const useDeepLinkStore = create<DeepLinkState>()(set => ({
  pendingLink: null,
  setPendingLink: link => set({ pendingLink: link }),
  importLink: null,
  importSeq: 0,
  openImportModal: link =>
    set(state => ({
      importLink: link ?? "",
      importSeq: state.importSeq + 1,
    })),
  closeImportModal: () => set({ importLink: null }),
}));
