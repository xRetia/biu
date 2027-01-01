import { useEffect, useMemo, useRef, useState } from "react";

import { Button, addToast } from "@heroui/react";
import clsx from "classnames";

import { readLyricsCacheByKey, saveEditedLyrics } from "@/common/utils/lyrics-cache";
import { applyEdits, editableRows, moveEdits, type EditableRow } from "@/components/lyrics/edit-lyrics";
import { songLyricsCacheKey } from "@/components/lyrics/local-lyrics";
import { clockLabel } from "@/components/lyrics/video/editor";
import { manualLyricsChosen, useVideoTask } from "@/components/lyrics/video/one-click";
import { usePlayList, type PlayData } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

/** 播放页正在显示的歌词。B 站字幕不写入缓存，只能从这里取得。 */
export interface ShownLyrics {
  key?: string;
  lyrics: string;
  tLyrics?: string;
}

interface Props {
  /** 播放页换了歌词后会变成新的函数，据此重新读取。 */
  shown?: () => ShownLyrics;
  /** 播放页此刻的歌词偏移。 */
  offset?: number;
  onSaved?: (lyrics: string, tLyrics?: string) => void;
}

interface Draft {
  key: string;
  song: PlayData;
  cached: MusicLyrics;
  rows: EditableRow[];
}

// 误点窗口外面会关掉弹窗，没保存的修改先留着，下次打开接着改。
let unsaved: Draft | undefined;

function keepUnsaved(next?: Draft) {
  unsaved = next;
  // 提取和撤销据此避开正在修改的歌词。
  if (useVideoTask.getState().editing !== next?.key) useVideoTask.setState({ editing: next?.key });
}

async function loadCurrent(shown?: () => ShownLyrics): Promise<Draft | undefined> {
  const song = usePlayList.getState().getPlayItem();
  const key = songLyricsCacheKey(song);
  let cached = await readLyricsCacheByKey(key).catch(() => undefined);
  if (key && !editableRows(cached).length) {
    const now = shown?.();
    if (now?.key === key) cached = { ...cached, lyrics: now.lyrics, tLyrics: now.tLyrics };
  }
  const rows = editableRows(cached);
  return song && cached && rows.length ? { key, song, cached, rows } : undefined;
}

