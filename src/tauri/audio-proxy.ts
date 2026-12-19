import { invoke, isTauri } from "@tauri-apps/api/core";

const blobCache = new Map<string, string>();
const streamCache = new Map<string, string>();
const pending = new Map<string, Promise<string>>();

const MAX_STREAM_CACHE = 64;

function mimeForSource(url: string): string {
  const clean = url.split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith(".flac")) return "audio/flac";
  if (clean.endsWith(".mp3")) return "audio/mpeg";
  if (clean.endsWith(".wav")) return "audio/wav";
  if (clean.endsWith(".ogg")) return "audio/ogg";
  return "audio/mp4";
}

/** 把旧前端里的 file:// URL（本地音乐）还原为系统路径。 */
function localPathFromUrl(url: string): string | undefined {
  if (/^file:\/\//i.test(url)) {
    let path = url.slice("file://".length);
    try {
      path = decodeURIComponent(path);
    } catch {
      // 保留原路径
    }
    if (/^\/[A-Za-z]:/.test(path)) path = path.slice(1);
    return path;
  }
  if (/^[A-Za-z]:[\\/]/.test(url) || url.startsWith("/")) return url;
  return undefined;
}

function isStreamableUrl(url: string): boolean {
  return /^https?:\/\//i.test(url) || localPathFromUrl(url) !== undefined;
}

async function loadBlobUrl(url: string): Promise<string> {
  const localPath = localPathFromUrl(url);
  const buffer = localPath
    ? await invoke<ArrayBuffer>("fetch_local_audio", { path: localPath })
    : await invoke<ArrayBuffer>("fetch_audio", { url });
  const blob = new Blob([buffer], { type: mimeForSource(localPath ?? url) });
  const blobUrl = URL.createObjectURL(blob);
  blobCache.set(url, blobUrl);
  if (blobCache.size > 6) {
    const oldest = blobCache.keys().next().value as string | undefined;
    if (oldest && oldest !== url) {
      const oldUrl = blobCache.get(oldest);
      blobCache.delete(oldest);
      if (oldUrl) URL.revokeObjectURL(oldUrl);
    }
  }
  return blobUrl;
}

/**
 * 默认交给 Rust 本地回环流式代理：由 <audio> 原生按 Range 请求边下边播，
 * 支持拖动进度且不把整首歌加载进内存。代理不可用时回退到旧的整首 Blob 方案。
 */
export async function resolvePlayableAudioUrl(url: string): Promise<string> {
  if (!isTauri()) return url;
  if (!isStreamableUrl(url)) return url;

  const cachedStream = streamCache.get(url);
  if (cachedStream) return cachedStream;
  const cachedBlob = blobCache.get(url);
  if (cachedBlob) return cachedBlob;

  const existing = pending.get(url);
  if (existing) return existing;

  const task = (async () => {
    try {
      try {
        const streamUrl = await invoke<string>("audio_stream_url", { url });
        if (streamCache.size >= MAX_STREAM_CACHE) streamCache.clear();
        streamCache.set(url, streamUrl);
        return streamUrl;
      } catch (streamError) {
        console.warn("[audio] 流式代理不可用，回退 Blob 播放", streamError);
        return await loadBlobUrl(url);
      }
    } finally {
      pending.delete(url);
    }
  })();

  pending.set(url, task);
  return task;
}
