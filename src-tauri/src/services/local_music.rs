use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use md5::{Digest, Md5};
use rodio::{Decoder, Source};
use serde_json::{json, Value};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::{MetadataOptions, MetadataRevision, StandardTagKey};
use symphonia::core::probe::Hint;

use super::audio_proxy;

pub(super) const AUDIO_EXTS: [&str; 8] = ["mp3", "flac", "wav", "m4a", "aac", "ogg", "wma", "aiff"];
const COVER_EXTS: [&str; 4] = ["jpg", "jpeg", "png", "webp"];
const COVER_BASE_NAMES: [&str; 4] = ["cover", "folder", "front", "album"];
const MAX_LYRIC_BYTES: u64 = 2 * 1024 * 1024;

fn md5_hex(text: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::new();
    for byte in digest.iter() {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

fn push_unique(out: &mut Vec<PathBuf>, seen: &mut std::collections::HashSet<String>, full: PathBuf) {
    let key = full.to_string_lossy().to_lowercase();
    if seen.insert(key) {
        out.push(full);
    }
}

fn illegal_name_chars_sanitized(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|' => '_',
            other => other,
        })
        .collect()
}

/** 同目录歌词候选：<同名>.lrc 优先，其次 <元数据标题>.lrc（含非法字符替换形态） */
fn lrc_candidates_for(audio_path: &Path, title: Option<&str>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let stem = audio_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let dir = audio_path.parent().unwrap_or_else(|| Path::new(""));

    push_unique(&mut out, &mut seen, dir.join(format!("{stem}.lrc")));

    if let Some(safe_title) = title.map(str::trim).filter(|text| !text.is_empty()) {
        let has_separator = safe_title.contains('/')
            || safe_title.contains('\\')
            || safe_title.contains("..");
        if !has_separator && safe_title != stem {
            push_unique(&mut out, &mut seen, dir.join(format!("{safe_title}.lrc")));
            let sanitized = illegal_name_chars_sanitized(safe_title);
            push_unique(&mut out, &mut seen, dir.join(format!("{sanitized}.lrc")));
        }
    }

    out
}

/** 同目录封面候选：<同名>.jpg/... 优先，再退到 cover/folder/front/album 通用命名 */
fn cover_candidates_for(audio_path: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let stem = audio_path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("");
    let dir = audio_path.parent().unwrap_or_else(|| Path::new(""));

    for ext in COVER_EXTS {
        push_unique(&mut out, &mut seen, dir.join(format!("{stem}.{ext}")));
    }
    for name in COVER_BASE_NAMES {
        for ext in COVER_EXTS {
            push_unique(&mut out, &mut seen, dir.join(format!("{name}.{ext}")));
        }
    }

    out
}

fn cover_cache_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("cover-cache")
}

/** 内嵌封面落盘到 appData/cover-cache/<id>.<ext>，返回可通过本地回环代理访问的 URL */
fn save_embedded_cover(
    id: &str,
    revision: Option<&MetadataRevision>,
    data_dir: &Path,
) -> Option<String> {
    let visual = revision?.visuals().iter().find(|item| !item.data.is_empty())?;
    let media_type = visual.media_type.to_ascii_lowercase();
    let ext = if media_type.contains("png") {
        "png"
    } else if media_type.contains("webp") {
        "webp"
    } else {
        "jpg"
    };
    let cache_dir = cover_cache_dir(data_dir);
    let cover_path = cache_dir.join(format!("{id}.{ext}"));
    fs::create_dir_all(&cache_dir).ok()?;
    fs::write(&cover_path, &visual.data).ok()?;
    cover_url(&cover_path)
}

/** 本地图片经回环代理暴露为 http URL，避免 WebView 的 file:// 限制 */
fn cover_url(path: &Path) -> Option<String> {
    let text = path.to_string_lossy();
    audio_proxy::stream_url(&text).ok()
}

fn find_companion_cover(audio_path: &Path) -> Option<String> {
    for candidate in cover_candidates_for(audio_path) {
        if fs::metadata(&candidate).map(|meta| meta.is_file()).unwrap_or(false) {
            if let Some(url) = cover_url(&candidate) {
                return Some(url);
            }
        }
    }
    None
}

pub fn read_companion_lyric(audio_path: &Path, title: Option<&str>) -> Option<String> {
    for candidate in lrc_candidates_for(audio_path, title) {
        let Ok(meta) = fs::metadata(&candidate) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_LYRIC_BYTES {
            continue;
        }
        if let Ok(content) = fs::read_to_string(&candidate) {
            if content.trim().is_empty() {
                continue;
            }
            return Some(content);
        }
    }
    None
}

