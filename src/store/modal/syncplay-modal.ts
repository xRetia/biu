import type { StateCreator } from "zustand";

import type { SyncplayRoomInvite } from "@/common/utils/syncplay-invite";

export interface SyncplayModalState {
  isSyncplayModalOpen: boolean;
  /** 通过分享链接收到的房间邀请，弹窗打开后填入表单并消费掉 */
  syncplayInvite?: SyncplayRoomInvite;
  /** 通过分享链接收到的房间邀请确认框（确认后直接加入） */
  syncplayInvitePrompt?: SyncplayRoomInvite;
  openSyncplayModal: () => void;
  openSyncplayInvite: (invite: SyncplayRoomInvite) => void;
  consumeSyncplayInvite: () => void;
  promptSyncplayInvite: (invite: SyncplayRoomInvite) => void;
  clearSyncplayInvitePrompt: () => void;
  closeSyncplayModal: () => void;
  setSyncplayModalOpen: (isOpen: boolean) => void;
}

export const createSyncplayModalSlice: StateCreator<SyncplayModalState> = set => ({
  isSyncplayModalOpen: false,
  syncplayInvite: undefined,
  syncplayInvitePrompt: undefined,
  openSyncplayModal: () => set({ isSyncplayModalOpen: true }),
  openSyncplayInvite: invite => set({ isSyncplayModalOpen: true, syncplayInvite: invite }),
  consumeSyncplayInvite: () => set({ syncplayInvite: undefined }),
  promptSyncplayInvite: invite => set({ syncplayInvitePrompt: invite }),
  clearSyncplayInvitePrompt: () => set({ syncplayInvitePrompt: undefined }),
  closeSyncplayModal: () => set({ isSyncplayModalOpen: false }),
  setSyncplayModalOpen: (isOpen: boolean) => set({ isSyncplayModalOpen: isOpen }),
});
