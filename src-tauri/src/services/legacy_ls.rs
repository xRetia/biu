use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};

use fs2::FileExt;
use md5::{Digest, Md5};
use rusty_leveldb::{LdbIterator, Options, DB};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

const LEGACY_ORIGIN: &str = "file://";
const SYNC_STATE_FILE: &str = "legacy-ls-sync.json";

/// 与 Electron 版双向同步的 localStorage 键（排除登录 token 等会话密钥）。
pub const SYNC_KEYS: [&str; 7] = [
    "play-list-store",
    "play-current-time",
    "search-history",
    "favorites-cache",
    "fav-folder-items-cache",
    "bbp-playlist-cache",
    "full-screen-player-settings",
];

static SYNC_LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Default)]
pub struct SyncResult {
    pub apply: Vec<[String; 2]>,
}

#[derive(Serialize, Deserialize, Default)]
struct SyncState {
    #[serde(default)]
    keys: HashMap<String, SyncSnapshot>,
    /// 因 Electron 正在运行而尚未写回的键；`None` 表示删除该键。
    #[serde(default)]
    pending: HashMap<String, Option<String>>,
}

#[derive(Serialize, Deserialize, Default, Clone, PartialEq, Eq)]
struct SyncSnapshot {
    electron: String,
    tauri: String,
}

enum SyncAction {
    Import,
    Push,
    Done,
}

/// 解码 Chromium localStorage 的字符串编码：0x00 为 UTF-16LE，0x01 为 Latin-1。
fn decode_string(bytes: &[u8]) -> Option<String> {
    let (tag, rest) = bytes.split_first()?;
    match *tag {
        0 => {
            if rest.len() % 2 != 0 {
                return None;
            }
            let (units, _) = rest.as_chunks::<2>();
            let units: Vec<u16> = units
                .iter()
                .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                .collect();
            String::from_utf16(&units).ok()
        }
        1 => Some(rest.iter().map(|&byte| byte as char).collect()),
        _ => None,
    }
}

/// 按 Chromium localStorage 的编码规则写出字符串。
fn encode_string(text: &str) -> Vec<u8> {
    if text.chars().all(|ch| (ch as u32) <= 0xFF) {
        let mut out = Vec::with_capacity(text.len() + 1);
        out.push(1);
        for ch in text.chars() {
            out.push(ch as u8);
        }
        out
    } else {
        let mut out = Vec::with_capacity(text.len() * 2 + 1);
        out.push(0);
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }
}

/// 解析本地存储条目 key：`_` + origin + `\0` + 编码字符串。
fn decode_entry_key(bytes: &[u8]) -> Option<(&str, String)> {
    let rest = bytes.strip_prefix(b"_")?;
    let separator = rest.iter().position(|&byte| byte == 0)?;
    let origin = std::str::from_utf8(&rest[..separator]).ok()?;
    let name = decode_string(&rest[separator + 1..])?;
    Some((origin, name))
}

fn encode_entry_key(name: &str) -> Vec<u8> {
    let mut key = Vec::with_capacity(16 + name.len() * 2);
    key.extend_from_slice(b"_");
    key.extend_from_slice(LEGACY_ORIGIN.as_bytes());
    key.push(0);
    key.extend_from_slice(&encode_string(name));
    key
}

fn hash_text(text: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn legacy_leveldb_dir() -> Option<PathBuf> {
    for root in crate::services::storage::legacy_roots() {
        let dir = root.join("Local Storage").join("leveldb");
        if dir.join("CURRENT").is_file() {
            return Some(dir);
        }
    }
    None
}

/// Electron 正在运行时 Chromium 会持有 LevelDB 的 LOCK 文件，此时不能写回。
pub fn electron_running() -> bool {
    let Some(dir) = legacy_leveldb_dir() else {
        return false;
    };
    let Ok(file) = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(dir.join("LOCK"))
    else {
        return false;
    };
    match file.try_lock_exclusive() {
        Ok(()) => {
            let _ = file.unlock();
            false
        }
        Err(_) => true,
    }
}

fn webview_leveldb_dir(app: &AppHandle) -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA")?;
        let identifier = app.config().identifier.clone();
        let dir = PathBuf::from(base)
            .join(identifier)
            .join("EBWebView")
            .join("Default")
            .join("Local Storage")
            .join("leveldb");
        if dir.join("CURRENT").is_file() {
            return Some(dir);
        }
        None
    }
    #[cfg(not(windows))]
    {
        let _ = app;
        None
    }
}

