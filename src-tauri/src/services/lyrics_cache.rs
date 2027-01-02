//! 歌词缓存按条目分片落盘：每条歌词一个文件，避免整库 JSON 读写；写入时按最近使用淘汰。
//! 手动采用的条目（`externalSource` 为 `user`）放入 `user/` 子目录，不参与淘汰。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};
use serde_json::Value;
use tauri::AppHandle;

use crate::services::paths;
use crate::services::storage::write_atomic;

const DIRECTORY: &str = "lyrics-cache";
const WHOLE_FILE: &str = "lyrics-cache.json";
const USER_DIR: &str = "user";
/// 自动缓存条目上限；超过后把最久未写入的条目淘汰掉。
const MAX_ENTRIES: usize = 500;
const EVICT_DOWN_TO: usize = 400;

static MIGRATION_LOCK: Mutex<()> = Mutex::new(());
/// 迁移完成后置位，避免每次读写都重复加锁并尝试读取旧整库文件。
static MIGRATED: AtomicBool = AtomicBool::new(false);

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = paths::data_dir(app)?.join("store");
    fs::create_dir_all(&dir).map_err(|error| format!("创建存储目录失败: {:?}", error))?;
    Ok(dir)
}

fn entry_file(dir: &Path, key: &str) -> PathBuf {
    let digest = Md5::digest(key.as_bytes());
    let mut name = String::with_capacity(digest.len() * 2 + 5);
    for byte in digest {
        name.push_str(&format!("{byte:02x}"));
    }
    name.push_str(".json");
    dir.join(name)
}

fn is_user_entry(value: &Value) -> bool {
    value.get("externalSource").and_then(Value::as_str) == Some("user")
}

fn read_entry(file: &Path) -> Option<Value> {
    let data = fs::read(file).ok()?;
    serde_json::from_slice(&data).ok()
}

/// 读取后刷新 mtime，让淘汰顺序反映最近使用。
fn touch(file: &Path) {
    let Ok(handle) = fs::OpenOptions::new().write(true).open(file) else {
        return;
    };
    let _ = handle.set_modified(SystemTime::now());
}

fn auto_dir(base: &Path) -> PathBuf {
    base.join(DIRECTORY)
}

fn user_dir(base: &Path) -> PathBuf {
    auto_dir(base).join(USER_DIR)
}

fn list_auto_entries(dir: &Path) -> Result<Vec<(SystemTime, PathBuf)>, String> {
    let entries = fs::read_dir(dir)
        .map_err(|error| format!("读取歌词缓存目录失败: {:?}", error))?;
    let mut items = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let metadata = match entry.file_type() {
            Ok(kind) if kind.is_file() => match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => continue,
            },
            _ => continue,
        };
        let mtime = metadata.modified().unwrap_or(UNIX_EPOCH);
        items.push((mtime, path));
    }
    Ok(items)
}

/// 超过上限时按 mtime 从旧到新淘汰自动缓存条目；`keep` 指向刚写入的文件，即使时间戳相同也保留。
fn evict_auto(dir: &Path, keep: Option<&Path>) -> Result<(), String> {
    evict_auto_below(dir, keep, MAX_ENTRIES, EVICT_DOWN_TO)
}

/// 条目数超过 `trigger` 时淘汰到 `down_to`；迁移场景大量 mtime 相同时顺序退化为目录序。
fn evict_auto_below(dir: &Path, keep: Option<&Path>, trigger: usize, down_to: usize) -> Result<(), String> {
    let items = list_auto_entries(dir)?;
    if items.len() <= trigger {
        return Ok(());
    }
    let mut items = items;
    items.sort_by_key(|(mtime, _)| *mtime);
    let mut remaining = items.len();
    for (_, path) in items.iter() {
        if remaining <= down_to {
            break;
        }
        if keep.map(|keep| path == keep).unwrap_or(false) {
            continue;
        }
        let _ = fs::remove_file(path);
        remaining -= 1;
    }
    Ok(())
}

