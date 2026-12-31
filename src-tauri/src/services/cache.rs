use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};

const STORE_DIR: &str = "store";
const LYRICS_CACHE_FILE: &str = "lyrics-cache.json";
const FURIGANA_DIR: &str = "furigana-dict";
const COVER_CACHE_DIR: &str = "cover-cache";
const AUDIO_CACHE_DIR: &str = "audio";
const APP_SETTINGS_STORE: &str = "app-settings";
const MEDIA_DOWNLOADS_STORE: &str = "media-downloads";

static CACHE_OPERATION_LOCK: Mutex<()> = Mutex::new(());
static IN_USE_AUDIO_PATHS: Mutex<Vec<(String, usize)>> = Mutex::new(Vec::new());

/// 标记正在下载/载入的音频缓存文件；清理时跳过这些文件，避免删掉起播所需的音频。
pub struct AudioCacheUsageGuard {
    key: String,
}

impl Drop for AudioCacheUsageGuard {
    fn drop(&mut self) {
        let mut counts = IN_USE_AUDIO_PATHS
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if let Some(index) = counts.iter().position(|(key, _)| key == &self.key) {
            counts[index].1 = counts[index].1.saturating_sub(1);
            if counts[index].1 == 0 {
                counts.swap_remove(index);
            }
        }
    }
}

pub fn track_audio_cache_path(path: &str) -> AudioCacheUsageGuard {
    let key = path_key(Path::new(path));
    let mut counts = IN_USE_AUDIO_PATHS
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    if let Some(entry) = counts.iter_mut().find(|(item, _)| item == &key) {
        entry.1 += 1;
    } else {
        counts.push((key.clone(), 1));
    }
    AudioCacheUsageGuard { key }
}

fn in_use_audio_paths() -> Vec<String> {
    IN_USE_AUDIO_PATHS
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .iter()
        .map(|(key, _)| key.clone())
        .collect()
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CacheInfo {
    pub total_bytes: u64,
    pub clearable_bytes: u64,
    pub lyrics_bytes: u64,
    pub furigana_bytes: u64,
    pub audio_bytes: u64,
    pub cover_bytes: u64,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CacheClearResult {
    pub info: CacheInfo,
    pub freed_bytes: u64,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug)]
struct CachePaths {
    data_dir: PathBuf,
    cache_dir: PathBuf,
}

impl CachePaths {
    fn from_app(app: &AppHandle) -> Result<Self, String> {
        let data_dir = app
            .path()
            .app_data_dir()
            .map_err(|error| format!("路径错误: {:?}", error))?;
        let cache_dir = app
            .path()
            .app_cache_dir()
            .map_err(|error| format!("路径错误: {:?}", error))?;
        Ok(Self {
            data_dir,
            cache_dir,
        })
    }

    fn lyrics_file(&self) -> PathBuf {
        self.data_dir.join(STORE_DIR).join(LYRICS_CACHE_FILE)
    }

    fn furigana_dir(&self) -> PathBuf {
        self.data_dir.join(FURIGANA_DIR)
    }

    fn cover_dir(&self) -> PathBuf {
        self.data_dir.join(COVER_CACHE_DIR)
    }

    fn audio_dir(&self) -> PathBuf {
        self.cache_dir.join(AUDIO_CACHE_DIR)
    }
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }
    std::env::current_dir()
        .map(|current| current.join(path))
        .unwrap_or_else(|_| path.to_path_buf())
}

fn canonical_or_absolute(path: &Path) -> PathBuf {
    if let Ok(canonical) = fs::canonicalize(path) {
        return canonical;
    }
    if let Some(parent) = path.parent() {
        if parent != path {
            if let Ok(canonical_parent) = fs::canonicalize(parent) {
                if let Some(name) = path.file_name() {
                    return canonical_parent.join(name);
                }
            }
        }
    }
    absolute_path(path)
}

fn strip_verbatim_prefix(text: &str) -> String {
    let Some(rest) = text.strip_prefix(r"\\?\") else {
        return text.to_string();
    };
    if let Some(unc) = rest.strip_prefix("UNC\\") {
        return format!(r"\\{}", unc);
    }
    rest.to_string()
}

fn path_key(path: &Path) -> String {
    let path = canonical_or_absolute(path);
    let normalized = strip_verbatim_prefix(&path.to_string_lossy());
    let mut key = normalized.replace('\\', "/");
    while key.len() > 1 && key.ends_with('/') && !key.ends_with(":/") {
        key.pop();
    }
    if cfg!(windows) {
        key.make_ascii_lowercase();
    }
    key
}

