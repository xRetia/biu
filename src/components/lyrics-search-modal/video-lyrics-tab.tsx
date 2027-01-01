import { useEffect, useRef, useState } from "react";
import ReactCrop from "react-image-crop";
import "react-image-crop/dist/ReactCrop.css";

import { addToast, Button, Progress } from "@heroui/react";
import { RiFilmLine, RiFolderVideoLine } from "@remixicon/react";

import type { PlayData } from "@/store/play-list";

import { serializeLrcToText } from "@/components/lyrics/get-lyrics";
import { songLyricsCacheKey } from "@/components/lyrics/local-lyrics";
import { clockLabel, validVerses } from "@/components/lyrics/video/editor";
import {
  defaultRegion,
  extractVideoLyrics,
  fetchPicture,
  findVideoDownload,
  installModel,
  matchVideo,
  openVideo,
  previewRegion,
  releaseVideo,
  remoteNote,
  type Contrast,
  type SubtitleRegion,
  type VideoSource,
} from "@/components/lyrics/video/media";
import { dropHeld, targetFor, useVideoTask } from "@/components/lyrics/video/one-click";
import QuickVideoButton from "@/components/lyrics/video/quick-button";
import { cleanCaption, type VideoVerse } from "@/components/lyrics/video/segments";

import type { AdoptLyricsHandler } from "./netease-tab";

import VideoVerseEditor from "./video-verse-editor";

interface Props {
  target?: PlayData;
  onAutoStart?: () => void;
  onAdoptLyrics?: AdoptLyricsHandler;
  visible?: boolean;
  mainPlaying?: boolean;
  onPreparePreview?: () => boolean;
}

function message(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "视频识别失败，请重新选择文件";
}

