import { useCallback, useState } from "react";

import { Spinner, Table, TableBody, TableCell, TableColumn, TableHeader, TableRow, addToast } from "@heroui/react";

import { formatDuration } from "@/common/utils/time";
import { resolveNeteaseLyricsResponse } from "@/components/lyrics/get-lyrics";

import LyricResultTitle from "./lyric-result-title";
import LyricsPreviewModal from "./lyrics-preview-modal";
import { useResultLyrics } from "./use-result-lyrics";

const getSongKey = (song: NeteaseSong) => song.id;
const fetchLyrics = async (song: NeteaseSong) =>
  song.id ? resolveNeteaseLyricsResponse(await window.electron.getNeteaseLyrics({ id: song.id })) : null;

/** edited 表示用户采用前改过字，以后提取时不能直接替换。 */
export type AdoptLyricsHandler = (lyricsText: string, tLyricsText?: string, edited?: boolean) => Promise<boolean>;

interface NeteaseTabProps {
  songs: NeteaseSong[];
  loading: boolean;
  onAdoptLyrics: AdoptLyricsHandler;
}

const NeteaseTab = ({ songs, loading, onAdoptLyrics }: NeteaseTabProps) => {
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [lyricsTitle, setLyricsTitle] = useState<string>("");
  const [lyrics, setLyrics] = useState<string>("");
  const [tlyrics, setTlyrics] = useState<string>("");
  const [wordTimed, setWordTimed] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const { loadLyrics, wordTiming } = useResultLyrics(songs, getSongKey, fetchLyrics);

  const renderDuration = (value?: number) => {
    const seconds = value ? Math.round(value / 1000) : undefined;
    if (!seconds) return "--";
    return formatDuration(seconds);
  };

  const renderArtists = (artists?: NeteaseArtist[]) => {
    if (!artists?.length) return "--";
    return artists
      .map(a => a.name)
      .filter(Boolean)
      .join(" / ");
  };

  const handleSelect = useCallback(
    async (song: NeteaseSong) => {
      const id = song.id;
      if (!id) {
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

        setLyricsTitle(`${song.name || "未知歌曲"}-${renderArtists(song.artists)}`);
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
        <Table removeWrapper selectionMode="single" aria-label="netease songs">
          <TableHeader>
            <TableColumn width={200}>歌曲</TableColumn>
            <TableColumn>专辑</TableColumn>
            <TableColumn width={200}>歌手</TableColumn>
            <TableColumn width={90}>时长</TableColumn>
          </TableHeader>
          <TableBody emptyContent="暂无数据">
            {songs.map(song => (
              <TableRow key={song.id} onClick={() => handleSelect(song)} className="cursor-pointer">
                <TableCell>
                  <LyricResultTitle
                    name={song.name || "--"}
                    wordTimed={song.id ? wordTiming?.get(song.id) : undefined}
                  />
                </TableCell>
                <TableCell>{song.album?.name || "--"}</TableCell>
                <TableCell>{renderArtists(song.artists)}</TableCell>
                <TableCell>{renderDuration(song.duration)}</TableCell>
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

export default NeteaseTab;
