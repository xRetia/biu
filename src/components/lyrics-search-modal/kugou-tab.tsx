import { useCallback, useState } from "react";

import { Spinner, Table, TableBody, TableCell, TableColumn, TableHeader, TableRow, addToast } from "@heroui/react";

import { formatDuration } from "@/common/utils/time";
import { resolveKugouLyricsResponse } from "@/components/lyrics/get-lyrics";
import { useSettings } from "@/store/settings";

import type { AdoptLyricsHandler } from "./netease-tab";

import LyricResultTitle from "./lyric-result-title";
import LyricsPreviewModal from "./lyrics-preview-modal";
import { useResultLyrics } from "./use-result-lyrics";

const getSongKey = (song: KugouSong) => song.FileHash;

interface KugouTabProps {
  songs: KugouSong[];
  loading: boolean;
  onAdoptLyrics: AdoptLyricsHandler;
}

const KugouTab = ({ songs, loading, onAdoptLyrics }: KugouTabProps) => {
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [lyricsTitle, setLyricsTitle] = useState<string>("");
  const [lyrics, setLyrics] = useState<string>("");
  const [tlyrics, setTlyrics] = useState<string>("");
  const [wordTimed, setWordTimed] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const allowKrc = useSettings(s => s.kugouKrcLyrics);
  const fetchLyrics = useCallback(
    async (song: KugouSong) => {
      if (!song.FileHash) return null;
      return resolveKugouLyricsResponse(
        await window.electron.getKugouLyrics({
          duration: song.Duration,
          hash: song.FileHash,
          keyword: song.SongName?.trim() || song.FileName?.trim() || "",
          ...(allowKrc ? { allowKrc: true } : {}),
        }),
      );
    },
    [allowKrc],
  );
  const { loadLyrics, wordTiming } = useResultLyrics(songs, getSongKey, fetchLyrics);

  const renderDuration = (duration?: number) => {
    if (!duration) return "--";
    return formatDuration(duration);
  };

  const getSongName = (song: KugouSong) => song.SongName?.trim() || song.FileName?.trim() || "--";

  const handleSelect = useCallback(
    async (song: KugouSong) => {
      if (!song.FileHash) {
        addToast({ title: "缺少歌曲 ID，无法预览", color: "warning" });
        return;
      }

      setLyrics("");
      setTlyrics("");
      setWordTimed(false);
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

        setLyricsTitle(`${getSongName(song)}-${song.SingerName || "未知歌手"}`);
        setLyrics(result.lyrics);
        setTlyrics(result.tLyrics);
        setWordTimed(result.wordTimed);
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
    async (lyricsText: string) => {
      if (!lyricsText) return;
      const ok = await onAdoptLyrics(lyricsText);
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
        <Table removeWrapper selectionMode="single" aria-label="kugou songs">
          <TableHeader>
            <TableColumn width={200}>歌曲</TableColumn>
            <TableColumn>专辑</TableColumn>
            <TableColumn width={200}>歌手</TableColumn>
            <TableColumn width={90}>时长</TableColumn>
          </TableHeader>
          <TableBody emptyContent="暂无数据">
            {songs.map(song => (
              <TableRow
                key={song.FileHash ?? song.FileName}
                onClick={() => handleSelect(song)}
                className="cursor-pointer"
              >
                <TableCell>
                  <LyricResultTitle
                    name={getSongName(song)}
                    wordTimed={song.FileHash ? wordTiming?.get(song.FileHash) : undefined}
                  />
                </TableCell>
                <TableCell>{song.AlbumName || "--"}</TableCell>
                <TableCell>{song.SingerName || "--"}</TableCell>
                <TableCell>{renderDuration(song.Duration)}</TableCell>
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
        wordTimed={wordTimed}
        loading={previewLoading}
        onAdopt={handleAdopt}
      />
    </div>
  );
};

export default KugouTab;
