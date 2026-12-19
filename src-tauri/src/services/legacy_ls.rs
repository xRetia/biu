use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use rusty_leveldb::{LdbIterator, Options, DB};
use tauri::{AppHandle, Manager};

const MARKER_FILE: &str = "legacy-localstorage-migrated";
const LEGACY_ORIGIN: &str = "file://";

static MIGRATE_LOCK: Mutex<()> = Mutex::new(());

/// 解码 Chromium localStorage 的字符串编码：0x00 为 UTF-16LE，0x01 为 Latin-1。
fn decode_string(bytes: &[u8]) -> Option<String> {
    let (tag, rest) = bytes.split_first()?;
    match *tag {
        0 => {
            if rest.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = rest
                .chunks_exact(2)
                .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
                .collect();
            String::from_utf16(&units).ok()
        }
        1 => Some(rest.iter().map(|&byte| byte as char).collect()),
        _ => None,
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

fn legacy_leveldb_dir() -> Option<PathBuf> {
    for root in crate::services::storage::legacy_roots() {
        let dir = root.join("Local Storage").join("leveldb");
        if dir.join("CURRENT").is_file() {
            return Some(dir);
        }
    }
    None
}

fn copy_leveldb(source: &PathBuf, target: &PathBuf) -> bool {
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

fn read_entries_from_dir(dir: &PathBuf) -> Option<Vec<[String; 2]>> {
    let mut options = Options::default();
    options.create_if_missing = false;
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

/// 首次启动时读取旧 Electron 版（`file://` 源）的 localStorage 并返回给前端写入。
/// 迁移完成后写标记文件，只执行一次；解析失败时不写标记，下次启动重试。
pub fn read_legacy_entries(app: &AppHandle) -> Vec<[String; 2]> {
    let _guard = match MIGRATE_LOCK.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    };
    let Ok(app_data) = app.path().app_data_dir() else {
        return Vec::new();
    };
    let marker = app_data.join(MARKER_FILE);
    if marker.exists() {
        return Vec::new();
    }

    let Some(source) = legacy_leveldb_dir() else {
        let _ = fs::write(&marker, b"1");
        return Vec::new();
    };

    let copy_dir = app_data.join("legacy-ls-copy");
    if !copy_leveldb(&source, &copy_dir) {
        eprintln!("[legacy-ls] copy legacy local storage failed");
        let _ = fs::remove_dir_all(&copy_dir);
        return Vec::new();
    }
    let entries = match read_entries_from_dir(&copy_dir) {
        Some(entries) => entries,
        None => {
            eprintln!("[legacy-ls] open legacy leveldb failed");
            let _ = fs::remove_dir_all(&copy_dir);
            return Vec::new();
        }
    };
    let _ = fs::remove_dir_all(&copy_dir);
    let _ = fs::write(&marker, b"1");
    eprintln!("[legacy-ls] migrated {} entries", entries.len());
    entries
}
