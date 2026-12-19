use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use md5::{Digest, Md5};
use rodio::{Decoder, Source};
use serde_json::{json, Value};
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::{MetadataOptions, MetadataRevision, StandardTagKey};
use symphonia::core::probe::Hint;

const AUDIO_EXTS: [&str; 8] = ["mp3", "flac", "wav", "m4a", "aac", "ogg", "wma", "aiff"];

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

pub fn scan(dirs: &[String]) -> Vec<Value> {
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
            let canonical = fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
            let canonical_text = canonical.to_string_lossy();
            let normalized = canonical_text
                .strip_prefix(r"\\?\")
                .unwrap_or_else(|| canonical_text.as_ref());
            let id = md5_hex(&normalized.to_lowercase());
            let title = read_title(&path).unwrap_or_else(|| {
                path.file_stem()
                    .and_then(|value| value.to_str())
                    .unwrap_or("")
                    .to_string()
            });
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
                "size": size,
                "format": ext,
                "duration": duration,
                "createdTime": created_time
            }));
        }
    }
    result
}

fn revision_title(revision: &MetadataRevision) -> Option<String> {
    revision.tags().iter().find_map(|tag| {
        let is_title = matches!(tag.std_key, Some(StandardTagKey::TrackTitle))
            || tag.key.eq_ignore_ascii_case("title");
        if !is_title {
            return None;
        }
        let text = tag.value.to_string();
        let trimmed = text.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn read_title(path: &Path) -> Option<String> {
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
    let metadata_opts = MetadataOptions::default();
    let mut probed = symphonia::default::get_probe()
        .format(&hint, source, &format_opts, &metadata_opts)
        .ok()?;
    if let Some(metadata) = probed.metadata.get() {
        if let Some(revision) = metadata.current() {
            if let Some(title) = revision_title(revision) {
                return Some(title);
            }
        }
    }
    let mut metadata = probed.format.metadata();
    if let Some(revision) = metadata.skip_to_latest() {
        if let Some(title) = revision_title(revision) {
            return Some(title);
        }
    }
    None
}

fn read_duration(path: &Path) -> Option<f64> {
    let file = fs::File::open(path).ok()?;
    let decoder = Decoder::try_from(file).ok()?;
    let seconds = decoder.total_duration()?.as_secs_f64();
    (seconds.is_finite() && seconds > 0.0).then_some(seconds)
}

pub fn delete_file(file_path: &str) -> bool {
    let path = Path::new(file_path);
    match fs::metadata(path) {
        Ok(meta) if meta.is_file() => fs::remove_file(path).is_ok(),
        _ => false,
    }
}

pub fn read_audio_file(path: &str) -> Result<Vec<u8>, String> {
    fs::read(path).map_err(|error| format!("读取本地音频失败: {:?}", error))
}