fn write_entry(base: &Path, key: &str, value: &Value, evict: bool) -> Result<(), String> {
    if !value.is_object() {
        return Err(String::from("歌词缓存条目必须是对象"));
    }
    let dir = auto_dir(base);
    fs::create_dir_all(&dir).map_err(|error| format!("创建歌词缓存目录失败: {:?}", error))?;
    let user = is_user_entry(value);
    let target_dir = if user {
        let user = user_dir(base);
        fs::create_dir_all(&user).map_err(|error| format!("创建手动歌词目录失败: {:?}", error))?;
        user
    } else {
        dir.clone()
    };
    let data = serde_json::to_vec(value).map_err(|error| format!("序列化歌词缓存失败: {:?}", error))?;
    let target = entry_file(&target_dir, key);
    write_atomic(&target, &data)?;
    // 条目不会在自动区和手动区之间来回移动：写新位置后清掉另一个位置的旧文件
    let other = if user { entry_file(&dir, key) } else { entry_file(&user_dir(base), key) };
    let _ = fs::remove_file(other);
    if evict && !user {
        evict_auto(&dir, Some(&target))?;
    }
    Ok(())
}

fn get_at(base: &Path, key: &str) -> Result<Option<Value>, String> {
    if key.is_empty() {
        return Ok(None);
    }
    for dir in [user_dir(base), auto_dir(base)] {
        let file = entry_file(&dir, key);
        if let Some(value) = read_entry(&file) {
            touch(&file);
            return Ok(Some(value));
        }
    }
    Ok(None)
}

fn set_at(base: &Path, key: &str, value: &Value) -> Result<(), String> {
    if key.is_empty() {
        return Err(String::from("无效的歌词缓存键"));
    }
    write_entry(base, key, value, true)
}

/// 把旧版整库 `lyrics-cache.json` 拆成单条文件；写完再删除整库文件。
fn migrate_all(base: &Path, whole: &Value) -> Result<(), String> {
    let Some(entries) = whole.as_object() else {
        return Ok(());
    };
    for (key, value) in entries {
        if value.is_object() {
            // 迁移阶段跳过逐条淘汰，避免每条写入都触发一次全目录扫描（旧库越大迁移越慢）。
            write_entry(base, key, value, false)?;
        }
    }
    // 迁移完成后统一收口一次容量：超过 2 倍上限才截到 2 倍上限。
    // 旧整库的键序不代表使用时间（serde_json 未开启 preserve_order），
    // 按任意顺序一刀切砍半会丢掉仍可能被使用的旧数据，这里放宽到 2 倍。
    let auto = auto_dir(base);
    let migrated = list_auto_entries(&auto).map(|items| items.len()).unwrap_or(0);
    if migrated > MAX_ENTRIES * 2 {
        let _ = evict_auto_below(&auto, None, MAX_ENTRIES * 2, MAX_ENTRIES * 2);
    }
    let _ = fs::remove_file(base.join(WHOLE_FILE));
    Ok(())
}

/// 首次访问时把旧版整库歌词缓存拆成分片文件；无旧数据时不做事。
fn ensure_migrated(app: &AppHandle, base: &Path) -> Result<(), String> {
    if MIGRATED.load(Ordering::Relaxed) {
        return Ok(());
    }
    let _guard = MIGRATION_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    if MIGRATED.load(Ordering::Relaxed) {
        return Ok(());
    }
    let whole = crate::services::storage::get(app, "lyrics-cache")
        .ok()
        .flatten();
    let result = match whole {
        Some(value) => migrate_all(base, &value),
        None => Ok(()),
    };
    // 仅在迁移成功后置位；失败时下次访问仍会重试。
    if result.is_ok() {
        MIGRATED.store(true, Ordering::Relaxed);
    }
    result
}

pub fn get(app: &AppHandle, key: &str) -> Result<Option<Value>, String> {
    let base = store_dir(app)?;
    ensure_migrated(app, &base)?;
    get_at(&base, key)
}