fn is_same_or_descendant(path: &str, ancestor: &str) -> bool {
    if path == ancestor {
        return true;
    }
    if let Some(rest) = path.strip_prefix(ancestor) {
        return if ancestor.ends_with('/') {
            !rest.is_empty()
        } else {
            rest.starts_with('/')
        };
    }
    false
}

fn is_protected_key(path: &str, protected: &[String]) -> bool {
    protected
        .iter()
        .any(|ancestor| is_same_or_descendant(path, ancestor))
}

fn has_path_overlap(path: &Path, protected: &[String]) -> bool {
    let key = path_key(path);
    protected.iter().any(|candidate| {
        is_same_or_descendant(&key, candidate) || is_same_or_descendant(candidate, &key)
    })
}

fn add_protected_path(paths: &mut Vec<String>, value: Option<&str>) {
    let Some(value) = value.map(str::trim).filter(|value| !value.is_empty()) else {
        return;
    };
    let key = path_key(Path::new(value));
    if !paths.iter().any(|item| item == &key) {
        paths.push(key);
    }
}

fn protected_paths(app: &AppHandle) -> Result<Vec<String>, String> {
    let mut paths = in_use_audio_paths();
    if let Ok(download_dir) = app.path().download_dir() {
        add_protected_path(&mut paths, download_dir.to_str());
    }

    let settings = crate::services::storage::get(app, APP_SETTINGS_STORE)?;
    let app_settings = settings
        .as_ref()
        .and_then(|value| value.get("appSettings"));
    add_protected_path(
        &mut paths,
        app_settings
            .and_then(|value| value.get("downloadPath"))
            .and_then(Value::as_str),
    );
    add_protected_path(
        &mut paths,
        app_settings
            .and_then(|value| value.get("ffmpegPath"))
            .and_then(Value::as_str),
    );
    if let Some(local_dirs) = app_settings
        .and_then(|value| value.get("localMusicDirs"))
        .and_then(Value::as_array)
    {
        for dir in local_dirs.iter().filter_map(Value::as_str) {
            add_protected_path(&mut paths, Some(dir));
        }
    }

    let downloads = crate::services::storage::get(app, MEDIA_DOWNLOADS_STORE)?;
    if let Some(object) = downloads.as_ref().and_then(Value::as_object) {
        for task in object.values() {
            add_protected_path(
                &mut paths,
                task.get("savePath").and_then(Value::as_str),
            );
            add_protected_path(&mut paths, task.get("saveDir").and_then(Value::as_str));
        }
    }
    Ok(paths)
}

#[cfg(test)]
fn read_lyrics_cache(path: &Path) -> Result<Value, String> {
    match fs::read(path) {
        Ok(data) => serde_json::from_slice(&data)
            .map_err(|error| format!("解析歌词缓存失败 {}: {}", path.display(), error)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(Value::Object(Map::new())),
        Err(error) => Err(format!("读取歌词缓存失败 {}: {}", path.display(), error)),
    }
}

fn retained_lyrics_cache(value: &Value) -> Value {
    let Some(object) = value.as_object() else {
        return Value::Object(Map::new());
    };
    let mut retained = Map::new();
    for (key, entry) in object {
        let Some(entry_object) = entry.as_object() else {
            continue;
        };
        if entry_object.get("externalSource").and_then(Value::as_str) == Some("user") {
            retained.insert(key.clone(), entry.clone());
            continue;
        }

        let mut preferences = Map::new();
        for field in ["fontSize", "offset"] {
            if let Some(value) = entry_object.get(field) {
                preferences.insert(String::from(field), value.clone());
            }
        }
        if !preferences.is_empty() {
            retained.insert(key.clone(), Value::Object(preferences));
        }
    }
    Value::Object(retained)
}

fn serialized_size(value: &Value) -> Result<u64, String> {
    serde_json::to_string_pretty(value)
        .map(|text| text.len() as u64)
        .map_err(|error| format!("序列化歌词缓存失败: {:?}", error))
}

fn lyrics_cache_clearable_size(path: &Path) -> Result<u64, String> {
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(format!("读取歌词缓存失败 {}: {}", path.display(), error)),
    };
    let value = match serde_json::from_slice::<Value>(&data) {
        Ok(value) => value,
        Err(_) => return Ok(data.len() as u64),
    };
    let retained = retained_lyrics_cache(&value);
    if retained == value {
        return Ok(0);
    }
    Ok((data.len() as u64).saturating_sub(serialized_size(&retained)?))
}

