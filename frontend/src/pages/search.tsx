import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { RiArrowLeftSLine, RiArrowRightSLine, RiSearchLine } from "@remixicon/react";

import type { SearchVideoItem } from "@app/api/types";

import { searchVideos } from "@app/api/bilibili";
import { TrackRow } from "@app/components/track-row";
import { Button } from "@app/components/ui/button";
import { EmptyState, Skeleton, Spinner } from "@app/components/ui/feedback";
import { normalizeImageUrl, parseDuration, stripHtml } from "@app/lib/utils";
import { usePlayer } from "@app/store/player";

const HISTORY_KEY = "biu:frontend:search-history";
const PAGE_SIZE = 20;

function readHistory(): string[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string").slice(0, 10) : [];
  } catch {
    return [];
  }
}

function RowSkeleton() {
  return (
    <div className="flex items-center gap-3 px-3 py-2">
      <Skeleton className="h-4 w-4" />
      <Skeleton className="h-10 w-16" />
      <div className="flex-1">
        <Skeleton className="h-4 w-2/3" />
        <Skeleton className="mt-2 h-3 w-1/3" />
      </div>
      <Skeleton className="h-3 w-10" />
    </div>
  );
}

export function SearchPage() {
  const [input, setInput] = useState("");
  const [keyword, setKeyword] = useState("");
  const [results, setResults] = useState<SearchVideoItem[]>([]);
  const [page, setPage] = useState(1);
  const [numPages, setNumPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [history, setHistory] = useState<string[]>(() => readHistory());
  const requestRef = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const currentBvid = usePlayer(state => state.queue.find(track => track.id === state.currentId)?.bvid);
  const isPlaying = usePlayer(state => state.isPlaying);
  const playVideo = usePlayer(state => state.playVideo);
  const toggle = usePlayer(state => state.toggle);

  const persistHistory = (next: string[]) => {
    setHistory(next);
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
    } catch {
      // 忽略存储失败
    }
  };

  const remember = (value: string) => {
    persistHistory([value, ...history.filter(item => item !== value)].slice(0, 10));
  };

  const runSearch = useCallback(async (targetKeyword: string, targetPage: number) => {
    const token = ++requestRef.current;
    setLoading(true);
    setError(undefined);

    try {
      const response = await searchVideos(targetKeyword, targetPage, PAGE_SIZE);
      if (token !== requestRef.current) return;

      if (response.code !== 0) {
        throw new Error(response.message || "搜索失败");
      }

      setKeyword(targetKeyword);
      setResults(response.data?.result ?? []);
      setPage(response.data?.page ?? targetPage);
      setNumPages(Math.max(1, response.data?.numPages ?? 1));
      setTotal(response.data?.numResults ?? 0);
    } catch (cause) {
      if (token !== requestRef.current) return;

      setResults([]);
      setError(cause instanceof Error ? cause.message : "搜索失败");
    } finally {
      if (token === requestRef.current) {
        setLoading(false);
      }
    }
  }, []);

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const value = input.trim();
    if (!value) return;

    remember(value);
    void runSearch(value, 1);
  };

  const handleHistory = (value: string) => {
    setInput(value);
    remember(value);
    void runSearch(value, 1);
  };

  const handlePlay = (item: SearchVideoItem) => {
    const title = stripHtml(item.title);

    if (currentBvid === item.bvid) {
      void toggle();
      return;
    }

    void playVideo({
      bvid: item.bvid,
      title,
      cover: normalizeImageUrl(item.pic),
      owner: item.author,
      ownerMid: item.mid,
      duration: parseDuration(item.duration),
    });
  };

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    document.title = keyword ? `${keyword} - 搜索 - Biu` : "Biu";
    return () => {
      document.title = "Biu";
    };
  }, [keyword]);

  return (
    <div className="mx-auto max-w-5xl px-7 pt-6 pb-10">
      <h1 className="text-ink text-2xl font-semibold tracking-tight">搜索</h1>
      <p className="text-ink-soft mt-1.5 text-sm">搜索 B 站视频并直接播放其中的音乐</p>

      <form onSubmit={handleSubmit} className="mt-5 flex gap-2">
        <div className="relative flex-1">
          <RiSearchLine
            size={18}
            className="text-ink-soft pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2"
          />
          <input
            ref={inputRef}
            value={input}
            onChange={event => setInput(event.target.value)}
            placeholder="搜索歌曲、UP 主或视频标题"
            className="border-line bg-surface text-ink placeholder:text-ink-soft/70 focus:border-brand/60 h-11 w-full rounded-[var(--radius)] border pr-4 pl-10 text-sm transition outline-none"
          />
        </div>
        <Button type="submit" size="lg" disabled={loading || !input.trim()}>
          {loading ? <Spinner className="h-4 w-4" /> : "搜索"}
        </Button>
      </form>

      {history.length > 0 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-ink-soft text-xs">最近搜索</span>
          {history.map(item => (
            <button
              key={item}
              type="button"
              onClick={() => handleHistory(item)}
              className="border-line text-ink-soft hover:bg-surface-hover hover:text-ink rounded-full border px-3 py-1 text-xs transition"
            >
              {item}
            </button>
          ))}
        </div>
      )}

      <div className="mt-7">
        {loading && results.length === 0 && (
          <div className="border-line bg-surface rounded-xl border p-2">
            {Array.from({ length: 8 }).map((_, index) => (
              <RowSkeleton key={index} />
            ))}
          </div>
        )}

        {error && (
          <EmptyState
            title="搜索失败"
            description={error}
            action={
              keyword ? (
                <Button variant="outline" onClick={() => void runSearch(keyword, page)}>
                  重试
                </Button>
              ) : undefined
            }
          />
        )}

        {!loading && !error && keyword && results.length === 0 && (
          <EmptyState
            icon={<RiSearchLine size={24} />}
            title="没有找到相关视频"
            description={`没有与“${keyword}”匹配的结果，换个关键词试试`}
          />
        )}

        {!keyword && !loading && !error && (
          <EmptyState
            icon={<RiSearchLine size={24} />}
            title="输入关键词开始搜索"
            description="搜索到的视频会以列表形式展示，点击即可播放"
          />
        )}

        {results.length > 0 && (
          <>
            <div className="text-ink-soft mb-3 flex items-center justify-between text-xs">
              <span>
                “{keyword}” 共约 {total} 个结果
              </span>
              <span>
                第 {page} / {numPages} 页
              </span>
            </div>

            <div className="border-line bg-surface rounded-xl border p-2">
              {results.map((item, index) => (
                <TrackRow
                  key={`${item.bvid}-${index}`}
                  index={(page - 1) * PAGE_SIZE + index}
                  item={{
                    bvid: item.bvid,
                    title: stripHtml(item.title),
                    cover: normalizeImageUrl(item.pic),
                    owner: item.author,
                    playCount: item.play,
                    duration: parseDuration(item.duration),
                  }}
                  active={currentBvid === item.bvid}
                  playing={isPlaying}
                  onPlay={() => handlePlay(item)}
                />
              ))}
              {loading && (
                <div className="text-ink-soft flex items-center justify-center gap-2 py-4 text-xs">
                  <Spinner className="h-4 w-4" />
                  加载中
                </div>
              )}
            </div>

            <div className="mt-5 flex items-center justify-center gap-3">
              <Button
                variant="outline"
                size="sm"
                disabled={loading || page <= 1}
                onClick={() => void runSearch(keyword, page - 1)}
              >
                <RiArrowLeftSLine size={16} />
                上一页
              </Button>
              <span className="text-ink-soft text-xs tabular-nums">
                {page} / {numPages}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={loading || page >= numPages}
                onClick={() => void runSearch(keyword, page + 1)}
              >
                下一页
                <RiArrowRightSLine size={16} />
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