export default function EditTab({ shown, offset: shownOffset, onSaved }: Props) {
  const playing = usePlayList(s => songLyricsCacheKey(s.getPlayItem()));
  const [draft, setDraft] = useState<Draft | undefined>(unsaved);
  const [loading, setLoading] = useState(!unsaved);
  const [saving, setSaving] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const extracting = useVideoTask(s => !!s.pending && s.pending.key === draft?.key);
  const replaced = useVideoTask(s => s.change);
  const cachedNow = draft?.cached;
  const original = useMemo(() => editableRows(cachedNow), [cachedNow]);
  const changed = (row: EditableRow, i: number) =>
    row.text !== original[i].text || row.secondary !== original[i].secondary;
  const count = draft?.rows.filter(changed).length ?? 0;
  const dirty = count > 0;
  const current = !!draft && draft.key === playing;
  const offset = shownOffset ?? draft?.cached.offset ?? 0;
  const active = usePlayProgress(s =>
    current ? (draft?.rows.findLastIndex(row => row.time <= s.currentTime * 1000 + offset) ?? -1) : -1,
  );

  // 有没保存的修改时，切歌后仍然留在原来那一首。
  useEffect(() => {
    let closed = false;
    void loadCurrent(shown).then(next => {
      if (closed) return;
      if (!unsaved) {
        setDraft(next);
        setLoading(false);
        return;
      }
      // 正在改的这首只是时间变了，把修改挪过去；换成了另一份歌词时保持原样，保存时会提示。
      const { key, cached, rows } = unsaved;
      if (next?.key !== key || next.cached.lyrics === cached.lyrics) return;
      const moved = moveEdits(cached, rows, next.cached);
      if (!moved) return;
      unsaved = { ...next, rows: moved };
      setDraft(unsaved);
    });
    return () => {
      closed = true;
    };
  }, [playing, replaced, dirty, shown]);

  useEffect(() => {
    const container = list.current;
    if (!container || active < 0 || container.contains(document.activeElement)) return;
    const row = container.children.item(active);
    if (!row) return;
    const rect = row.getBoundingClientRect();
    const bounds = container.getBoundingClientRect();
    if (rect.top < bounds.top || rect.bottom > bounds.bottom)
      container.scrollTop += rect.top - bounds.top - (bounds.height - rect.height) / 2;
  }, [active]);

  if (loading) return <p className="text-default-500 py-10 text-center text-sm">读取歌词…</p>;
  if (!draft)
    return <p className="text-default-500 py-10 text-center text-sm">这首歌还没有歌词，先搜索或提取一份再来修改。</p>;

  const update = (rows: EditableRow[]) => {
    const next = { ...draft, rows };
    keepUnsaved(rows.some(changed) ? next : undefined);
    setDraft(next);
  };

  async function save() {
    if (!draft || saving) return;
    const { key, song, cached } = draft;
    if (!applyEdits(cached, draft.rows)) {
      addToast({ title: "至少要留一句歌词", color: "warning" });
      return;
    }
    setSaving(true);
    try {
      const bvid = song.source === "local" ? undefined : song.bvid;
      const saved = await saveEditedLyrics(key, bvid, latest => applyEdits(cached, draft.rows, latest));
      if (!saved) {
        addToast({
          title: "歌词已经换成另一份，没有保存",
          description: "你改的句子在新歌词里找不到。点「放弃修改」后会读出新的歌词",
          color: "warning",
        });
        return;
      }
      keepUnsaved();
      manualLyricsChosen(key, true);
      addToast({ title: "已保存，改了 " + count + " 句", color: "success" });
      if (songLyricsCacheKey(usePlayList.getState().getPlayItem()) === key)
        onSaved?.(saved.lyrics ?? "", saved.tLyrics);
      setDraft(await loadCurrent(shown));
    } catch {
      addToast({ title: "歌词保存失败", color: "danger" });
    } finally {
      setSaving(false);
    }
  }

  async function discard() {
    setSaving(true);
    keepUnsaved();
    setDraft(await loadCurrent(shown));
    setSaving(false);
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-default-500 text-xs">
        直接改错字，时间不变。点左边的时间可以跳到那一句听。清空一句，保存后就会删掉它。
      </p>
      {!current && (
        <p role="status" className="text-warning-600 text-xs">
          已经切歌，正在改的仍是「{draft.song.pageTitle || draft.song.title}」。
        </p>
      )}
      <div ref={list} className="border-default-200 max-h-[45vh] overflow-y-auto rounded-xl border p-1">
        {draft.rows.map((row, i) => (
          <div
            key={i}
            className={clsx(
              "flex items-center gap-2 rounded-lg px-1 py-0.5",
              i === active ? "bg-primary/10" : "hover:bg-default-100",
            )}
          >
            <button
              type="button"
              aria-label={"播放第 " + (i + 1) + " 句"}
              disabled={!current}
              className={clsx(
                "px-1 font-mono text-xs tabular-nums",
                i === active ? "text-primary font-bold" : "text-default-500",
              )}
              onClick={() => usePlayList.getState().seek(Math.max(0, row.time - offset) / 1000)}
            >
              {clockLabel(row.time).slice(0, -4)}
            </button>
            <div className="flex min-w-0 grow flex-col">
              <input
                aria-label={"第 " + (i + 1) + " 句歌词"}
                value={row.text}
                readOnly={saving}
                maxLength={300}
                className="focus:ring-primary min-w-0 rounded-md bg-transparent px-1 py-1 text-sm outline-none focus:ring-1"
                onChange={e => update(draft.rows.with(i, { ...row, text: e.target.value }))}
              />
              {row.secondary !== undefined && (
                <input
                  aria-label={"第 " + (i + 1) + " 句译文"}
                  value={row.secondary}
                  readOnly={saving}
                  maxLength={300}
                  className="text-default-500 focus:ring-primary min-w-0 rounded-md bg-transparent px-1 py-0.5 text-xs outline-none focus:ring-1"
                  onChange={e => update(draft.rows.with(i, { ...row, secondary: e.target.value }))}
                />
              )}
            </div>
            {changed(row, i) && <span className="text-primary mr-1 shrink-0 text-xs">已改</span>}
          </div>
        ))}
      </div>
      <div className="flex items-center justify-end gap-2">
        <span className="text-default-500 mr-auto text-xs">
          {extracting ? "正在提取这首歌的歌词，完成后再保存" : count ? count + " 句还没保存" : ""}
        </span>
        <Button size="sm" variant="light" isDisabled={!count || saving} onPress={() => void discard()}>
          放弃修改
        </Button>
        <Button size="sm" color="primary" isDisabled={!count || saving || extracting} onPress={() => void save()}>
          保存
        </Button>
      </div>
    </div>
  );
}