fn latest_mtime_ms(dir: &Path) -> u64 {
    let mut latest = 0u64;
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                continue;
            }
            if entry.file_name() == "LOCK" {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if let Ok(modified) = meta.modified() {
                    if let Ok(duration) = modified.duration_since(UNIX_EPOCH) {
                        latest = latest.max(duration.as_millis() as u64);
                    }
                }
            }
        }
    }
    latest
}

fn copy_leveldb(source: &Path, target: &Path) -> bool {
    let _ = fs::remove_dir_all(target);
    if fs::create_dir_all(target).is_err() {
        return false;
    }
    let Ok(entries) = fs::read_dir(source) else {
        return false;
    };
    let mut copied = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == "LOCK" {
            continue;
        }
        if !entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
            continue;
        }
        if fs::copy(entry.path(), target.join(name)).is_ok() {
            copied = true;
        }
    }
    copied
}

fn read_entries_from_dir(dir: &Path) -> Option<Vec<[String; 2]>> {
    let options = Options {
        create_if_missing: false,
        ..Default::default()
    };
    let mut db = DB::open(dir, options).ok()?;
    let mut iter = db.new_iter().ok()?;
    let mut entries = Vec::new();
    while let Some((key, value)) = iter.next() {
        let Some((origin, name)) = decode_entry_key(&key) else {
            continue;
        };
        if origin != LEGACY_ORIGIN || name.is_empty() {
            continue;
        }
        if let Some(text) = decode_string(&value) {
            entries.push([name, text]);
        }
    }
    Some(entries)
}

fn read_electron_entries(app_data: &Path) -> Option<HashMap<String, String>> {
    let source = legacy_leveldb_dir()?;
    let copy_dir = app_data.join("legacy-ls-copy");
    // Electron 运行中时文件可能正被重写，复制出来的副本偶尔不完整，重试几次。
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(80));
        }
        if !copy_leveldb(&source, &copy_dir) {
            let _ = fs::remove_dir_all(&copy_dir);
            continue;
        }
        let entries = read_entries_from_dir(&copy_dir);
        let _ = fs::remove_dir_all(&copy_dir);
        let Some(entries) = entries else {
            continue;
        };
        let mut map = HashMap::new();
        for [key, value] in entries {
            if SYNC_KEYS.contains(&key.as_str()) {
                map.insert(key, value);
            }
        }
        return Some(map);
    }
    None
}