pub(super) fn audio_id(path: &Path) -> String {
    let canonical = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = canonical.to_string_lossy();
    let normalized = text.strip_prefix(r"\\?\").unwrap_or(text.as_ref());
    md5_hex(&normalized.to_lowercase())
}

pub fn scan(dirs: &[String], data_dir: &Path) -> Vec<Value> {
    let mut result: Vec<Value> = Vec::new();
    for dir in dirs {
        let entries = match fs::read_dir(dir) {
            Ok(entries) => entries,
            Err(_) => continue,
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_file() {
                continue;
            }
            let ext = match path.extension().and_then(|value| value.to_str()) {
                Some(value) => value.to_lowercase(),
                None => continue,
            };
            if !AUDIO_EXTS.contains(&ext.as_str()) {
                continue;
            }
            let id = audio_id(&path);
            let revision = read_metadata(&path);
            let title = tag_text(
                revision.as_ref(),
                &[StandardTagKey::TrackTitle],
                &["title"],
            )
            .filter(|text| !text.trim().is_empty())
            .or_else(|| {
                path.file_stem()
                    .and_then(|value| value.to_str())
                    .map(String::from)
            })
            .unwrap_or_default();
            let artist = tag_text(
                revision.as_ref(),
                &[StandardTagKey::Artist, StandardTagKey::AlbumArtist],
                &["artist", "albumartist", "album artist"],
            );
            let album = tag_text(revision.as_ref(), &[StandardTagKey::Album], &["album"]);
            let cover_path = save_embedded_cover(&id, revision.as_ref(), data_dir)
                .or_else(|| find_companion_cover(&path));
            let duration = read_duration(&path);
            let metadata = fs::metadata(&path).ok();
            let size = metadata.as_ref().map(|meta| meta.len()).unwrap_or(0);
            let created_time = metadata
                .as_ref()
                .and_then(|meta| meta.created().or_else(|_| meta.modified()).ok())
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or(0);
            result.push(json!({
                "id": id,
                "path": path.to_string_lossy(),
                "dir": dir,
                "title": title,
                "artist": artist,
                "album": album,
                "coverPath": cover_path,
                "size": size,
                "format": ext,
                "duration": duration,
                "createdTime": created_time
            }));
        }
    }
    result
}

fn tag_text(
    revision: Option<&MetadataRevision>,
    std_keys: &[StandardTagKey],
    keys: &[&str],
) -> Option<String> {
    let revision = revision?;
    revision.tags().iter().find_map(|tag| {
        let matched = std_keys.contains(&tag.std_key?)
            || keys.iter().any(|key| tag.key.eq_ignore_ascii_case(key));
        if !matched {
            return None;
        }
        let text = tag.value.to_string();
        let trimmed = text.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn read_metadata(path: &Path) -> Option<MetadataRevision> {
    let file = fs::File::open(path).ok()?;
    let source = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|value| value.to_str()) {
        hint.with_extension(&ext.to_ascii_lowercase());
    }
    let format_opts = FormatOptions {
        enable_gapless: true,
        ..Default::default()
    };
    let mut probed = symphonia::default::get_probe()
        .format(&hint, source, &format_opts, &MetadataOptions::default())
        .ok()?;
    if let Some(metadata) = probed.metadata.get() {
        if let Some(revision) = metadata.current() {
            return Some(revision.clone());
        }
    }
    probed
        .format
        .metadata()
        .skip_to_latest()
        .cloned()
}

pub(super) fn read_duration(path: &Path) -> Option<f64> {
    let file = fs::File::open(path).ok()?;
    let decoder = Decoder::try_from(file).ok()?;
    let seconds = decoder.total_duration()?.as_secs_f64();
    (seconds.is_finite() && seconds > 0.0).then_some(seconds)
}

pub fn local_music_dirs(app: &tauri::AppHandle) -> Vec<String> {
    crate::services::storage::get(app, "app-settings")
        .ok()
        .flatten()
        .and_then(|value| value.pointer("/appSettings/localMusicDirs").cloned())
        .and_then(|value| value.as_array().cloned())
        .map(|dirs| {
            dirs.iter()
                .filter_map(|value| value.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// 规范化（解析符号链接）后判断路径是否位于任一本地音乐目录内。
pub fn path_within_local_dirs(path: &Path, dirs: &[String]) -> bool {
    let Ok(canonical) = fs::canonicalize(path) else {
        return false;
    };
    dirs.iter().any(|dir| {
        let trimmed = dir.trim();
        if trimmed.is_empty() {
            return false;
        }
        fs::canonicalize(trimmed)
            .map(|root| canonical.starts_with(&root))
            .unwrap_or(false)
    })
}

pub fn delete_file(file_path: &str, data_dir: &Path, dirs: &[String]) -> bool {
    let path = Path::new(file_path);
    if !path_within_local_dirs(path, dirs) {
        return false;
    }
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => {
            let canonical_id = fs::canonicalize(path).ok().map(|canonical| {
                let text = canonical.to_string_lossy();
                let normalized = text.strip_prefix(r"\\?\").unwrap_or_else(|| text.as_ref());
                md5_hex(&normalized.to_lowercase())
            });
            if !fs::remove_file(path).is_ok() {
                return false;
            }
            if let Some(id) = canonical_id {
                let cache_dir = cover_cache_dir(data_dir);
                for ext in COVER_EXTS {
                    let _ = fs::remove_file(cache_dir.join(format!("{id}.{ext}")));
                }
            }
            true
        }
        _ => false,
    }
}

pub fn read_audio_file(path: &str, dirs: &[String]) -> Result<Vec<u8>, String> {
    let target = Path::new(path);
    if !path_within_local_dirs(target, dirs) {
        return Err(String::from("不允许读取本地音乐目录之外的文件"));
    }
    fs::read(target).map_err(|error| format!("读取本地音频失败: {:?}", error))
}

#[cfg(test)]
mod tests {
    use super::path_within_local_dirs;

    #[test]
    fn fence_rejects_paths_outside_music_dirs() {
        let root = std::env::temp_dir().join(format!("biu-local-fence-{}", std::process::id()));
        let music = root.join("music");
        let other = root.join("other");
        std::fs::create_dir_all(&music).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        let inside = music.join("song.mp3");
        let outside = other.join("secret.txt");
        std::fs::write(&inside, b"a").unwrap();
        std::fs::write(&outside, b"b").unwrap();
        let dirs = vec![music.to_string_lossy().to_string()];
        assert!(path_within_local_dirs(&inside, &dirs));
        assert!(!path_within_local_dirs(&outside, &dirs));
        assert!(!path_within_local_dirs(&root.join("music/../other/secret.txt"), &dirs));
        assert!(!path_within_local_dirs(&music.join("missing.mp3"), &dirs));
        let _ = std::fs::remove_dir_all(&root);
    }
}
