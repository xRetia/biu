use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager};

const COVER_CACHE_DIR: &str = "cover-cache";
const AUDIO_CACHE_DIR: &str = "audio";
const VIDEO_FRAMES_CACHE_DIR: &str = "lyric-frames";
const FURIGANA_DICT_DIR: &str = "furigana-dict";
const COOKIE_FILE: &str = "cookies.json";
const STORE_DIR: &str = "store";
const LYRICS_CACHE_FILE: &str = "lyrics-cache.json";
const LOGIN_STORE_FILES: [&str; 3] = ["user-login-info.json", "bbp-account.json", "kugou-account.json"];
const APP_SETTINGS_STORE: &str = "app-settings";
const MEDIA_DOWNLOADS_STORE: &str = "media-downloads";

pub const ITEM_AUDIO: &str = "audio";
pub const ITEM_COVER: &str = "cover";
pub const ITEM_VIDEO_FRAMES: &str = "videoFrames";
pub const ITEM_LYRICS: &str = "lyrics";
pub const ITEM_FURIGANA: &str = "furigana";
pub const ITEM_LOGIN: &str = "login";
const STORAGE_ITEM_IDS: [&str; 6] = [
    ITEM_AUDIO,
    ITEM_COVER,
    ITEM_VIDEO_FRAMES,
    ITEM_LYRICS,
    ITEM_FURIGANA,
    ITEM_LOGIN,
];