fn restore_dir(backup: &Path, target: &Path) {
    if let Ok(entries) = fs::read_dir(target) {
        for entry in entries.flatten() {
            if entry.file_name() == "LOCK" {
                continue;
            }
            if entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    if let Ok(entries) = fs::read_dir(backup) {
        for entry in entries.flatten() {
            if entry.file_name() == "LOCK" {
                continue;
            }
            if entry.file_type().map(|kind| kind.is_file()).unwrap_or(false) {
                let _ = fs::copy(entry.path(), target.join(entry.file_name()));
            }
        }
    }
}

fn is_lock_error(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("lock")
}

/// 写回 Electron 的 LevelDB。`value` 为 `None` 表示从 Electron 删除该键。
fn write_electron_entries(app_data: &Path, updates: &[(String, Option<String>)]) -> Result<(), String> {
    if updates.is_empty() {
        return Ok(());
    }
    if electron_running() {
        return Err(String::from("electron-running"));
    }

    let source = legacy_leveldb_dir().ok_or_else(|| String::from("未找到 Electron 数据目录"))?;
    let options = Options {
        create_if_missing: false,
        ..Default::default()
    };
    // DB::open 会抢占 LevelDB 的 LOCK 文件；Electron 正在运行时打开失败，稍后重试。
    let mut db = match DB::open(&source, options) {
        Ok(db) => db,
        Err(error) => {
            let text = format!("{error:?}");
            if is_lock_error(&text) {
                return Err(String::from("electron-running"));
            }
            return Err(format!("打开 Electron 存储失败: {text}"));
        }
    };

    let backup = app_data.join("legacy-ls-backup");
    let _ = fs::remove_dir_all(&backup);
    if !copy_leveldb(&source, &backup) {
        let _ = db.close();
        return Err(String::from("备份 Electron 存储失败"));
    }

    let outcome = (|| -> Result<(), String> {
        for (name, value) in updates {
            let key = encode_entry_key(name);
            match value {
                Some(text) => db
                    .put(&key, &encode_string(text))
                    .map_err(|error| format!("写入 Electron 存储失败: {error:?}"))?,
                None => db
                    .delete(&key)
                    .map_err(|error| format!("删除 Electron 存储失败: {error:?}"))?,
            }
        }
        db.flush()
            .map_err(|error| format!("刷新 Electron 存储失败: {error:?}"))?;
        Ok(())
    })();
    let _ = db.close();

    if outcome.is_err() {
        restore_dir(&backup, &source);
    }
    outcome
}

fn decide_action(
    previous: Option<&SyncSnapshot>,
    electron: Option<&String>,
    tauri: Option<&String>,
    electron_hash: &str,
    tauri_hash: &str,
    electron_is_newer: bool,
) -> SyncAction {
    match previous {
        None => {
            if electron.is_none() {
                if tauri.is_some() {
                    SyncAction::Push
                } else {
                    SyncAction::Done
                }
            } else if tauri.is_none() {
                SyncAction::Import
            } else if electron_hash == tauri_hash {
                SyncAction::Done
            } else if electron_is_newer {
                SyncAction::Import
            } else {
                SyncAction::Push
            }
        }
        Some(previous) => {
            let electron_changed = previous.electron != electron_hash;
            let tauri_changed = previous.tauri != tauri_hash;
            if !electron_changed && !tauri_changed {
                SyncAction::Done
            } else if electron_changed && !tauri_changed {
                if electron.is_none() {
                    if tauri.is_some() {
                        SyncAction::Push
                    } else {
                        SyncAction::Done
                    }
                } else {
                    SyncAction::Import
                }
            } else if !electron_changed && tauri_changed {
                if tauri.is_some() {
                    SyncAction::Push
                } else {
                    SyncAction::Done
                }
            } else if electron_hash == tauri_hash {
                SyncAction::Done
            } else if electron_is_newer {
                SyncAction::Import
            } else {
                SyncAction::Push
            }
        }
    }
}

fn update_snapshot_after_push(snapshots: &mut HashMap<String, SyncSnapshot>, key: &str, value: Option<&str>) {
    match value {
        Some(text) => {
            let hash = hash_text(text);
            snapshots.insert(
                String::from(key),
                SyncSnapshot {
                    electron: hash.clone(),
                    tauri: hash,
                },
            );
        }
        None => {
            snapshots.remove(key);
        }
    }
}

struct PendingFlush<'a> {
    app_data: &'a Path,
    state: &'a mut SyncState,
}

impl PendingFlush<'_> {
    /// 把 `pending` 中待写回的键写到 Electron；Electron 仍在运行则保留到下次。
    fn run(&mut self) -> bool {
        if self.state.pending.is_empty() {
            return false;
        }
        if electron_running() {
            return false;
        }
        let updates: Vec<(String, Option<String>)> = self
            .state
            .pending
            .iter()
            .map(|(key, value)| (key.clone(), value.clone()))
            .collect();
        match write_electron_entries(self.app_data, &updates) {
            Ok(()) => {
                for (key, value) in &updates {
                    update_snapshot_after_push(&mut self.state.keys, key, value.as_deref());
                }
                self.state.pending.clear();
                true
            }
            Err(error) => {
                if error != "electron-running" {
                    crate::backend_log!("WARN", "[legacy-ls] 重试写回 Electron localStorage 失败: {error}");
                }
                false
            }
        }
    }
}

fn load_state(app_data: &Path) -> (SyncState, PathBuf) {
    let state_path = app_data.join(SYNC_STATE_FILE);
    let state = fs::read_to_string(&state_path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    (state, state_path)
}

fn save_state(state_path: &Path, state: &SyncState) {
    if let Ok(text) = serde_json::to_string(state) {
        let _ = fs::write(state_path, text);
    }
}

/// 后台定期尝试把待写回的键刷进 Electron（用于「Tauri 运行中、Electron 后来才退出」的场景）。
pub fn flush_pending(app: &AppHandle) {
    let _guard = match SYNC_LOCK.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    let Ok(app_data) = crate::services::paths::data_dir(app) else {
        return;
    };
    let (mut state, state_path) = load_state(&app_data);
    if state.pending.is_empty() {
        return;
    }
    let mut flush = PendingFlush {
        app_data: &app_data,
        state: &mut state,
    };
    if flush.run() {
        save_state(&state_path, &state);
    }
}

/// 启动后台线程，轮询待写回的 localStorage 与 app-settings。
pub fn start_sync_watcher(app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(Duration::from_secs(3));
        flush_pending(&app);
        crate::services::storage::flush_pending_app_settings(&app);
    });
}