fn clear_lyrics_cache(path: &Path, protected: &[String]) -> Result<(), String> {
    if is_protected_key(&path_key(path), protected) {
        return Ok(());
    }
    let retained = match fs::read(path) {
        Ok(data) => match serde_json::from_slice::<Value>(&data) {
            Ok(value) => retained_lyrics_cache(&value),
            // 损坏的缓存直接重置为空对象，同时保留其占位以阻止旧版同名 store 回填。
            Err(_) => Value::Object(Map::new()),
        },
        Err(error) if error.kind() == ErrorKind::NotFound => Value::Object(Map::new()),
        Err(error) => return Err(format!("读取歌词缓存失败 {}: {}", path.display(), error)),
    };
    let text = serde_json::to_string_pretty(&retained)
        .map_err(|error| format!("序列化歌词缓存失败: {:?}", error))?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("创建歌词缓存目录失败 {}: {}", parent.display(), error))?;
    }
    fs::write(path, text).map_err(|error| format!("写入歌词缓存失败 {}: {}", path.display(), error))
}

fn path_size(path: &Path, protected: &[String]) -> Result<u64, String> {
    let key = path_key(path);
    if is_protected_key(&key, protected) {
        return Ok(0);
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(format!("读取缓存路径失败 {}: {}", path.display(), error)),
    };
    let file_type = metadata.file_type();
    if file_type.is_file() {
        return Ok(metadata.len());
    }
    if !file_type.is_dir() {
        return Ok(0);
    }
    let entries = fs::read_dir(path)
        .map_err(|error| format!("读取缓存目录失败 {}: {}", path.display(), error))?;
    let mut total = 0u64;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取缓存目录项失败 {}: {}", path.display(), error))?;
        total = total.saturating_add(path_size(&entry.path(), protected)?);
    }
    Ok(total)
}

fn info_for_paths(
    paths: &CachePaths,
    protected: &[String],
) -> Result<CacheInfo, String> {
    let lyrics_file = paths.lyrics_file();
    let lyrics_protected = is_protected_key(&path_key(&lyrics_file), protected);
    let lyrics_bytes = path_size(&lyrics_file, &[])?;
    let lyrics_clearable = if lyrics_protected {
        0
    } else {
        lyrics_cache_clearable_size(&lyrics_file)?
    };
    let furigana_dir = paths.furigana_dir();
    let furigana_overlap = has_path_overlap(&furigana_dir, protected);
    let furigana_bytes = path_size(&furigana_dir, protected)?;
    let furigana_clearable = if furigana_overlap { 0 } else { furigana_bytes };
    let audio_bytes = path_size(&paths.audio_dir(), protected)?;
    let cover_bytes = path_size(&paths.cover_dir(), protected)?;
    let clearable_bytes = [lyrics_clearable, furigana_clearable, audio_bytes, cover_bytes]
        .into_iter()
        .fold(0u64, u64::saturating_add);
    let total_bytes = [lyrics_bytes, furigana_bytes, audio_bytes, cover_bytes]
        .into_iter()
        .fold(0u64, u64::saturating_add);
    Ok(CacheInfo {
        total_bytes,
        clearable_bytes,
        lyrics_bytes,
        furigana_bytes,
        audio_bytes,
        cover_bytes,
    })
}

fn remove_cache_path(path: &Path, protected: &[String]) -> Result<(), String> {
    let key = path_key(path);
    if is_protected_key(&key, protected) {
        return Ok(());
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("读取缓存路径失败 {}: {}", path.display(), error)),
    };
    if !metadata.file_type().is_dir() {
        return fs::remove_file(path)
            .map_err(|error| format!("删除缓存文件失败 {}: {}", path.display(), error));
    }

    let mut first_error: Option<String> = None;
    let entries = fs::read_dir(path)
        .map_err(|error| format!("读取缓存目录失败 {}: {}", path.display(), error))?;
    for entry in entries {
        match entry {
            Ok(entry) => {
                if let Err(error) = remove_cache_path(&entry.path(), protected) {
                    if first_error.is_none() {
                        first_error = Some(error);
                    }
                }
            }
            Err(error) => {
                if first_error.is_none() {
                    first_error = Some(format!("读取缓存目录项失败 {}: {}", path.display(), error));
                }
            }
        }
    }
    match fs::remove_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) if error.kind() == ErrorKind::DirectoryNotEmpty => {
            if has_unprotected_entries(path, protected)? && first_error.is_none() {
                first_error = Some(format!("缓存目录仍有文件未删除 {}", path.display()));
            }
        }
        Err(error) => {
            if first_error.is_none() {
                first_error = Some(format!("删除缓存目录失败 {}: {}", path.display(), error));
            }
        }
    }
    match first_error {
        Some(error) => Err(error),
        None => Ok(()),
    }
}

