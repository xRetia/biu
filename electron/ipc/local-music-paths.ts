// 本地音频的伴随文件匹配规则。纯路径运算、无 electron 依赖，便于单测。
import path from "node:path";

const LYRIC_EXT = ".lrc";
const COVER_EXTS = [".jpg", ".jpeg", ".png", ".webp"];
const COVER_BASE_NAMES = ["cover", "folder", "front", "album"];

/** Windows 文件名非法字符：元数据标题直接当文件名匹配时先做同样的替换 */
const ILLEGAL_NAME_CHARS = /[\\/:*?"<>|]/g;

function pushUnique(out: string[], seen: Set<string>, full: string) {
  const key = full.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  out.push(full);
}

/** 同目录歌词文件候选：<同名>.lrc 优先，其次 <元数据标题>.lrc（含非法字符替换后的形态） */
export function lrcCandidatesFor(audioPath: string, title?: string): string[] {
  const parsed = path.parse(audioPath);
  const out: string[] = [];
  const seen = new Set<string>();

  pushUnique(out, seen, path.join(parsed.dir, `${parsed.name}${LYRIC_EXT}`));

  const safeTitle = title?.trim();
  if (safeTitle && safeTitle !== parsed.name) {
    pushUnique(out, seen, path.join(parsed.dir, `${safeTitle}${LYRIC_EXT}`));
    pushUnique(out, seen, path.join(parsed.dir, `${safeTitle.replace(ILLEGAL_NAME_CHARS, "_")}${LYRIC_EXT}`));
  }

  return out;
}

/** 同目录封面图候选：<同名>.jpg/... 优先，再退到 cover/folder/front/album 等通用命名 */
export function coverCandidatesFor(audioPath: string): string[] {
  const parsed = path.parse(audioPath);
  const out: string[] = [];
  const seen = new Set<string>();

  for (const ext of COVER_EXTS) pushUnique(out, seen, path.join(parsed.dir, parsed.name + ext));
  for (const name of COVER_BASE_NAMES) {
    for (const ext of COVER_EXTS) pushUnique(out, seen, path.join(parsed.dir, name + ext));
  }

  return out;
}
