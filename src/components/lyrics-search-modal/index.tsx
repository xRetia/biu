import type { ChangeEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Button, Input, Modal, ModalBody, ModalContent, ModalHeader, Tab, Tabs, addToast } from "@heroui/react";

import { serializeLrcToText } from "@/components/lyrics/get-lyrics";
import {
  LYRIC_FILE_ACCEPT,
  MAX_LYRIC_FILE_BYTES,
  decodeLyricFile,
  parseLyricFile,
} from "@/components/lyrics/lyric-file";
import { usePlayList } from "@/store/play-list";
import { StoreNameMap } from "@shared/store";

import type { AdoptLyricsHandler } from "./netease-tab";

import LrclibTab from "./lrclib-tab";
import NeteaseTab from "./netease-tab";
import SubtitleTab from "./subtitle-tab";

const NETEASE_TYPE_SONG = 1;
const DEFAULT_LIMIT = 20;

type LyricsSearchTab = "netease" | "lrclib" | "subtitle";

interface Props {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onLyricsAdopted?: (lyricsText?: string, tLyricsText?: string) => void;
}

const LyricsSearchModal = ({ isOpen, onOpenChange, onLyricsAdopted }: Props) => {
  const playId = usePlayList(state => state.playId);
  const getPlayItem = usePlayList(state => state.getPlayItem);
  const [keyword, setKeyword] = useState("");
  const [activeTab, setActiveTab] = useState<LyricsSearchTab>("netease");
  const [neteaseSongs, setNeteaseSongs] = useState<NeteaseSong[]>([]);
  const [lrclibSongs, setLrclibSongs] = useState<SearchSongByLrclibResponse[]>([]);
  const [neteaseLoading, setNeteaseLoading] = useState(false);
  const [lrclibLoading, setLrclibLoading] = useState(false);
  const keywordRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement>(null);

  const resetState = useCallback(() => {
    setKeyword("");
    setActiveTab("netease");
    setNeteaseSongs([]);
    setLrclibSongs([]);
    setNeteaseLoading(false);
    setLrclibLoading(false);
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const playItem = getPlayItem();
    if (playItem) {
      setKeyword(playItem.pageTitle || playItem.title);
      setNeteaseSongs([]);
      setLrclibSongs([]);
    }
  }, [playId, isOpen, getPlayItem]);

  useEffect(() => {
    keywordRef.current = keyword;
  }, [keyword]);

  const handleSubmit = useCallback(
    async (tab: LyricsSearchTab = activeTab) => {
      // 视频字幕标签页按当前稿件自动加载，不走关键词搜索
      if (tab === "subtitle") return;

      const query = keywordRef.current.trim();
      if (query === "") return;

      if (tab === "netease") {
        setLrclibLoading(false);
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
      } else {
        setNeteaseLoading(false);
        try {
          setLrclibLoading(true);
          const res = await window.electron.searchLrclibLyrics({ q: query });
          setLrclibSongs(res ?? []);
        } catch {
          setLrclibSongs([]);
          addToast({ title: "LrcLib 搜索失败", color: "danger" });
        } finally {
          setLrclibLoading(false);
        }
      }
    },
    [activeTab],
  );

  useEffect(() => {
    if (isOpen) {
      void handleSubmit(activeTab);
    }
  }, [isOpen, activeTab, handleSubmit]);

  const handleAdoptLyrics = useCallback<AdoptLyricsHandler>(
    async (lyricsText, tLyricsText) => {
      if (!lyricsText && !tLyricsText) return false;

      const current = getPlayItem();
      const cid = current?.cid ? Number(current.cid) : undefined;

      if (!current?.bvid || cid === undefined || Number.isNaN(cid)) {
        addToast({ title: "当前播放信息缺失，无法保存歌词", color: "warning" });
        return false;
      }

      const nextLyrics: MusicLyrics = {
        lyrics: lyricsText,
        tLyrics: tLyricsText,
      };

      try {
        const store = await window.electron.getStore(StoreNameMap.LyricsCache);
        const key = `${current.bvid}-${current.cid}`;
        const prev = store?.[key] || {};
        const nextStore = { ...(store ?? {}), [key]: { ...prev, ...nextLyrics } };
        await window.electron.setStore(StoreNameMap.LyricsCache, nextStore);
        onLyricsAdopted?.(lyricsText, tLyricsText);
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
        <ModalHeader className="flex flex-col gap-1">搜索歌词</ModalHeader>
        <ModalBody className="pb-6">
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
          <Tabs
            selectedKey={activeTab}
            onSelectionChange={key => {
              const nextTab = key as LyricsSearchTab;
              setActiveTab(nextTab);
              setNeteaseLoading(false);
              setLrclibLoading(false);
              setNeteaseSongs([]);
              setLrclibSongs([]);
            }}
            classNames={{
              panel: "py-0",
            }}
          >
            <Tab key="netease" title="网易云" />
            <Tab key="lrclib" title="LrcLib" />
            <Tab key="subtitle" title="视频字幕" />
          </Tabs>
          {activeTab === "netease" && (
            <NeteaseTab songs={neteaseSongs} loading={neteaseLoading} onAdoptLyrics={handleAdoptLyrics} />
          )}
          {activeTab === "lrclib" && (
            <LrclibTab songs={lrclibSongs} loading={lrclibLoading} onAdoptLyrics={handleAdoptLyrics} />
          )}
          {activeTab === "subtitle" && <SubtitleTab onAdoptLyrics={handleAdoptLyrics} />}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
};

export default LyricsSearchModal;