fn has_unprotected_entries(path: &Path, protected: &[String]) -> Result<bool, String> {
    let entries = fs::read_dir(path)
        .map_err(|error| format!("读取残留缓存目录失败 {}: {}", path.display(), error))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取残留缓存目录项失败 {}: {}", path.display(), error))?;
        let entry_path = entry.path();
        if is_protected_key(&path_key(&entry_path), protected) {
            continue;
        }
        let metadata = fs::symlink_metadata(&entry_path)
            .map_err(|error| format!("读取残留缓存项失败 {}: {}", entry_path.display(), error))?;
        if !metadata.file_type().is_dir() || has_unprotected_entries(&entry_path, protected)? {
            return Ok(true);
        }
    }
    Ok(false)
}

fn clear_path(label: &str, path: &Path, protected: &[String]) -> Option<String> {
    remove_cache_path(path, protected)
        .err()
        .map(|error| format!("清理{}失败: {}", label, error))
}

pub fn info(app: &AppHandle) -> Result<CacheInfo, String> {
    let _guard = CACHE_OPERATION_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let paths = CachePaths::from_app(app)?;
    let protected = protected_paths(app)?;
    info_for_paths(&paths, &protected)
}

pub fn clear(app: &AppHandle) -> Result<CacheClearResult, String> {
    let _guard = CACHE_OPERATION_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let paths = CachePaths::from_app(app)?;
    let protected = protected_paths(app)?;
    let before = info_for_paths(&paths, &protected)?;
    let mut errors = Vec::new();

    if has_path_overlap(&paths.furigana_dir(), &protected) {
        errors.push(String::from("假名注音词典目录与下载目录重叠，已跳过"));
    } else if let Err(error) = crate::services::furigana::clear_cache() {
        errors.push(format!("清理假名注音下载数据失败: {error}"));
    }

    if is_protected_key(&path_key(&paths.lyrics_file()), &protected) {
        errors.push(String::from("歌词缓存位于受保护的下载目录内，已跳过"));
    } else if let Err(error) = clear_lyrics_cache(&paths.lyrics_file(), &protected) {
        errors.push(error);
    }
    for (label, path) in [
        ("本地音乐封面缓存", paths.cover_dir()),
        ("音频缓存", paths.audio_dir()),
    ] {
        if is_protected_key(&path_key(&path), &protected) {
            errors.push(format!("{label}位于受保护的下载目录内，已跳过"));
        } else if let Some(error) = clear_path(label, &path, &protected) {
            errors.push(error);
        }
    }

    let info = info_for_paths(&paths, &protected)?;
    Ok(CacheClearResult {
        freed_bytes: before.total_bytes.saturating_sub(info.total_bytes),
        info,
        errors,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_root() -> PathBuf {
        let root = std::env::temp_dir().join(format!("biu-cache-test-{:016x}", rand::random::<u64>()));
        fs::create_dir_all(&root).unwrap();
        root
    }

    fn write_file(path: &Path, bytes: &[u8]) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, bytes).unwrap();
    }

    fn test_paths(root: &Path) -> CachePaths {
        CachePaths {
            data_dir: root.join("data"),
            cache_dir: root.join("cache"),
        }
    }

    #[test]
    fn info_sums_only_regenerable_caches() {
        let root = temp_root();
        let paths = test_paths(&root);
        write_file(
            &paths.lyrics_file(),
            br#"{"auto":{"lyrics":"abc","externalSource":"netease"}}"#,
        );
        write_file(&paths.furigana_dir().join("root.bin"), b"root");
        write_file(&paths.furigana_dir().join("lindera-ipadic/a.bin"), b"aaaaaa");
        write_file(&paths.furigana_dir().join("lindera-ipadic/b.bin"), b"bbbbbbb");
        write_file(&paths.audio_dir().join("BV1-1.m4s"), b"0123456789");
        write_file(&paths.cover_dir().join("cover.jpg"), b"12345678");
        write_file(&paths.data_dir.join("cookies.json"), b"cookies!!");
        write_file(&paths.data_dir.join(STORE_DIR).join("app-settings.json"), b"settings....");
        write_file(&paths.data_dir.join(STORE_DIR).join("other.json"), b"other-cache");

        let info = info_for_paths(&paths, &[]).unwrap();
        let lyrics_size = fs::metadata(paths.lyrics_file()).unwrap().len();
        assert_eq!(info.lyrics_bytes, lyrics_size);
        assert_eq!(info.furigana_bytes, 4 + 6 + 7);
        assert_eq!(info.audio_bytes, 10);
        assert_eq!(info.cover_bytes, 8);
        assert_eq!(info.total_bytes, lyrics_size + 17 + 10 + 8);
        assert_eq!(info.clearable_bytes, lyrics_size - 2 + 17 + 10 + 8);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn lyrics_clear_keeps_manual_lyrics_and_preferences() {
        let root = temp_root();
        let paths = test_paths(&root);
        let value = serde_json::json!({
            "auto": {
                "lyrics": "[00:01.00]auto",
                "tLyrics": "[00:01.00]自动",
                "externalSource": "netease",
                "offset": 120,
                "fontSize": 18,
                "wordsChecked": true
            },
            "manual": {
                "lyrics": "[00:01.00]manual",
                "externalSource": "user",
                "offset": -80
            },
            "preferenceOnly": { "offset": 50 }
        });
        write_file(
            &paths.lyrics_file(),
            serde_json::to_string_pretty(&value).unwrap().as_bytes(),
        );

        clear_lyrics_cache(&paths.lyrics_file(), &[]).unwrap();
        let result: Value = serde_json::from_slice(&fs::read(paths.lyrics_file()).unwrap()).unwrap();
        assert_eq!(result["manual"], value["manual"]);
        assert_eq!(result["auto"], serde_json::json!({ "offset": 120, "fontSize": 18 }));
        assert_eq!(result["preferenceOnly"], value["preferenceOnly"]);
        assert_eq!(lyrics_cache_clearable_size(&paths.lyrics_file()).unwrap(), 0);
        let info = info_for_paths(&paths, &[]).unwrap();
        assert!(info.total_bytes > 0);
        assert_eq!(info.clearable_bytes, 0);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn protected_download_paths_are_not_removed_or_counted() {
        let root = temp_root();
        let paths = test_paths(&root);
        let protected_dir = paths.audio_dir().join("downloads");
        write_file(&paths.audio_dir().join("cache.m4s"), b"cache");
        write_file(&protected_dir.join("song.mp3"), b"downloaded");
        let protected = vec![path_key(&protected_dir)];

        assert_eq!(path_size(&paths.audio_dir(), &protected).unwrap(), 5);
        remove_cache_path(&paths.audio_dir(), &protected).unwrap();
        assert!(!paths.audio_dir().join("cache.m4s").exists());
        assert!(protected_dir.join("song.mp3").is_file());

        // 只保护单个文件而不保护其父目录时，也不能把受保护文件当成清理失败。
        let single_file = paths.audio_dir().join("keep.m4s");
        write_file(&single_file, b"keep-me");
        let file_only = vec![path_key(&single_file)];
        remove_cache_path(&paths.audio_dir(), &file_only).unwrap();
        assert!(single_file.is_file());
        assert_eq!(path_size(&paths.audio_dir(), &file_only).unwrap(), 0);

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn in_use_audio_guard_protects_file_until_last_holder_drops() {
        let root = temp_root();
        let paths = test_paths(&root);
        let in_use_file = paths.audio_dir().join("BV1-1.m4s");
        let protected_file = paths.audio_dir().join("BV1-2.m4s");
        write_file(&in_use_file, b"downloading");
        write_file(&protected_file, b"cached");
        let key = path_key(&in_use_file);

        {
            let _first = track_audio_cache_path(in_use_file.to_str().unwrap());
            {
                let _second = track_audio_cache_path(in_use_file.to_str().unwrap());
                assert!(in_use_audio_paths().contains(&key));
            }
            assert!(in_use_audio_paths().contains(&key));
            let protected = in_use_audio_paths();
            assert_eq!(path_size(&paths.audio_dir(), &protected).unwrap(), 6);
            remove_cache_path(&paths.audio_dir(), &protected).unwrap();
            assert!(in_use_file.is_file());
            assert!(!protected_file.exists());
        }

        assert!(!in_use_audio_paths().contains(&key));
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn clear_corrupt_lyrics_cache_resets_to_empty_object() {
        let root = temp_root();
        let paths = test_paths(&root);
        write_file(&paths.lyrics_file(), b"not-json{{{");
        assert_eq!(
            lyrics_cache_clearable_size(&paths.lyrics_file()).unwrap(),
            11
        );

        clear_lyrics_cache(&paths.lyrics_file(), &[]).unwrap();
        assert_eq!(read_lyrics_cache(&paths.lyrics_file()).unwrap(), serde_json::json!({}));
        assert_eq!(lyrics_cache_clearable_size(&paths.lyrics_file()).unwrap(), 0);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn missing_lyrics_clear_writes_empty_object_so_legacy_store_is_not_reimported() {
        let root = temp_root();
        let paths = test_paths(&root);
        assert!(!paths.lyrics_file().exists());

        clear_lyrics_cache(&paths.lyrics_file(), &[]).unwrap();
        assert_eq!(read_lyrics_cache(&paths.lyrics_file()).unwrap(), serde_json::json!({}));
        assert_eq!(lyrics_cache_clearable_size(&paths.lyrics_file()).unwrap(), 0);
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn path_key_strips_windows_verbatim_prefix_and_handles_roots() {
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\Users\test"), r"C:\Users\test");
        assert_eq!(strip_verbatim_prefix(r"\\?\UNC\server\share"), r"\\server\share");
        assert!(is_same_or_descendant("/", "/"));
        assert!(is_same_or_descendant("/a/b", "/"));
        assert!(is_same_or_descendant("c:/cache/a", "c:/cache"));
        assert!(!is_same_or_descendant("c:/cache-other", "c:/cache"));
    }

    #[test]
    fn clear_removes_regenerable_caches_but_keeps_cookies_and_settings() {
        let root = temp_root();
        let paths = test_paths(&root);
        write_file(
            &paths.lyrics_file(),
            br#"{"auto":{"lyrics":"[00:01.00]lyrics","externalSource":"netease"}}"#,
        );
        write_file(&paths.furigana_dir().join("lindera-ipadic/dict.words"), b"dictionary");
        write_file(&paths.audio_dir().join("BV1-1.m4s"), b"audio-cache");
        write_file(&paths.cover_dir().join("cover.jpg"), b"cover");
        let cookie_file = paths.data_dir.join("cookies.json");
        let settings_file = paths.data_dir.join(STORE_DIR).join("app-settings.json");
        write_file(&cookie_file, b"{\"cookie\":\"keep\"}");
        write_file(&settings_file, b"{\"appSettings\":{}}");

        clear_lyrics_cache(&paths.lyrics_file(), &[]).unwrap();
        remove_cache_path(&paths.furigana_dir(), &[]).unwrap();
        remove_cache_path(&paths.audio_dir(), &[]).unwrap();
        remove_cache_path(&paths.cover_dir(), &[]).unwrap();

        let cleared = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(cleared.lyrics_bytes, 2);
        assert_eq!(cleared.total_bytes, 2);
        assert_eq!(cleared.clearable_bytes, 0);
        assert_eq!(cleared.furigana_bytes, 0);
        assert_eq!(cleared.audio_bytes, 0);
        assert_eq!(cleared.cover_bytes, 0);
        assert_eq!(read_lyrics_cache(&paths.lyrics_file()).unwrap(), serde_json::json!({}));
        assert!(cookie_file.is_file());
        assert!(settings_file.is_file());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn missing_caches_are_reported_as_zero_and_clear_is_idempotent() {
        let root = temp_root();
        let paths = test_paths(&root);
        assert_eq!(info_for_paths(&paths, &[]).unwrap().clearable_bytes, 0);
        clear_lyrics_cache(&paths.lyrics_file(), &[]).unwrap();
        assert!(remove_cache_path(&paths.audio_dir(), &[]).is_ok());
        assert!(remove_cache_path(&paths.cover_dir(), &[]).is_ok());
        fs::remove_dir_all(&root).unwrap();
    }
}