export default function VideoLyricsTab({
  target,
  onAutoStart,
  onAdoptLyrics,
  visible = true,
  mainPlaying,
  onPreparePreview,
}: Props) {
  const [source, setSource] = useState<VideoSource>();
  const [download, setDownload] = useState<MediaDownloadTask>();
  const [duration, setDuration] = useState(0);
  const [position, setPosition] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [contrast, setContrast] = useState<Contrast>("light");
  const [enhanced, setEnhanced] = useState(false);
  const [simplify, setSimplify] = useState(false);
  const [vertical, setVertical] = useState(false);
  /** 已开启看图模型时，显示它的名称。 */
  const [viewer, setViewer] = useState("");
  const [pack, setPack] = useState<Awaited<ReturnType<VideoLyricAPI["model"]>>>();
  const [region, setRegion] = useState<SubtitleRegion>(defaultRegion);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [progress, setProgress] = useState<{ label: string; fraction: number; selecting?: boolean }>();
  const [verses, setVerses] = useState<VideoVerse[]>([]);
  const [reviewOriginal, setReviewOriginal] = useState(false);
  const [saving, setSaving] = useState(false);
  const video = useRef<HTMLVideoElement>(null);
  const job = useRef<AbortController | null>(null);
  /** 识别得到、用户还没有动过的结果。 */
  // 校对前的样子。corrected 表示里面已经有用户以前改过的字。
  const recognized = useRef<{ verses: VideoVerse[]; corrected?: boolean }>({ verses: [] });
  const title = target?.pageTitle || target?.title || source?.name.replace(/\.[^.]*$/, "") || "视频歌词";
  const reviewing = verses.length > 0;
  const automatic = useVideoTask(s => !!s.pending);
  const applied = useVideoTask(s => s.last);
  const targetKey = songLyricsCacheKey(target);
  const held = useVideoTask(s => s.held?.[targetKey]);
  // 没有把握而暂存的结果比上次采用的更新，优先校对。
  const last = held ?? applied;
  const canReview = !!last && last.key === targetKey;
  const busy = !!progress || automatic;
  const recognition = {
    enhanced,
    simplify: enhanced && simplify,
    vertical: enhanced && vertical,
    remote: enhanced,
  };
  const canAnalyze = !enhanced || !!pack?.installed;
  const getTime = () => Math.round((video.current?.currentTime ?? 0) * 1000);
  const seek = (ms: number) => {
    if (video.current && !previewFailed) video.current.currentTime = ms / 1000;
    setPosition(ms);
  };
  useEffect(() => {
    if (!visible || mainPlaying) video.current?.pause();
  }, [visible, mainPlaying]);

  useEffect(() => {
    let closed = false;
    const bridge = window.electron?.videoLyrics;
    if (bridge?.model)
      void bridge
        .model()
        .then(info => {
          if (!closed) {
            setPack(info);
            setEnhanced(info.installed);
          }
        })
        .catch(() => {
          /* 系统识别继续可用 */
        });
    void bridge
      ?.api?.()
      .then(({ enabled, provider, providers }) => {
        if (!closed && enabled) setViewer(providers.find(p => p.id === provider)?.name ?? "看图模型");
      })
      .catch(() => {
        /* 只影响说明文字 */
      });
    return () => {
      closed = true;
    };
  }, []);

  useEffect(() => {
    let closed = false;
    if (target?.bvid && target.cid && window.electron.getMediaDownloadTaskList) {
      void window.electron
        .getMediaDownloadTaskList()
        .then(tasks => {
          if (!closed) setDownload(findVideoDownload(tasks, target.bvid, target.cid));
        })
        .catch(() => {
          /* 仍可手动选择 */
        });
    }
    return () => {
      closed = true;
      job.current?.abort();
      job.current = null;
    };
  }, [target?.bvid, target?.cid]);

  useEffect(
    () => () => {
      if (source) releaseVideo(source);
    },
    [source],
  );

  function chooseVideo(task?: MediaDownloadTask) {
    video.current?.pause();
    void run(
      task ? "读取已下载视频" : "选择视频",
      async signal => {
        const next = await openVideo(signal, task);
        if (next && !signal.aborted) changeSource(next);
      },
      true,
    );
  }
  function reviewLast() {
    const ref = targetFor(target);
    if (!ref || !canReview || !last) return;
    void run("打开上次提取结果", async signal => {
      const local = await matchVideo(ref, signal);
      const next =
        local ??
        (ref.kind === "online"
          ? await fetchPicture(ref, signal, percent =>
              setProgress({ label: "读取原视频画面", fraction: percent / 100 }),
            )
          : undefined);
      if (!next) throw new Error("暂时无法重新打开原视频");
      if (signal.aborted) {
        await releaseVideo(next);
        return;
      }
      changeSource(next);
      setReviewOriginal(true);
      setVerses(last.verses);
      recognized.current = { verses: last.verses, corrected: last.edited };
      if (last.selectedRegion) {
        setRegion(last.selectedRegion.region);
        setContrast(last.selectedRegion.contrast);
        setVertical(!!last.selectedRegion.vertical);
      }
      setNotice("当前显示上次提取结果。校对后点「采用歌词」保存修改。");
    });
  }
  function changeSource(next: VideoSource) {
    setReviewOriginal(false);
    video.current?.pause();
    setPlaying(false);
    setPreviewFailed(false);
    setSource(next);
    setVerses([]);
    setRegion(defaultRegion);
    setVertical(false);
    setNotice("");
    setError("");
    setDuration(0);
    setPosition(0);
  }
  function stop() {
    job.current?.abort();
    job.current = null;
    setProgress(undefined);
  }
  async function run(label: string, work: (signal: AbortSignal) => Promise<void>, selecting = false) {
    if (job.current) return;
    const task = new AbortController();
    job.current = task;
    setProgress({ label, fraction: 0, selecting });
    setError("");
    if (!selecting) setNotice("");
    try {
      await work(task.signal);
    } catch (e) {
      if (!task.signal.aborted) {
        const detail = message(e);
        if (detail.includes("增强包不完整")) setPack(info => info && { ...info, installed: false });
        setError(detail);
      }
    } finally {
      if (job.current === task) stop();
    }
  }
  function install(offline: boolean) {
    if (!source) return;
    void run(
      offline ? "请选择离线模型目录" : "下载中文增强包",
      async signal => {
        const bridge = window.electron.videoLyrics;
        if (!bridge) return;
        const done = await installModel(source, offline, signal, percent => {
          setProgress({ label: "校验并安装中文增强包", fraction: percent / 100 });
        });
        if (!done || signal.aborted) return;
        const info = await bridge.model();
        if (signal.aborted) return;
        setPack(info);
        setNotice("中文增强包已就绪。" + (viewer ? "提取时会由" + viewer + "照图读取字幕。" : "视频识别在本机完成。"));
      },
      offline,
    );
  }
  function analyze(single: boolean) {
    if (!source || !video.current || !duration) return;
    const player = video.current;
    player.pause();
    void run(single ? "试读当前帧" : "准备视频", async signal => {
      if (single) {
        const lines = await previewRegion(
          source,
          region,
          contrast,
          signal,
          Math.min(getTime(), duration - 1),
          recognition,
        );
        if (!signal.aborted) setNotice(lines.join(" / ") || "当前帧未读到文字，试试调整字幕框或颜色");
        return;
      }
      const result = await extractVideoLyrics(
        source,
        region,
        contrast,
        signal,
        (label, fraction) => {
          if (!signal.aborted) setProgress({ label, fraction });
        },
        duration,
        recognition,
      );
      if (signal.aborted) return;
      setVerses(result.verses);
      recognized.current = { verses: result.verses };
      setNotice(
        result.remote?.error
          ? remoteNote(result.remote) + "。请逐句核对。"
          : result.verdict !== "reliable"
            ? "不少字没有把握，请对照画面逐句核对后再采用。"
            : result.hasVoice
              ? "已检测到声音，未匹配的行仍按画面时间，请复听标记行。"
              : "未检测到可靠人声，使用了字幕出现时间，请逐句核对。",
      );
      seek(result.verses[0].time);
    });
  }
  const valid = validVerses(verses, duration);
  async function save(exportFile: boolean) {
    if (!valid || saving) return;
    const unchanged =
      reviewOriginal &&
      canReview &&
      last &&
      verses.length === last.verses.length &&
      verses.every(
        (line, i) =>
          line.time === last.verses[i].time &&
          line.text === last.verses[i].text &&
          line.secondary === last.verses[i].secondary,
      );
    const text = unchanged
      ? last.text
      : serializeLrcToText(verses.map(line => ({ time: line.time, text: cleanCaption(line.text) })));
    setSaving(true);
    try {
      if (exportFile) {
        const filename = title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 110) + ".lrc";
        const path = await window.electron.saveTextFile?.(filename, text);
        if (path) addToast({ title: "LRC 已导出", color: "success" });
      } else if (onAdoptLyrics) {
        const translated = unchanged
          ? last.translated
          : serializeLrcToText(
              verses.flatMap(line =>
                line.secondary?.trim() ? [{ time: line.time, text: cleanCaption(line.secondary) }] : [],
              ),
            );
        const view = (rows: VideoVerse[]) => JSON.stringify(rows.map(row => [row.time, row.text, row.secondary]));
        const edited = !!recognized.current.corrected || view(verses) !== view(recognized.current.verses);
        const saved = await onAdoptLyrics(text, translated || undefined, edited);
        if (saved) {
          if (last && last === held) dropHeld(targetKey);
          addToast({ title: "已采用视频歌词", color: "success" });
        }
      }
    } catch {
      setError("保存失败，请检查目标文件和权限");
    } finally {
      setSaving(false);
    }
  }

  const choose = (
    <Button
      size="sm"
      color="primary"
      variant={source ? "flat" : "solid"}
      isDisabled={busy || saving}
      onPress={() => chooseVideo()}
      startContent={<RiFolderVideoLine size={16} />}
    >
      {source ? "更换视频" : "选择本地视频"}
    </Button>
  );
  const loaded = !!duration && !busy && !previewFailed;
  return (
    <div className="flex min-h-[310px] flex-col gap-3 pb-1">
      {!source ? (
        <div className="bg-default-50 flex min-h-[290px] flex-col items-center justify-center gap-3 rounded-2xl p-6 text-center">
          <div className="bg-primary/10 text-primary rounded-2xl p-3">
            <RiFilmLine size={28} />
          </div>
          <h3 className="text-base font-semibold">识别画面中的歌词</h3>
          <p className="text-default-500 text-sm">
            自动匹配当前分 P 的视频或字幕。没有本地视频时，会尝试读取 UP 主上传的字幕或原视频画面。
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            {!progress && <QuickVideoButton item={target} onStart={onAutoStart} />}
            {canReview && (
              <Button size="sm" variant="flat" isDisabled={busy} onPress={reviewLast}>
                {last === held ? "校对识别结果" : "校对上次提取"}
              </Button>
            )}
            {download && target?.bvid && target.cid && (
              <Button size="sm" isDisabled={busy} onPress={() => chooseVideo(download)}>
                使用已下载视频
              </Button>
            )}
            {choose}
          </div>
          <p className="text-default-400 text-xs">建议使用 H.264 / AAC 的 MP4 文件，最长 30 分钟</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[1fr_1.1fr]">
          <div className="flex min-w-0 flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-sm font-medium" title={source.name}>
                {source.name}
              </span>
              {choose}
            </div>
            <div className="flex justify-center overflow-hidden rounded-xl bg-black leading-none">
              <ReactCrop
                disabled={busy || reviewing}
                keepSelection
                crop={reviewing ? undefined : { ...region, unit: "%" }}
                minWidth={40}
                minHeight={12}
                onChange={(_, crop) => {
                  setRegion(crop);
                  setNotice("");
                }}
              >
                <video
                  key={source.url}
                  ref={video}
                  className="block max-h-[280px] max-w-full"
                  playsInline
                  preload="metadata"
                  crossOrigin="anonymous"
                  src={source.url}
                  onLoadedMetadata={e => {
                    const el = e.currentTarget;
                    if (!el.videoWidth || !(el.duration > 0) || !Number.isFinite(el.duration)) {
                      setError("无法读取视频画面，请换一个文件");
                      return;
                    }
                    setDuration(Math.round(el.duration * 1000));
                    seek(verses[0]?.time ?? Math.round(el.duration * 250));
                  }}
                  onTimeUpdate={() => setPosition(getTime())}
                  onPlay={() => setPlaying(true)}
                  onPause={() => setPlaying(false)}
                  onError={() => {
                    setPlaying(false);
                    setPreviewFailed(true);
                    setError(
                      reviewing
                        ? "预览已中断，仍可编辑和保存歌词。"
                        : "此视频无法播放，请检查文件或改用 H.264 编码的 MP4",
                    );
                  }}
                >
                  <track kind="captions" />
                </video>
              </ReactCrop>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="flat"
                isDisabled={!loaded}
                onPress={() => {
                  const el = video.current;
                  if (!el) return;
                  if (!el.paused) el.pause();
                  else if (!onPreparePreview || onPreparePreview())
                    void el.play().catch(() => setError("无法播放预览"));
                }}
              >
                {playing ? "暂停预览" : "播放预览"}
              </Button>
              <input
                className="accent-primary min-w-0 flex-1"
                aria-label="预览进度"
                type="range"
                min={0}
                max={duration}
                step={10}
                value={position}
                disabled={!loaded}
                onChange={e => seek(Number(e.target.value))}
              />
              <span className="text-default-500 font-mono text-xs">{clockLabel(position)}</span>
            </div>
            {duration > 0 && target?.duration && Math.abs(duration / 1000 - target.duration) > 3 ? (
              <p className="text-warning-600 text-xs">视频时长与当前歌曲不同，请确认版本和分 P。</p>
            ) : null}
            {notice && (
              <p role="status" className="text-default-600 bg-default-100 rounded-lg p-2 text-sm break-words">
                {notice}
              </p>
            )}
          </div>
          {reviewing ? (
            <VideoVerseEditor
              verses={verses}
              onChange={setVerses}
              duration={duration}
              playhead={position}
              onSeek={seek}
              getTime={getTime}
            />
          ) : (
            <div className="flex flex-col gap-4 p-2">
              <h3 className="font-semibold">框选字幕区域</h3>
              <p className="text-default-500 text-sm">
                拖动进度条找到有歌词的画面，调整选框，尽量避开水印和无关文字。双行滚动时请框住两行。
              </p>
              <div className="flex flex-wrap gap-1">
                {(
                  [
                    ["light", "浅色字"],
                    ["dark", "深色字"],
                    ["original", "原画面"],
                  ] as const
                ).map(([value, label]) => (
                  <Button
                    key={value}
                    size="sm"
                    isDisabled={busy}
                    aria-pressed={contrast === value}
                    variant="flat"
                    color={contrast === value ? "primary" : "default"}
                    onPress={() => {
                      setContrast(value);
                      setNotice("");
                    }}
                  >
                    {label}
                  </Button>
                ))}
                <Button
                  size="sm"
                  isDisabled={busy}
                  variant="light"
                  onPress={() => {
                    setRegion(defaultRegion);
                    setNotice("");
                  }}
                >
                  重置选框
                </Button>
              </div>
              {pack && (
                <div className="bg-default-100 flex flex-col gap-2 rounded-xl p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-default-600 mr-auto text-xs">识别方式</span>
                    <Button
                      size="sm"
                      isDisabled={busy}
                      aria-pressed={!enhanced}
                      color={!enhanced ? "primary" : "default"}
                      variant="flat"
                      onPress={() => {
                        setEnhanced(false);
                        setNotice("");
                        setError("");
                      }}
                    >
                      系统 OCR
                    </Button>
                    <Button
                      size="sm"
                      isDisabled={busy}
                      aria-pressed={enhanced}
                      color={enhanced ? "primary" : "default"}
                      variant="flat"
                      onPress={() => {
                        setEnhanced(true);
                        setNotice("");
                        setError("");
                      }}
                    >
                      中文增强
                    </Button>
                  </div>
                  {enhanced && !pack.installed ? (
                    <>
                      <p className="text-default-500 text-xs">
                        从 Hugging Face 下载 PaddlePaddle 的 PP-OCRv6 Small 和字表，约{" "}
                        {(pack.size / 1000000).toFixed(1)} MB。也可选择包含模型和字表的离线文件夹。
                      </p>
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="flat"
                          color="primary"
                          isDisabled={busy}
                          onPress={() => install(false)}
                        >
                          下载增强包
                        </Button>
                        <Button size="sm" variant="light" isDisabled={busy} onPress={() => install(true)}>
                          离线导入
                        </Button>
                      </div>
                    </>
                  ) : enhanced ? (
                    <>
                      <div className="text-default-600 flex flex-wrap gap-x-4 gap-y-1 text-xs">
                        {(
                          [
                            ["输出简体中文", simplify, setSimplify],
                            ["字幕是竖排", vertical, setVertical],
                          ] as const
                        ).map(([label, checked, change]) => (
                          <label key={label} className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={busy}
                              checked={checked}
                              onChange={e => {
                                change(e.target.checked);
                                setNotice("");
                              }}
                            />
                            {label}
                          </label>
                        ))}
                      </div>
                      {viewer && (
                        <p className="text-default-500 text-xs">
                          已开启看图模型。开始提取后，裁好的字幕小图会发给{viewer}，费用由服务商收取。试读只用本机识别。
                        </p>
                      )}
                    </>
                  ) : (
                    <p className="text-default-500 text-xs">
                      使用 Windows 自带识别{viewer && "，不会用到看图模型"}。遇到艺术字或错字较多时可试用中文增强。
                    </p>
                  )}
                </div>
              )}
              <p className="text-default-500 text-xs">建议先试读一帧。无可用音轨时按画面时间分行。</p>
              <div className="flex gap-2">
                <Button size="sm" variant="flat" isDisabled={!loaded || !canAnalyze} onPress={() => analyze(true)}>
                  试读当前帧
                </Button>
                <Button size="sm" color="primary" isDisabled={!loaded || !canAnalyze} onPress={() => analyze(false)}>
                  开始提取
                </Button>
              </div>
            </div>
          )}
        </div>
      )}
      {progress && !progress.selecting && (
        <div className="flex items-center gap-3">
          <Progress size="sm" showValueLabel label={progress.label} value={Math.round(progress.fraction * 100)} />
          <Button size="sm" variant="flat" onPress={stop}>
            取消
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-danger text-sm">
          {error}
        </p>
      )}
      {reviewing && (
        <p className="text-default-500 text-xs">
          导出文件不会替换原歌词。采用后沿用播放器的翻译设置，开启翻译时可能会向翻译服务发送歌词文本。
        </p>
      )}
      {reviewing && (
        <div className="border-default-200 flex flex-wrap items-center justify-end gap-2 border-t pt-3">
          <span className="text-default-500 mr-auto max-w-72 truncate text-xs">
            {valid ? (onAdoptLyrics ? "采用到「" + title + "」" : "仅导出 LRC，不修改播放器") : "请检查空行和时间顺序"}
          </span>
          <Button
            size="sm"
            variant="light"
            isDisabled={saving}
            onPress={() => {
              setReviewOriginal(false);
              setVerses([]);
              setNotice("");
              setError("");
            }}
          >
            重新框选
          </Button>
          <Button
            size="sm"
            variant="flat"
            isDisabled={!valid || saving || !window.electron.saveTextFile}
            onPress={() => void save(true)}
          >
            导出 LRC
          </Button>
          {onAdoptLyrics && (
            <Button size="sm" color="primary" isDisabled={!valid || saving} onPress={() => void save(false)}>
              采用歌词
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
