import { RiArrowDownSLine, RiGroupLine } from "@remixicon/react";

import { stripSyncplayRoomKeySuffix } from "@/common/utils/syncplay-room-key";
import DesktopLyricsToggle from "@/components/desktop-lyrics-toggle";
import IconButton from "@/components/icon-button";
import MusicDownloadButton from "@/components/music-download-button";
import MusicPlayMode from "@/components/music-play-mode";
import MusicRate from "@/components/music-rate";
import MusicVolume from "@/components/music-volume";
import OpenPlaylistDrawerButton from "@/components/open-playlist-drawer-button";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";
import { useSyncplayStore } from "@/store/syncplay";

const RightControl = () => {
  const playId = usePlayList(s => s.playId);
  const getPlayItem = usePlayList(s => s.getPlayItem);
  const updateSettings = useSettings(s => s.update);
  const openSyncplayModal = useModalStore(s => s.openSyncplayModal);
  const syncplayStatus = useSyncplayStore(s => s.status);
  const syncplayRoom = useSyncplayStore(s => s.room);

  return (
    <div className="flex h-full items-center justify-end gap-1">
      <MusicPlayMode />
      <IconButton
        radius="full"
        variant="light"
        onPress={openSyncplayModal}
        className="size-8 min-w-8"
        aria-label="一起听"
        tooltip={syncplayStatus === "connected" ? `一起听：${stripSyncplayRoomKeySuffix(syncplayRoom)}` : "一起听"}
        color={syncplayStatus === "connected" ? "primary" : undefined}
      >
        <RiGroupLine size={18} />
      </IconButton>
      <DesktopLyricsToggle />
      {Boolean(playId) && getPlayItem()?.source !== "local" && <MusicDownloadButton />}
      <OpenPlaylistDrawerButton />
      <MusicVolume />
      <MusicRate />
      <IconButton
        radius="full"
        variant="light"
        onPress={() => updateSettings({ playbarCollapsed: true })}
        className="ml-1 size-8 min-w-8"
        aria-label="折叠播放栏"
        tooltip="折叠"
      >
        <RiArrowDownSLine size={18} />
      </IconButton>
    </div>
  );
};

export default RightControl;
