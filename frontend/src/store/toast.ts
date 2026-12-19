import { create } from "zustand";

export type ToastType = "info" | "success" | "error";

interface ToastItem {
  id: number;
  message: string;
  type: ToastType;
}

interface ToastState {
  items: ToastItem[];
  push: (message: string, type?: ToastType) => void;
  dismiss: (id: number) => void;
}

let nextId = 1;

export const useToast = create<ToastState>(set => ({
  items: [],
  push: (message, type = "info") => {
    const id = nextId++;
    set(state => ({ items: [...state.items, { id, message, type }] }));
    window.setTimeout(() => {
      set(state => ({ items: state.items.filter(item => item.id !== id) }));
    }, 3600);
  },
  dismiss: id => set(state => ({ items: state.items.filter(item => item.id !== id) })),
}));

export const toast = {
  info: (message: string) => useToast.getState().push(message, "info"),
  success: (message: string) => useToast.getState().push(message, "success"),
  error: (message: string) => useToast.getState().push(message, "error"),
};
