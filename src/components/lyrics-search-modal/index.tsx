import type { ChangeEvent } from "react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";

import { Button, Input, Modal, ModalBody, ModalContent, ModalHeader, Tab, Tabs, addToast } from "@heroui/react";

import { saveSelectedLyrics } from "@/common/utils/lyrics-cache";
import { isSyncplayActive } from "@/common/utils/syncplay-hooks";
import { parseLrcToLines, serializeLrcToText } from "@/components/lyrics/get-lyrics";
import { songLyricsCacheKey } from "@/components/lyrics/local-lyrics";
import {
  LYRIC_FILE_ACCEPT,
  MAX_LYRIC_FILE_BYTES,
  decodeLyricFile,
  parseLyricFile,
} from "@/components/lyrics/lyric-file";
import { manualLyricsChosen } from "@/components/lyrics/video/one-click";
import QuickVideoButton from "@/components/lyrics/video/quick-button";
import { usePlayList } from "@/store/play-list";

import type { AdoptLyricsHandler } from "./netease-tab";

import EditTab, { type ShownLyrics } from "./edit-tab";
import KugouTab from "./kugou-tab";
import NeteaseTab from "./netease-tab";
import QQMusicTab from "./qqmusic-tab";
import SubtitleTab from "./subtitle-tab";

const NETEASE_TYPE_SONG = 1;
const DEFAULT_LIMIT = 20;

const VideoLyricsTab = lazy(() => import("./video-lyrics-tab"));
type LyricsSearchTab = "netease" | "qqmusic" | "kugou" | "subtitle" | "video" | "edit";

interface Props {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onLyricsAdopted?: (lyricsText?: string, tLyricsText?: string) => void;
  /** 播放页正在显示的歌词和偏移，供「修改歌词」使用。 */
  shown?: () => ShownLyrics;
  offset?: number;
}

