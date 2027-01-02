import { useEffect, useMemo, useSyncExternalStore } from "react";

import { runBounded } from "@/common/utils/async";
import { hasWordTiming, parseLrcToLines, type ResolvedLyricText } from "@/components/lyrics/get-lyrics";

type SongKey = number | string;
type ResultLyrics = ResolvedLyricText & { wordTimed: boolean };

export function useResultLyrics<Song>(
  songs: Song[],
  getKey: (song: Song) => SongKey | undefined,
  fetchLyrics: (song: Song) => Promise<ResolvedLyricText | null>,
) {
  const batch = useMemo(() => {
    const requests = new Map<SongKey, Promise<ResultLyrics | null>>();
    const listeners = new Set<() => void>();
    let wordTiming = new Map<SongKey, boolean>();

    return {
      songs,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getSnapshot: () => wordTiming,
      loadLyrics: (song: Song) => {
        const key = getKey(song);
        if (!key) return Promise.resolve(null);
        const existing = requests.get(key);
        if (existing) return existing;

        const request = Promise.resolve()
          .then(() => fetchLyrics(song))
          .then(result => {
            const lines = parseLrcToLines(result?.lyrics);
            if (!result || !lines.length) {
              requests.delete(key);
              return null;
            }
            const wordTimed = hasWordTiming(lines);
            wordTiming = new Map(wordTiming).set(key, wordTimed);
            listeners.forEach(listener => listener());
            return { ...result, wordTimed };
          })
          .catch(error => {
            requests.delete(key);
            throw error;
          });
        requests.set(key, request);
        return request;
      },
    };
  }, [songs, getKey, fetchLyrics]);

  useEffect(() => {
    let active = true;
    void runBounded(
      batch.songs.map(song => async () => {
        if (active) await batch.loadLyrics(song).catch(() => null);
      }),
      2,
    );
    return () => {
      active = false;
    };
  }, [batch]);

  const wordTiming = useSyncExternalStore(batch.subscribe, batch.getSnapshot);
  return { loadLyrics: batch.loadLyrics, wordTiming };
}