/// 与旧 Electron 版（`file://` 源的 localStorage）同步指定键：
/// - `allow_apply = true`（启动时）：双向合并，返回需要写入当前 WebView 的条目；
/// - `allow_apply = false`（运行期）：只把 Tauri 侧改动写回 Electron，不打断当前会话。
pub fn sync_entries(
    app: &AppHandle,
    tauri_entries: Vec<[String; 2]>,
    local_updated_at: Option<u64>,
    allow_apply: bool,
) -> SyncResult {
    let _guard = match SYNC_LOCK.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    let mut result = SyncResult::default();
    let Ok(app_data) = crate::services::paths::data_dir(app) else {
        return result;
    };
    let electron_dir = match legacy_leveldb_dir() {
        Some(dir) => dir,
        None => return result,
    };
    let Some(mut electron_map) = read_electron_entries(&app_data) else {
        return result;
    };

    let mut tauri_map: HashMap<String, String> = HashMap::new();
    for [key, value] in tauri_entries {
        if SYNC_KEYS.contains(&key.as_str()) {
            tauri_map.insert(key, value);
        }
    }

    let (mut state, state_path) = load_state(&app_data);

    // 先把之前因 Electron 运行而积压的改动按 Tauri 最新值刷新并尝试写回。
    if !state.pending.is_empty() {
        let pending_keys: Vec<String> = state.pending.keys().cloned().collect();
        for key in pending_keys {
            state.pending.insert(key.clone(), tauri_map.get(&key).cloned());
        }
        let flushed = {
            let mut flush = PendingFlush {
                app_data: &app_data,
                state: &mut state,
            };
            flush.run()
        };
        if flushed {
            if let Some(map) = read_electron_entries(&app_data) {
                electron_map = map;
            }
        }
    }

    let mut snapshots = state.keys.clone();
    let mut pushes: Vec<(String, Option<String>)> = Vec::new();

    let electron_mtime = latest_mtime_ms(&electron_dir);
    let webview_mtime = webview_leveldb_dir(app)
        .map(|dir| latest_mtime_ms(&dir))
        .unwrap_or(0);
    let tauri_time = webview_mtime.max(local_updated_at.unwrap_or(0));
    let electron_is_newer = electron_mtime > tauri_time;

    for key in SYNC_KEYS {
        let electron_value = electron_map.get(key);
        let tauri_value = tauri_map.get(key);
        if electron_value.is_none() && tauri_value.is_none() {
            snapshots.remove(key);
            state.pending.remove(key);
            continue;
        }
        let electron_hash = electron_value.map(|value| hash_text(value)).unwrap_or_default();
        let tauri_hash = tauri_value.map(|value| hash_text(value)).unwrap_or_default();
        let action = decide_action(
            state.keys.get(key),
            electron_value,
            tauri_value,
            &electron_hash,
            &tauri_hash,
            electron_is_newer,
        );
        match action {
            SyncAction::Import => {
                if allow_apply {
                    if let Some(value) = electron_value {
                        result.apply.push([String::from(key), value.clone()]);
                        snapshots.insert(
                            String::from(key),
                            SyncSnapshot {
                                electron: electron_hash.clone(),
                                tauri: electron_hash,
                            },
                        );
                        state.pending.remove(key);
                    }
                }
            }
            SyncAction::Push => {
                pushes.push((String::from(key), tauri_value.cloned()));
            }
            SyncAction::Done => {
                if !electron_hash.is_empty() && electron_hash == tauri_hash {
                    snapshots.insert(
                        String::from(key),
                        SyncSnapshot {
                            electron: electron_hash.clone(),
                            tauri: tauri_hash,
                        },
                    );
                    state.pending.remove(key);
                }
            }
        }
    }

    if !pushes.is_empty() {
        match write_electron_entries(&app_data, &pushes) {
            Ok(()) => {
                for (key, value) in &pushes {
                    update_snapshot_after_push(&mut snapshots, key, value.as_deref());
                    state.pending.remove(key);
                }
            }
            Err(error) => {
                // Electron 正在运行（或暂时写不进去）：记下来，等它退出后由 watcher 补写。
                for (key, value) in &pushes {
                    state.pending.insert(key.clone(), value.clone());
                }
                if error != "electron-running" {
                    crate::backend_log!("WARN", "[legacy-ls] 写回 Electron localStorage 失败: {error}");
                }
            }
        }
    }

    state.keys = snapshots;
    save_state(&state_path, &state);
    result
}
