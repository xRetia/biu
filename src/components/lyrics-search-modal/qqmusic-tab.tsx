import { useCallback, useState } from "react";

import { Spinner, Table, TableBody, TableCell, TableColumn, TableHeader, TableRow, addToast } from "@heroui/react";

import { formatDuration } from "@/common/utils/time";
import { decodeLyricEntities } from "@/components/lyrics/get-lyrics";

import type { AdoptLyricsHandler } from "./netease-tab";

import LyricResultTitle from "./lyric-result-title";
import LyricsPreviewModal from "./lyrics-preview-modal";
import { useResultLyrics } from "./use-result-lyrics";

const getSongKey = (song: QQMusicSong) => song.mid;
const fetchLyrics = async (song: QQMusicSong) => {
  if (!song.mid) return null;
  const res = await window.electron.getQQMusicLyrics({ mid: song.mid });
  return {
    lyrics: decodeLyricEntities(res?.lyric?.trim() || ""),
    tLyrics: decodeLyricEntities(res?.trans?.trim() || ""),
  };
};

interface QQMusicTabProps {
  songs: QQMusicSong[];
  loading: boolean;
  onAdoptLyrics: AdoptLyricsHandler;
}

const QQMusicTab = ({ songs, loading, onAdoptLyrics }: QQMusicTabProps) => {
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [lyricsTitle, setLyricsTitle] = useState<string>("");
  const [lyrics, setLyrics] = useState<string>("");
  const [tlyrics, setTlyrics] = useState<string>("");
  const [previewLoading, setPreviewLoading] = useState(false);
  const { loadLyrics, wordTiming } = useResultLyrics(songs, getSongKey, fetchLyrics);

  const renderDuration = (interval?: number) => {
    if (!interval) return "--";
    return formatDuration(interval);
  };

  const renderArtists = (song: QQMusicSong) =>
    (song.singer ?? [])
      .map(singer => singer.name)
      .filter(Boolean)
      .join(" / ") || "--";

  const getTitle = (song: QQMusicSong) => song.title || song.name || "--";

  const handleSelect = useCallback(
    async (song: QQMusicSong) => {
      const mid = song.mid;
      if (!mid) {
        addToast({ title: "缺少歌曲 ID，无法预览", color: "warning" });
        return;
      }

      setLyrics("");
      setTlyrics("");
      setLyricsTitle("");
      setIsPreviewOpen(true);
      setPreviewLoading(true);

      try {
        const result = await loadLyrics(song);
        if (!result) {
          addToast({ title: "未找到歌词内容", color: "warning" });
          setIsPreviewOpen(false);
          return;
        }

        setLyricsTitle(`${song.title || song.name || "未知歌曲"}-${renderArtists(song)}`);
        setLyrics(result.lyrics);
        setTlyrics(result.tLyrics);
      } catch {
        addToast({ title: "获取歌词失败", color: "danger" });
        setIsPreviewOpen(false);
      } finally {
        setPreviewLoading(false);
      }
    },
    [loadLyrics],
  );

  const handleAdopt = useCallback(
    async (lyricsText: string, tLyricsText?: string) => {
      if (!lyricsText) return;
      const ok = await onAdoptLyrics(lyricsText, tLyricsText);
      if (ok) {
        setIsPreviewOpen(false);
      }
    },
    [onAdoptLyrics],
  );

  return (
    <div className="h-[340px] overflow-auto">
      {loading ? (
        <div className="flex h-full items-center justify-center">
          <Spinner color="primary" label="加载中" />
        </div>
      ) : (
        <Table removeWrapper selectionMode="single" aria-label="qqmusic songs">
          <TableHeader>
            <TableColumn width={200}>歌曲</TableColumn>
            <TableColumn>专辑</TableColumn>
            <TableColumn width={200}>歌手</TableColumn>
            <TableColumn width={90}>时长</TableColumn>
          </TableHeader>
          <TableBody emptyContent="暂无数据">
            {songs.map(song => (
              <TableRow key={song.mid ?? song.id} onClick={() => handleSelect(song)} className="cursor-pointer">
                <TableCell>
                  <LyricResultTitle
                    name={getTitle(song)}
                    wordTimed={song.mid ? wordTiming?.get(song.mid) : undefined}
                  />
                </TableCell>
                <TableCell>{song.album?.name || song.album?.title || "--"}</TableCell>
                <TableCell>{renderArtists(song)}</TableCell>
                <TableCell>{renderDuration(song.interval)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}

      <LyricsPreviewModal
        isOpen={isPreviewOpen}
        onOpenChange={setIsPreviewOpen}
        title={lyricsTitle}
        lyrics={lyrics}
        tlyrics={tlyrics}
        loading={previewLoading}
        onAdopt={handleAdopt}
      />
    </div>
  );
};

export default QQMusicTab;
