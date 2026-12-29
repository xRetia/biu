import { create } from "zustand";

interface State {
  /** 当前导入状态弹窗展示的任务 key */
  taskKey: string | null;
  open: (taskKey: string) => void;
  close: () => void;
}

/** 导入状态弹窗的开关状态（非持久化） */
export const useExternalImportStatusStore = create<State>(set => ({
  taskKey: null,
  open: taskKey => set({ taskKey }),
  close: () => set({ taskKey: null }),
}));
