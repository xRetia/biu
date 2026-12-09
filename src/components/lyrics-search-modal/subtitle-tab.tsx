import { useCallback, useEffect, useState } from "react";

import {
  Chip,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableColumn,
  TableHeader,
  TableRow,
  addToast,
} from "@heroui/react";

import { biliSubtitleBodyToLines, serializeLrcToText } from "@/components/lyrics/get-lyrics";
import {
  SUBTITLE_TRACK_KIND_LABEL,
  type SubtitleTrackKind,
  getSubtitleTrackKind,
  getSubtitleTrackUrl,
  sortSubtitleTracks,
} from "@/components/lyrics/subtitle-tracks";
import { getLyric } from "@/service/ai-lyrics";
import { type WebPlayerSubtitle, getWebPlayerInfo } from "@/service/web-player";
import { usePlayList } from "@/store/play-list";

import type { AdoptLyricsHandler } from "./netease-tab";

import LyricsPreviewModal from "./lyrics-preview-modal";

const KIND_COLOR: Record<SubtitleTrackKind, "success" | "warning" | "default"> = {
  manual: "success",
  ai: "warning",
  "ai-translated": "default",
};

interface SubtitleTabProps {
  onAdoptLyrics: AdoptLyricsHandler;
}

interface TrackRow {
  key: string;
  track: WebPlayerSubtitle;
  kind: SubtitleTrackKind;
}

/**
 * 「视频字幕」标签页：列出当前稿件的全部字幕轨（UP 主上传 / AI 识别 / AI 翻译），
 * 预览后可采用为当前歌曲的歌词
 */
const SubtitleTab = ({ onAdoptLyrics }: SubtitleTabProps) => {
  const playId = usePlayList(state => state.playId);
  const getPlayItem = usePlayList(state => state.getPlayItem);
  const [rows, setRows] = useState<TrackRow[]>([]);
  // 挂载后马上就会去拉字幕列表，初始即为加载态，避免空表格闪一下
  const [loading, setLoading] = useState(true);
  const [emptyText, setEmptyText] = useState("暂无字幕");
  const [isPreviewOpen, setIsPreviewOpen] = useState(false);
  const [previewTitle, setPreviewTitle] = useState("");
  const [previewLyrics, setPreviewLyrics] = useState("");
  const [previewLoading, setPreviewLoading] = useState(false);

  useEffect(() => {
    let canceled = false;
    const playItem = getPlayItem();
    const cid = Number(playItem?.cid);

    setRows([]);
    // 切歌后旧预览属于上一首，不能再被采用到新歌上
    setIsPreviewOpen(false);
    if (!playItem?.bvid || !playItem.cid || Number.isNaN(cid)) {
      // 上一次请求可能还在途中被取消，这里要自己结束加载态
      setLoading(false);
      setEmptyText("当前歌曲不是视频稿件，没有字幕");
      return;
    }

    const aid = playItem.aid ? Number(playItem.aid) : undefined;
    setLoading(true);
    getWebPlayerInfo({ bvid: playItem.bvid, cid, ...(aid && !Number.isNaN(aid) ? { aid } : {}) })
      .then(res => {
        if (canceled) return;
        const tracks = sortSubtitleTracks(res?.data?.subtitle?.subtitles);
        setRows(
          tracks.map((track, index) => ({
            key: track.id_str || String(track.id ?? index),
            track,
            kind: getSubtitleTrackKind(track),
          })),
        );
        setEmptyText("该视频没有字幕");
      })
      .catch(() => {
        if (canceled) return;
        setEmptyText("获取字幕列表失败");
      })
      .finally(() => {
        if (!canceled) setLoading(false);
      });

    return () => {
      canceled = true;
    };
  }, [playId, getPlayItem]);

  const handleSelect = useCallback(async (row: TrackRow) => {
    setPreviewLyrics("");
    setPreviewTitle(`${row.track.lan_doc || row.track.lan || "字幕"}（${SUBTITLE_TRACK_KIND_LABEL[row.kind]}）`);
    setIsPreviewOpen(true);
    setPreviewLoading(true);

    try {
      const res = await getLyric(getSubtitleTrackUrl(row.track));
      const text = serializeLrcToText(biliSubtitleBodyToLines(res?.body));
      if (!text) {
        addToast({ title: "该字幕没有可用的歌词行", color: "warning" });
        setIsPreviewOpen(false);
        return;
      }
      setPreviewLyrics(text);
    } catch {
      addToast({ title: "获取字幕失败", color: "danger" });
      setIsPreviewOpen(false);
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  const handleAdopt = useCallback(
    async (lyricsText: string) => {
      if (!lyricsText) return;
      const ok = await onAdoptLyrics(lyricsText);
      if (ok) setIsPreviewOpen(false);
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
        <Table removeWrapper selectionMode="single" aria-label="video subtitles">
          <TableHeader>
            <TableColumn>字幕语言</TableColumn>
            <TableColumn width={140}>来源</TableColumn>
          </TableHeader>
          <TableBody emptyContent={emptyText} items={rows}>
            {row => (
              <TableRow key={row.key} onClick={() => handleSelect(row)} className="cursor-pointer">
                <TableCell>{row.track.lan_doc || row.track.lan || "--"}</TableCell>
                <TableCell>
                  <Chip size="sm" variant="flat" color={KIND_COLOR[row.kind]}>
                    {SUBTITLE_TRACK_KIND_LABEL[row.kind]}
                  </Chip>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      )}

      <LyricsPreviewModal
        isOpen={isPreviewOpen}
        onOpenChange={setIsPreviewOpen}
        title={previewTitle}
        lyrics={previewLyrics}
        loading={previewLoading}
        onAdopt={handleAdopt}
      />
    </div>
  );
};

export default SubtitleTab;
