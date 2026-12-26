import { app, ipcMain } from "electron";
import log from "electron-log";
import { parseFile } from "music-metadata";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { channel } from "./channel";
import { coverCandidatesFor, lrcCandidatesFor } from "./local-music-paths";

const exts = new Set([".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg", ".wma", ".aiff"]);
const COVER_CACHE_EXTS = [".jpg", ".jpeg", ".png", ".webp"];
const MAX_LYRIC_BYTES = 2 * 1024 * 1024;

async function walk(dir: string, list: string[]) {
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      const ext = path.extname(entry.name).toLowerCase();
      if (exts.has(ext)) {
        list.push(full);
      }
    }
  } catch (err) {
    log.error("[local-music] walk error:", err);
  }
}

function toSafeTitle(filePath: string, metaTitle?: string) {
  if (metaTitle && metaTitle.trim()) return metaTitle.trim();
  return path.parse(filePath).name;
}

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  return typeof value === "object" && value !== null && "code" in value;
}

function localMusicId(canonicalPath: string) {
  return crypto.createHash("md5").update(canonicalPath.toLowerCase(), "utf8").digest("hex");
}

function coverCacheDir() {
  return path.join(app.getPath("userData"), "cover-cache");
}

/** 内嵌封面落盘到 userData/cover-cache/<id>.<ext>，返回文件路径；没有内嵌封面返回 undefined */
async function saveEmbeddedCover(id: string, meta: Awaited<ReturnType<typeof parseFile>> | null) {
  const picture = meta?.common?.picture?.find(item => item.data?.length);
  if (!picture) return undefined;

  const format = (picture.format || "").toLowerCase();
  const ext = format.includes("png") ? ".png" : format.includes("webp") ? ".webp" : ".jpg";
  const coverPath = path.join(coverCacheDir(), `${id}${ext}`);
  try {
    await fsp.mkdir(coverCacheDir(), { recursive: true });
    await fsp.writeFile(coverPath, picture.data);
    return coverPath;
  } catch (err) {
    log.error("[local-music] save embedded cover error:", coverPath, err);
    return undefined;
  }
}

/** 同目录封面图：<同名>.jpg 优先，再退到 cover/folder 等通用命名 */
async function findCompanionCover(file: string) {
  for (const candidate of coverCandidatesFor(file)) {
    try {
      const stat = await fsp.stat(candidate);
      if (stat.isFile()) return candidate;
    } catch {
      // 不存在则试下一个候选
    }
  }
  return undefined;
}

/** 读取同目录歌词文件：按 <同名>.lrc / <标题>.lrc 依次尝试，返回 LRC 原文 */
async function readCompanionLyric(audioPath: string, title?: string) {
  for (const candidate of lrcCandidatesFor(audioPath, title)) {
    try {
      const stat = await fsp.stat(candidate);
      if (!stat.isFile() || stat.size > MAX_LYRIC_BYTES) continue;
      const content = await fsp.readFile(candidate, "utf8");
      if (content.trim()) return content;
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") continue;
      log.error("[local-music] read lyric error:", candidate, err);
    }
  }
  return null;
}

export function registerLocalMusicHandlers() {
  ipcMain.handle(channel.localMusic.scan, async (_, dirs: string[]) => {
    const result: LocalMusicItem[] = [];
    if (!Array.isArray(dirs) || !dirs.length) return result;
    try {
      for (const dir of dirs) {
        const files: string[] = [];
        await walk(dir, files);
        for (const file of files) {
          try {
            const stat = await fsp.stat(file);
            let canonicalPath = file;
            try {
              canonicalPath = await fsp.realpath(file);
            } catch (err) {
              log.error("[local-music] realpath error:", file, err);
            }
            const meta = await parseFile(file).catch(() => null);
            const duration =
              meta?.format?.duration && Number.isFinite(meta.format.duration) ? meta.format.duration : undefined;
            const format = (path.extname(file).slice(1) || "").toLowerCase();
            const id = localMusicId(canonicalPath);
            const coverPath = (await saveEmbeddedCover(id, meta)) ?? (await findCompanionCover(file));
            result.push({
              id,
              path: file,
              dir,
              title: toSafeTitle(file, meta?.common?.title),
              artist: meta?.common?.artist || undefined,
              album: meta?.common?.album || undefined,
              coverPath,
              size: stat.size,
              format,
              duration,
              createdTime: stat.birthtimeMs || stat.mtimeMs,
            });
          } catch (err) {
            log.error("[local-music] parse file error:", file, err);
          }
        }
      }
    } catch (err) {
      log.error("[local-music] scan error:", err);
    }
    return result;
  });

  ipcMain.handle(channel.localMusic.readLyric, async (_, audioPath: string, title?: string) => {
    const ext = path.extname(audioPath || "").toLowerCase();
    if (!audioPath || !exts.has(ext)) return null;
    return readCompanionLyric(audioPath, title);
  });

  ipcMain.handle(channel.localMusic.deleteFile, async (_, filePath: string) => {
    if (!filePath) return false;
    try {
      const stat = await fsp.stat(filePath);
      if (!stat.isFile()) return false;
      await fsp.unlink(filePath);
      try {
        const canonicalPath = await fsp.realpath(filePath);
        const id = localMusicId(canonicalPath);
        for (const ext of COVER_CACHE_EXTS) {
          await fsp.rm(path.join(coverCacheDir(), `${id}${ext}`), { force: true });
        }
      } catch {
        // 缓存清理失败不影响删除结果
      }
      return true;
    } catch (err) {
      if (isErrnoException(err) && err.code === "ENOENT") return false;
      log.error("[local-music] delete file error:", filePath, err);
      return false;
    }
  });
}