static STORAGE_OPERATION_LOCK: Mutex<()> = Mutex::new(());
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
pub struct StorageItemInfo {
    pub id: String,
    pub bytes: u64,
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StorageInfo {
    pub total_bytes: u64,
    pub items: Vec<StorageItemInfo>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct StorageClearResult {
    pub info: StorageInfo,
    pub freed_bytes: u64,
    pub errors: Vec<String>,
}

#[derive(Clone, Debug)]
struct StoragePaths {
    data_dir: PathBuf,
    cache_dir: PathBuf,
}

impl StoragePaths {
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

    fn cover_dir(&self) -> PathBuf {
        self.data_dir.join(COVER_CACHE_DIR)
    }

    fn audio_dir(&self) -> PathBuf {
        self.cache_dir.join(AUDIO_CACHE_DIR)
    }

    fn video_frames_dir(&self) -> PathBuf {
        self.cache_dir.join(VIDEO_FRAMES_CACHE_DIR)
    }

    fn furigana_dir(&self) -> PathBuf {
        self.data_dir.join(FURIGANA_DICT_DIR)
    }

    fn store_dir(&self) -> PathBuf {
        self.data_dir.join(STORE_DIR)
    }

    fn lyrics_file(&self) -> PathBuf {
        self.store_dir().join(LYRICS_CACHE_FILE)
    }

    fn cookie_file(&self) -> PathBuf {
        self.data_dir.join(COOKIE_FILE)
    }

    fn login_store_files(&self) -> Vec<PathBuf> {
        LOGIN_STORE_FILES
            .iter()
            .map(|name| self.store_dir().join(name))
            .collect()
    }

    fn item_paths(&self, id: &str) -> Vec<PathBuf> {
        match id {
            ITEM_AUDIO => vec![self.audio_dir()],
            ITEM_COVER => vec![self.cover_dir()],
            ITEM_VIDEO_FRAMES => vec![self.video_frames_dir()],
            ITEM_LYRICS => vec![self.lyrics_file()],
            ITEM_FURIGANA => vec![self.furigana_dir()],
            ITEM_LOGIN => {
                let mut paths = vec![self.cookie_file()];
                paths.extend(self.login_store_files());
                paths
            }
            _ => Vec::new(),
        }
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

fn path_size(path: &Path, protected: &[String]) -> Result<u64, String> {
    let key = path_key(path);
    if is_protected_key(&key, protected) {
        return Ok(0);
    }
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(format!("读取存储路径失败 {}: {}", path.display(), error)),
    };
    let file_type = metadata.file_type();
    if file_type.is_file() {
        return Ok(metadata.len());
    }
    if !file_type.is_dir() {
        return Ok(0);
    }
    let entries = fs::read_dir(path)
        .map_err(|error| format!("读取存储目录失败 {}: {}", path.display(), error))?;
    let mut total = 0u64;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取存储目录项失败 {}: {}", path.display(), error))?;
        total = total.saturating_add(path_size(&entry.path(), protected)?);
    }
    Ok(total)
}

fn info_for_paths(paths: &StoragePaths, protected: &[String]) -> Result<StorageInfo, String> {
    let mut items = Vec::with_capacity(STORAGE_ITEM_IDS.len());
    let mut total_bytes = 0u64;
    for id in STORAGE_ITEM_IDS {
        let mut bytes = 0u64;
        for path in paths.item_paths(id) {
            bytes = bytes.saturating_add(path_size(&path, protected)?);
        }
        total_bytes = total_bytes.saturating_add(bytes);
        items.push(StorageItemInfo {
            id: String::from(id),
            bytes,
        });
    }
    Ok(StorageInfo {
        total_bytes,
        items,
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
        Err(error) => return Err(format!("读取存储路径失败 {}: {}", path.display(), error)),
    };
    if !metadata.file_type().is_dir() {
        return fs::remove_file(path)
            .map_err(|error| format!("删除存储文件失败 {}: {}", path.display(), error));
    }

    let mut first_error: Option<String> = None;
    let entries = fs::read_dir(path)
        .map_err(|error| format!("读取存储目录失败 {}: {}", path.display(), error))?;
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
                    first_error = Some(format!("读取存储目录项失败 {}: {}", path.display(), error));
                }
            }
        }
    }
    match fs::remove_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) if error.kind() == ErrorKind::DirectoryNotEmpty => {
            if has_unprotected_entries(path, protected)? && first_error.is_none() {
                first_error = Some(format!("存储目录仍有文件未删除 {}", path.display()));
            }
        }
        Err(error) => {
            if first_error.is_none() {
                first_error = Some(format!("删除存储目录失败 {}: {}", path.display(), error));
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
        .map_err(|error| format!("读取残留存储目录失败 {}: {}", path.display(), error))?;
    for entry in entries {
        let entry = entry.map_err(|error| format!("读取残留存储目录项失败 {}: {}", path.display(), error))?;
        let entry_path = entry.path();
        if is_protected_key(&path_key(&entry_path), protected) {
            continue;
        }
        let metadata = fs::symlink_metadata(&entry_path)
            .map_err(|error| format!("读取残留存储项失败 {}: {}", entry_path.display(), error))?;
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

fn clear_item(paths: &StoragePaths, protected: &[String], id: &str, errors: &mut Vec<String>) {
    match id {
        ITEM_AUDIO | ITEM_COVER | ITEM_VIDEO_FRAMES => {
            let (label, dir) = match id {
                ITEM_AUDIO => ("播放音频缓存", paths.audio_dir()),
                ITEM_COVER => ("本地音乐封面缓存", paths.cover_dir()),
                _ => ("视频歌词临时画面", paths.video_frames_dir()),
            };
            if is_protected_key(&path_key(&dir), protected) {
                errors.push(format!("{label}位于受保护的下载目录内，已跳过"));
            } else if let Some(error) = clear_path(label, &dir, protected) {
                errors.push(error);
            }
        }
        ITEM_LYRICS => {
            if let Some(error) = clear_path("歌词缓存", &paths.lyrics_file(), protected) {
                errors.push(error);
            }
        }
        ITEM_FURIGANA => {
            if let Some(error) = clear_path("假名注音词典", &paths.furigana_dir(), protected) {
                errors.push(error);
            }
        }
        ITEM_LOGIN => {
            if let Some(error) = clear_path("登录 Cookie", &paths.cookie_file(), protected) {
                errors.push(error);
            }
            for path in paths.login_store_files() {
                if let Some(error) = clear_path("登录状态", &path, protected) {
                    errors.push(error);
                }
            }
        }
        _ => {}
    }
}

pub fn info(app: &AppHandle) -> Result<StorageInfo, String> {
    let _guard = STORAGE_OPERATION_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let paths = StoragePaths::from_app(app)?;
    let protected = protected_paths(app)?;
    info_for_paths(&paths, &protected)
}

pub fn clear(app: &AppHandle, items: &[String]) -> Result<StorageClearResult, String> {
    let _guard = STORAGE_OPERATION_LOCK
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let paths = StoragePaths::from_app(app)?;
    let protected = protected_paths(app)?;
    let before = info_for_paths(&paths, &protected)?;
    let mut errors = Vec::new();
    let mut seen = HashSet::new();

    for raw in items {
        let id = raw.trim();
        if id.is_empty() || !seen.insert(id.to_string()) {
            continue;
        }
        if !STORAGE_ITEM_IDS.contains(&id) {
            errors.push(format!("未知的清理项: {}", id));
            continue;
        }
        match id {
            ITEM_FURIGANA => {
                // 词典文件在 Windows 上被已加载的分词器占用，先释放内存中的词典再删除文件。
                crate::services::furigana::release();
            }
            ITEM_LOGIN => crate::services::bili::clear_cookie_jar(),
            _ => {}
        }
        clear_item(&paths, &protected, id, &mut errors);
    }

    let info = info_for_paths(&paths, &protected)?;
    Ok(StorageClearResult {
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

    fn test_paths(root: &Path) -> StoragePaths {
        StoragePaths {
            data_dir: root.join("data"),
            cache_dir: root.join("cache"),
        }
    }

    fn item_bytes(info: &StorageInfo, id: &str) -> u64 {
        info.items
            .iter()
            .find(|item| item.id == id)
            .map(|item| item.bytes)
            .unwrap()
    }

    const LYRICS_CACHE_BYTES: &[u8] =
        br#"{"auto":{"lyrics":"abc","externalSource":"netease"}}"#;
    const COOKIE_BYTES: &[u8] = b"cookies!!";
    const LOGIN_STORE_BYTES: [&[u8]; 3] = [b"login-state", b"bbp-state", b"kugou-state"];

    fn seed_all(paths: &StoragePaths) {
        write_file(&paths.lyrics_file(), LYRICS_CACHE_BYTES);
        write_file(&paths.furigana_dir().join("root.bin"), b"root");
        write_file(&paths.furigana_dir().join("lindera-ipadic/a.bin"), b"aaaaaa");
        write_file(&paths.audio_dir().join("BV1-1.m4s"), b"0123456789");
        write_file(&paths.cover_dir().join("cover.jpg"), b"12345678");
        write_file(&paths.video_frames_dir().join("frame.jpg"), b"frame");
        write_file(&paths.cookie_file(), COOKIE_BYTES);
        write_file(&paths.store_dir().join(LOGIN_STORE_FILES[0]), LOGIN_STORE_BYTES[0]);
        write_file(&paths.store_dir().join(LOGIN_STORE_FILES[1]), LOGIN_STORE_BYTES[1]);
        write_file(&paths.store_dir().join(LOGIN_STORE_FILES[2]), LOGIN_STORE_BYTES[2]);
        write_file(&paths.store_dir().join("app-settings.json"), b"settings....");
        write_file(&paths.store_dir().join("other.json"), b"other-cache");
    }

    #[test]
    fn info_reports_each_storage_category_and_total() {
        let root = temp_root();
        let paths = test_paths(&root);
        seed_all(&paths);

        let info = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(item_bytes(&info, ITEM_AUDIO), 10);
        assert_eq!(item_bytes(&info, ITEM_COVER), 8);
        assert_eq!(item_bytes(&info, ITEM_VIDEO_FRAMES), 5);
        assert_eq!(item_bytes(&info, ITEM_LYRICS), LYRICS_CACHE_BYTES.len() as u64);
        assert_eq!(item_bytes(&info, ITEM_FURIGANA), 10);
        let login_bytes = COOKIE_BYTES.len() as u64
            + LOGIN_STORE_BYTES
                .iter()
                .map(|bytes| bytes.len() as u64)
                .sum::<u64>();
        assert_eq!(item_bytes(&info, ITEM_LOGIN), login_bytes);
        assert_eq!(
            info.total_bytes,
            info.items.iter().map(|item| item.bytes).sum::<u64>()
        );
        assert_eq!(info.items.len(), STORAGE_ITEM_IDS.len());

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
    fn path_key_strips_windows_verbatim_prefix_and_handles_roots() {
        assert_eq!(strip_verbatim_prefix(r"\\?\C:\Users\test"), r"C:\Users\test");
        assert_eq!(strip_verbatim_prefix(r"\\?\UNC\server\share"), r"\\server\share");
        assert!(is_same_or_descendant("/", "/"));
        assert!(is_same_or_descendant("/a/b", "/"));
        assert!(is_same_or_descendant("c:/cache/a", "c:/cache"));
        assert!(!is_same_or_descendant("c:/cache-other", "c:/cache"));
    }

    #[test]
    fn clear_only_removes_selected_items() {
        let root = temp_root();
        let paths = test_paths(&root);
        seed_all(&paths);

        let mut errors = Vec::new();
        clear_item(&paths, &[], ITEM_AUDIO, &mut errors);
        clear_item(&paths, &[], ITEM_COVER, &mut errors);
        assert!(errors.is_empty());

        let cleared = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(item_bytes(&cleared, ITEM_AUDIO), 0);
        assert_eq!(item_bytes(&cleared, ITEM_COVER), 0);
        assert!(cleared.items.iter().any(|item| item.id == ITEM_LYRICS && item.bytes > 0));
        assert!(cleared.items.iter().any(|item| item.id == ITEM_FURIGANA && item.bytes > 0));
        assert!(cleared.items.iter().any(|item| item.id == ITEM_LOGIN && item.bytes > 0));
        assert!(paths.lyrics_file().is_file());
        assert!(paths.cookie_file().is_file());
        assert!(paths.store_dir().join("app-settings.json").is_file());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn clear_lyrics_furigana_and_video_frames_keep_settings_and_other_stores() {
        let root = temp_root();
        let paths = test_paths(&root);
        seed_all(&paths);

        let mut errors = Vec::new();
        clear_item(&paths, &[], ITEM_LYRICS, &mut errors);
        clear_item(&paths, &[], ITEM_FURIGANA, &mut errors);
        clear_item(&paths, &[], ITEM_VIDEO_FRAMES, &mut errors);
        assert!(errors.is_empty());

        let cleared = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(item_bytes(&cleared, ITEM_LYRICS), 0);
        assert_eq!(item_bytes(&cleared, ITEM_FURIGANA), 0);
        assert_eq!(item_bytes(&cleared, ITEM_VIDEO_FRAMES), 0);
        assert!(!paths.lyrics_file().exists());
        assert!(!paths.furigana_dir().exists());
        assert!(paths.store_dir().join("app-settings.json").is_file());
        assert!(paths.store_dir().join("other.json").is_file());
        assert!(paths.audio_dir().join("BV1-1.m4s").is_file());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn clear_login_removes_cookies_and_account_stores_only() {
        let root = temp_root();
        let paths = test_paths(&root);
        seed_all(&paths);

        let mut errors = Vec::new();
        clear_item(&paths, &[], ITEM_LOGIN, &mut errors);
        assert!(errors.is_empty());

        let cleared = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(item_bytes(&cleared, ITEM_LOGIN), 0);
        assert!(!paths.cookie_file().exists());
        assert!(!paths.store_dir().join("user-login-info.json").exists());
        assert!(!paths.store_dir().join("bbp-account.json").exists());
        assert!(!paths.store_dir().join("kugou-account.json").exists());
        assert!(paths.store_dir().join("app-settings.json").is_file());
        assert!(paths.lyrics_file().is_file());

        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn missing_items_are_reported_as_zero_and_clear_is_idempotent() {
        let root = temp_root();
        let paths = test_paths(&root);
        let info = info_for_paths(&paths, &[]).unwrap();
        assert_eq!(info.total_bytes, 0);
        assert!(info.items.iter().all(|item| item.bytes == 0));
        for id in STORAGE_ITEM_IDS {
            let mut errors = Vec::new();
            clear_item(&paths, &[], id, &mut errors);
            assert!(errors.is_empty(), "{id} clear should be idempotent");
        }
        fs::remove_dir_all(&root).unwrap();
    }
}