const LyricsSearchModal = ({ isOpen, onOpenChange, onLyricsAdopted, shown, offset }: Props) => {
  const playId = usePlayList(state => state.playId);
  const mediaKey = usePlayList(state => songLyricsCacheKey(state.getPlayItem()));
  const canExtract = !!window.electron?.videoLyrics;
  const getPlayItem = usePlayList(state => state.getPlayItem);
  const [keyword, setKeyword] = useState("");
  const [activeTab, setActiveTab] = useState<LyricsSearchTab>("netease");
  const [videoOpened, setVideoOpened] = useState(false);
  const mainPlaying = usePlayList(state => state.isPlaying);
  const [neteaseSongs, setNeteaseSongs] = useState<NeteaseSong[]>([]);
  const [qqMusicSongs, setQQMusicSongs] = useState<QQMusicSong[]>([]);
  const [kugouSongs, setKugouSongs] = useState<KugouSong[]>([]);
  const [neteaseLoading, setNeteaseLoading] = useState(false);
  const [qqMusicLoading, setQQMusicLoading] = useState(false);
  const [kugouLoading, setKugouLoading] = useState(false);
  const keywordRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resetSearchState = useCallback(() => {
    setNeteaseSongs([]);
    setQQMusicSongs([]);
    setKugouSongs([]);
    setNeteaseLoading(false);
    setQQMusicLoading(false);
    setKugouLoading(false);
  }, []);

  const resetState = useCallback(() => {
    setKeyword("");
    setActiveTab("netease");
    setVideoOpened(false);
    resetSearchState();
  }, [resetSearchState]);

  useEffect(() => {
    if (!isOpen) return;
    const playItem = getPlayItem();
    if (playItem) {
      setKeyword(playItem.pageTitle || playItem.title);
      resetSearchState();
    }
  }, [playId, isOpen, getPlayItem, resetSearchState]);

  useEffect(() => {
    keywordRef.current = keyword;
  }, [keyword]);

  const handleSubmit = useCallback(
    async (tab: LyricsSearchTab = activeTab) => {
      // 视频字幕标签页按当前稿件自动加载，不走关键词搜索
      if (tab === "subtitle" || tab === "video" || tab === "edit") return;

      const query = keywordRef.current.trim();
      if (query === "") return;

      resetSearchState();

      if (tab === "netease") {
        try {
          setNeteaseLoading(true);
          const res = await window.electron.searchNeteaseSongs({
            s: query,
            type: NETEASE_TYPE_SONG,
            limit: DEFAULT_LIMIT,
            offset: 0,
          });

          setNeteaseSongs(res?.result?.songs ?? []);
        } catch {
          setNeteaseSongs([]);
          addToast({ title: "网易云搜索失败", color: "danger" });
        } finally {
          setNeteaseLoading(false);
        }
        return;
      }

      if (tab === "qqmusic") {
        try {
          setQQMusicLoading(true);
          const res = await window.electron.searchQQMusicSongs({ keyword: query, limit: DEFAULT_LIMIT, page: 1 });

          setQQMusicSongs(res?.data?.song?.list ?? []);
        } catch {
          setQQMusicSongs([]);
          addToast({ title: "QQ 音乐搜索失败", color: "danger" });
        } finally {
          setQQMusicLoading(false);
        }
        return;
      }

      if (tab === "kugou") {
        try {
          setKugouLoading(true);
          const res = await window.electron.searchKugouSongs({ keyword: query, limit: DEFAULT_LIMIT, page: 1 });

          setKugouSongs(res?.data?.lists ?? []);
        } catch {
          setKugouSongs([]);
          addToast({ title: "酷狗搜索失败", color: "danger" });
        } finally {
          setKugouLoading(false);
        }
        return;
      }
    },
    [activeTab, resetSearchState],
  );

  useEffect(() => {
    if (isOpen) {
      void handleSubmit(activeTab);
    }
  }, [isOpen, activeTab, handleSubmit]);

  const handleAdoptLyrics = useCallback<AdoptLyricsHandler>(
    async (lyricsText, tLyricsText, edited) => {
      if (!parseLrcToLines(lyricsText).length) {
        addToast({ title: "没有可显示的带时间歌词，已保留原歌词", color: "warning" });
        return false;
      }

      const current = getPlayItem();
      const key = songLyricsCacheKey(current);

      if (!key) {
        addToast({ title: "当前播放信息缺失，无法保存歌词", color: "warning" });
        return false;
      }

      try {
        const saved = await saveSelectedLyrics(
          key,
          current?.source === "local" ? undefined : current?.bvid,
          lyricsText,
          tLyricsText,
          edited,
        );
        if (!saved) return false;
        manualLyricsChosen(key);
        if (songLyricsCacheKey(getPlayItem()) === key) onLyricsAdopted?.(lyricsText, tLyricsText);
        return true;
      } catch {
        addToast({ title: "歌词保存失败", color: "danger" });
        return false;
      }
    },
    [getPlayItem, onLyricsAdopted],
  );

  const handleImportFile = useCallback(
    async (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      // 清空选择，同一个文件改完后还能再次导入
      event.target.value = "";
      if (!file) return;

      if (file.size > MAX_LYRIC_FILE_BYTES) {
        addToast({ title: "文件过大，请选择 LRC 或 SRT 歌词文件", color: "warning" });
        return;
      }

      // 记下选文件时的歌曲，读文件期间切了歌就不导入，避免写到下一首的缓存里
      const targetId = getPlayItem()?.id;

      try {
        const lines = parseLyricFile(file.name, decodeLyricFile(await file.arrayBuffer()));
        if (!lines.length) {
          addToast({ title: "没有解析到带时间的歌词行", description: "支持 LRC、SRT、VTT 格式", color: "warning" });
          return;
        }

        if (getPlayItem()?.id !== targetId) {
          addToast({ title: "歌曲已切换，未导入歌词", color: "warning" });
          return;
        }

        const ok = await handleAdoptLyrics(serializeLrcToText(lines));
        if (ok) addToast({ title: `已导入 ${lines.length} 行歌词`, color: "success" });
      } catch {
        addToast({ title: "读取歌词文件失败", color: "danger" });
      }
    },
    [getPlayItem, handleAdoptLyrics],
  );

  const handleOpenChange = useCallback(
    (open: boolean) => {
      onOpenChange(open);
      if (!open) {
        resetState();
      }
    },
    [onOpenChange, resetState],
  );

  return (
    <Modal isOpen={isOpen} onOpenChange={handleOpenChange} scrollBehavior="inside" size="4xl" disableAnimation>
      <ModalContent>
        <ModalHeader className="flex flex-wrap items-center gap-3 pr-10">
          搜索歌词
          {isOpen && !videoOpened && <QuickVideoButton item={getPlayItem()} onStart={() => handleOpenChange(false)} />}
        </ModalHeader>
        <ModalBody className="pb-6">
          {activeTab !== "video" && activeTab !== "edit" && (
            <div className="flex justify-end gap-2">
              {/* 视频字幕按当前稿件自动列出，不需要关键词搜索 */}
              {activeTab !== "subtitle" && (
                <>
                  <Input
                    value={keyword}
                    onValueChange={setKeyword}
                    placeholder="请输入歌曲或歌手名称"
                    onKeyDown={e => {
                      if (e.key === "Enter") handleSubmit(activeTab);
                    }}
                  />
                  <Button color="primary" onPress={() => handleSubmit(activeTab)}>
                    搜索
                  </Button>
                </>
              )}
              <Button variant="flat" onPress={() => fileInputRef.current?.click()}>
                导入文件
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept={LYRIC_FILE_ACCEPT}
                className="hidden"
                onChange={handleImportFile}
              />
            </div>
          )}
          <Tabs
            selectedKey={activeTab}
            onSelectionChange={key => {
              const nextTab = key as LyricsSearchTab;
              if (nextTab === "video") setVideoOpened(true);
              setActiveTab(nextTab);
              resetSearchState();
            }}
            classNames={{
              panel: "py-0",
            }}
          >
            <Tab key="netease" title="网易云" />
            <Tab key="qqmusic" title="QQ 音乐" />
            <Tab key="kugou" title="酷狗" />
            <Tab key="subtitle" title="视频字幕" />
            {canExtract ? <Tab key="video" title="从视频提取歌词" /> : null}
            <Tab key="edit" title="修改歌词" />
          </Tabs>
          {activeTab === "netease" && (
            <NeteaseTab songs={neteaseSongs} loading={neteaseLoading} onAdoptLyrics={handleAdoptLyrics} />
          )}
          {activeTab === "qqmusic" && (
            <QQMusicTab songs={qqMusicSongs} loading={qqMusicLoading} onAdoptLyrics={handleAdoptLyrics} />
          )}
          {activeTab === "kugou" && (
            <KugouTab songs={kugouSongs} loading={kugouLoading} onAdoptLyrics={handleAdoptLyrics} />
          )}
          {activeTab === "subtitle" && <SubtitleTab onAdoptLyrics={handleAdoptLyrics} />}
          {activeTab === "edit" && <EditTab shown={shown} offset={offset} onSaved={onLyricsAdopted} />}
          {videoOpened && isOpen && canExtract && (
            <div hidden={activeTab !== "video"}>
              <Suspense fallback={<div className="text-default-500 py-6 text-center">加载视频工具…</div>}>
                <VideoLyricsTab
                  key={playId + "-" + mediaKey}
                  target={getPlayItem()}
                  onAutoStart={() => handleOpenChange(false)}
                  visible={activeTab === "video"}
                  mainPlaying={mainPlaying}
                  onPreparePreview={() => {
                    const player = usePlayList.getState();
                    if (player.getAudio().paused) return true;
                    if (isSyncplayActive()) {
                      addToast({ title: "一起听正在播放，暂停房间播放后才能试听视频", color: "warning" });
                      return false;
                    }
                    player.togglePlay();
                    return true;
                  }}
                  onAdoptLyrics={
                    mediaKey
                      ? async (text, translated, edited) => {
                          const current = usePlayList.getState().getPlayItem();
                          if (current?.id !== playId || songLyricsCacheKey(current) !== mediaKey) {
                            addToast({ title: "歌曲已切换，未替换歌词", color: "warning" });
                            return false;
                          }
                          return handleAdoptLyrics(text, translated, edited);
                        }
                      : undefined
                  }
                />
              </Suspense>
            </div>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
};

export default LyricsSearchModal;