pub fn set(app: &AppHandle, key: &str, value: &Value) -> Result<(), String> {
    let base = store_dir(app)?;
    ensure_migrated(app, &base)?;
    set_at(&base, key, value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_base(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("biu-lyrics-cache-{}-{}", std::process::id(), tag));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn entry_roundtrip_and_overwrite() {
        let base = temp_base("roundtrip");
        let key = "BV1abc-123";
        let first = json!({ "lyrics": "lrc", "externalSource": "bilibili" });
        set_at(&base, key, &first).unwrap();
        assert_eq!(get_at(&base, key).unwrap(), Some(first.clone()));

        let second = json!({ "lyrics": "new lrc", "externalSource": "user" });
        set_at(&base, key, &second).unwrap();
        assert_eq!(get_at(&base, key).unwrap(), Some(second));
        // 手动采用后不再保留自动区旧文件
        assert!(!entry_file(&auto_dir(&base), key).exists());
        assert!(entry_file(&user_dir(&base), key).is_file());

        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn non_object_entry_is_rejected() {
        let base = temp_base("invalid");
        assert!(set_at(&base, "k", &json!("text")).is_err());
        assert_eq!(get_at(&base, "k").unwrap(), None);
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn auto_entries_are_evicted_down_to_cap() {
        let base = temp_base("evict");
        for index in 0..MAX_ENTRIES + 50 {
            set_at(&base, &format!("key-{index}"), &json!({ "lyrics": "lrc" })).unwrap();
        }
        let entries = list_auto_entries(&auto_dir(&base)).unwrap();
        assert!(entries.len() <= MAX_ENTRIES);
        // 最近写入的条目应当保留
        assert!(get_at(&base, &format!("key-{}", MAX_ENTRIES + 49)).unwrap().is_some());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn manual_entries_are_not_evicted() {
        let base = temp_base("manual-evict");
        for index in 0..MAX_ENTRIES + 50 {
            set_at(&base, &format!("key-{index}"), &json!({ "lyrics": "lrc" }))
                .unwrap();
        }
        set_at(&base, "keep-me", &json!({ "lyrics": "lrc", "externalSource": "user" }))
            .unwrap();
        for index in 0..MAX_ENTRIES + 50 {
            set_at(&base, &format!("key2-{index}"), &json!({ "lyrics": "lrc" }))
                .unwrap();
        }
        assert!(get_at(&base, "keep-me").unwrap().is_some());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn whole_file_migrates_to_per_key_files() {
        let base = temp_base("migrate");
        let whole = json!({
            "auto-key": { "lyrics": "lrc" },
            "user-key": { "lyrics": "lrc", "externalSource": "user" },
        });
        fs::write(base.join(WHOLE_FILE), serde_json::to_vec(&whole).unwrap()).unwrap();

        migrate_all(&base, &whole).unwrap();
        assert!(!base.join(WHOLE_FILE).exists());
        assert_eq!(get_at(&base, "auto-key").unwrap().unwrap()["lyrics"], json!("lrc"));
        assert!(get_at(&base, "user-key").unwrap().is_some());
        assert!(entry_file(&user_dir(&base), "user-key").is_file());
        fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn migration_of_large_library_is_capped_in_one_pass() {
        let base = temp_base("migrate-large");
        let mut whole = json!({});
        let object = whole.as_object_mut().unwrap();
        for index in 0..MAX_ENTRIES * 3 {
            object.insert(format!("key-{index}"), json!({ "lyrics": "lrc" }));
        }
        fs::write(base.join(WHOLE_FILE), serde_json::to_vec(&whole).unwrap()).unwrap();

        migrate_all(&base, &whole).unwrap();

        // 迁移只做一次统一收口：最多保留 2 倍上限，而不是每条写入都触发一次全目录淘汰
        let remaining = list_auto_entries(&auto_dir(&base)).unwrap().len();
        assert!(remaining <= MAX_ENTRIES * 2);
        assert!(!base.join(WHOLE_FILE).exists());
        fs::remove_dir_all(&base).unwrap();
    }
}
