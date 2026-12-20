use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha512;
use tauri::{AppHandle, Manager};

type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

const APP_SETTINGS_NAME: &str = "app-settings";
const APP_SETTINGS_SYNC_FILE: &str = "app-settings-sync.json";

#[derive(Serialize, Deserialize, Default)]
struct AppSettingsSyncState {
    #[serde(default)]
    electron: String,
    #[serde(default)]
    tauri: String,
    /// Electron 运行期间 Tauri 改过的设置，等 Electron 退出后再补写一次。
    #[serde(default)]
    pending: Option<Value>,
}

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("路径错误: {:?}", error))?
        .join("store");
    fs::create_dir_all(&dir).map_err(|error| format!("创建存储目录失败: {:?}", error))?;
    Ok(dir)
}

fn safe_store_name(name: &str) -> String {
    name.chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

fn store_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    Ok(store_dir(app)?.join(format!("{}.json", safe_store_name(name))))
}

pub fn legacy_roots() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(appdata) = std::env::var("APPDATA") {
        for name in ["Biu", "biu", "biu-dev"] {
            roots.push(PathBuf::from(&appdata).join(name));
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        for name in ["Biu", "biu"] {
            roots.push(
                PathBuf::from(&home)
                    .join("Library/Application Support")
                    .join(name),
            );
            roots.push(PathBuf::from(&home).join(".config").join(name));
        }
        roots.push(PathBuf::from(&home).join(".config/biu-dev"));
    }
    roots
}

fn decrypt_conf(data: &[u8], key: &str) -> Option<Vec<u8>> {
    if data.len() <= 17 || data[16] != b':' {
        return None;
    }
    let iv = &data[..16];
    let salt = String::from_utf8_lossy(iv);
    let mut derived = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha512>(key.as_bytes(), salt.as_bytes(), 10_000, &mut derived);
    let cipher = Aes256CbcDec::new_from_slices(&derived, iv).ok()?;
    let mut buffer = data[17..].to_vec();
    let plain = cipher.decrypt_padded_mut::<Pkcs7>(&mut buffer).ok()?;
    Some(plain.to_vec())
}

fn parse_store_bytes(data: &[u8], name: &str) -> Option<Value> {
    if let Ok(text) = std::str::from_utf8(data) {
        if let Ok(value) = serde_json::from_str::<Value>(text) {
            return Some(value);
        }
    }
    let plain = decrypt_conf(data, name)?;
    serde_json::from_slice::<Value>(&plain).ok()
}

fn read_legacy(name: &str) -> Option<Value> {
    let file_name = format!("{}.json", name);
    for root in legacy_roots() {
        let file = root.join(&file_name);
        if !file.exists() {
            continue;
        }
        if let Ok(data) = std::fs::read(&file) {
            if let Some(value) = parse_store_bytes(&data, name) {
                return Some(value);
            }
        }
    }
    None
}

fn read_store_file(file: &Path) -> Result<Option<Value>, String> {
    if !file.exists() {
        return Ok(None);
    }
    let text = fs::read_to_string(file).map_err(|error| format!("读取存储失败: {:?}", error))?;
    if text.trim().is_empty() {
        return Ok(None);
    }
    let value = serde_json::from_str(&text).map_err(|error| format!("解析存储失败: {:?}", error))?;
    Ok(Some(value))
}

fn write_store_file(file: &Path, value: &Value) -> Result<(), String> {
    let text =
        serde_json::to_string_pretty(value).map_err(|error| format!("序列化失败: {:?}", error))?;
    fs::write(file, text).map_err(|error| format!("写入存储失败: {:?}", error))
}

fn hash_value(value: &Value) -> String {
    let text = serde_json::to_string(value).unwrap_or_default();
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    let digest = hasher.finalize();
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn settings_of(value: &Value) -> Value {
    value.get("appSettings").cloned().unwrap_or(Value::Null)
}

fn legacy_app_settings_path() -> Option<PathBuf> {
    legacy_roots()
        .into_iter()
        .map(|root| root.join("app-settings.json"))
        .find(|path| path.is_file())
}

fn file_mtime_ms(path: &Path) -> u64 {
    fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

fn sync_state_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("路径错误: {:?}", error))?;
    let _ = fs::create_dir_all(&dir);
    Ok(dir.join(APP_SETTINGS_SYNC_FILE))
}

fn load_settings_sync(app: &AppHandle) -> AppSettingsSyncState {
    sync_state_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

fn save_settings_sync(app: &AppHandle, state: &AppSettingsSyncState) {
    if let Ok(path) = sync_state_path(app) {
        if let Ok(text) = serde_json::to_string(state) {
            let _ = fs::write(path, text);
        }
    }
}

fn merge_app_settings(own: &Value, legacy: &Value) -> Value {
    let mut merged = own.clone();
    if let (Some(own_settings), Some(legacy_settings)) = (
        merged.get_mut("appSettings").and_then(Value::as_object_mut),
        legacy.get("appSettings").and_then(Value::as_object),
    ) {
        for (key, value) in legacy_settings {
            own_settings.insert(key.clone(), value.clone());
        }
    }
    merged
}

fn push_app_settings_to_legacy(legacy_path: &Path, value: &Value) -> Result<(), String> {
    let settings = value
        .get("appSettings")
        .cloned()
        .ok_or_else(|| String::from("缺少 appSettings"))?;
    let mut legacy = fs::read_to_string(legacy_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .unwrap_or_else(|| serde_json::json!({}));
    if !legacy.is_object() {
        legacy = serde_json::json!({});
    }
    if let Some(object) = legacy.as_object_mut() {
        object.insert(String::from("appSettings"), settings);
    }
    write_store_file(legacy_path, &legacy)
}

/// Electron 退出后，把运行期间积压的 Tauri 设置补写回它的 app-settings.json。
pub fn flush_pending_app_settings(app: &AppHandle) {
    let Some(legacy_path) = legacy_app_settings_path() else {
        return;
    };
    let mut state = load_settings_sync(app);
    let Some(pending) = state.pending.clone() else {
        return;
    };
    if crate::services::legacy_ls::electron_running() {
        return;
    }
    let current_hash = fs::read_to_string(&legacy_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .map(|value| hash_value(&settings_of(&value)))
        .unwrap_or_default();
    let pending_hash = hash_value(&settings_of(&pending));
    // 上次写回之后 Electron 又改过设置：以 Electron 较新的改动为准，丢弃积压。
    if !state.electron.is_empty() && current_hash != state.electron && current_hash != pending_hash {
        state.pending = None;
        save_settings_sync(app, &state);
        return;
    }
    if push_app_settings_to_legacy(&legacy_path, &pending).is_ok() {
        state.electron = pending_hash.clone();
        state.tauri = pending_hash;
        state.pending = None;
        save_settings_sync(app, &state);
    }
}

fn sync_app_settings(
    app: &AppHandle,
    own_file: &Path,
    own: Option<Value>,
) -> Result<Option<Value>, String> {
    flush_pending_app_settings(app);

    let Some(legacy_path) = legacy_app_settings_path() else {
        return Ok(own);
    };
    let legacy = fs::read_to_string(&legacy_path)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    let Some(legacy) = legacy else {
        return Ok(own);
    };

    let Some(own_value) = own else {
        write_store_file(own_file, &legacy)?;
        let hash = hash_value(&settings_of(&legacy));
        save_settings_sync(
            app,
            &AppSettingsSyncState {
                electron: hash.clone(),
                tauri: hash,
                pending: None,
            },
        );
        return Ok(Some(legacy));
    };

    let mut state = load_settings_sync(app);
    let own_hash = hash_value(&settings_of(&own_value));
    let legacy_hash = hash_value(&settings_of(&legacy));

    if own_hash == legacy_hash {
        state.electron = legacy_hash;
        state.tauri = own_hash;
        state.pending = None;
        save_settings_sync(app, &state);
        return Ok(Some(own_value));
    }

    let has_history = !state.electron.is_empty() || !state.tauri.is_empty();
    let electron_changed = state.electron != legacy_hash;
    let tauri_changed = state.tauri != own_hash;
    if has_history && !electron_changed && !tauri_changed {
        // 已同步过（例如上次做过字段合并），保持现状。
        return Ok(Some(own_value));
    }

    let electron_newer = file_mtime_ms(&legacy_path) > file_mtime_ms(own_file);
    let import = if has_history {
        match (electron_changed, tauri_changed) {
            (true, false) => true,
            (false, true) => false,
            _ => electron_newer,
        }
    } else {
        electron_newer
    };

    if import {
        let merged = merge_app_settings(&own_value, &legacy);
        write_store_file(own_file, &merged)?;
        state.electron = legacy_hash;
        state.tauri = hash_value(&settings_of(&merged));
        state.pending = None;
        save_settings_sync(app, &state);
        return Ok(Some(merged));
    }

    match push_app_settings_to_legacy(&legacy_path, &own_value) {
        Ok(()) => {
            state.electron = own_hash.clone();
            state.tauri = own_hash.clone();
            state.pending = if crate::services::legacy_ls::electron_running() {
                Some(own_value.clone())
            } else {
                None
            };
        }
        Err(_) => {
            state.tauri = own_hash;
            state.pending = Some(own_value.clone());
        }
    }
    save_settings_sync(app, &state);
    Ok(Some(own_value))
}

pub fn get(app: &AppHandle, name: &str) -> Result<Option<Value>, String> {
    let file = store_file(app, name)?;
    let own = read_store_file(&file)?;
    if name == APP_SETTINGS_NAME {
        return sync_app_settings(app, &file, own);
    }
    if own.is_some() {
        return Ok(own);
    }

    if let Some(value) = read_legacy(name) {
        let _ = set(app, name, &value);
        return Ok(Some(value));
    }

    Ok(None)
}

pub fn set(app: &AppHandle, name: &str, value: &Value) -> Result<(), String> {
    let file = store_file(app, name)?;
    write_store_file(&file, value)?;

    if name == APP_SETTINGS_NAME {
        if let Some(legacy_path) = legacy_app_settings_path() {
            let hash = hash_value(&settings_of(value));
            let mut state = load_settings_sync(app);
            let running = crate::services::legacy_ls::electron_running();
            match push_app_settings_to_legacy(&legacy_path, value) {
                Ok(()) => {
                    state.electron = hash.clone();
                    state.tauri = hash;
                    state.pending = if running {
                        Some(value.clone())
                    } else {
                        None
                    };
                }
                Err(_) => {
                    state.tauri = hash;
                    state.pending = Some(value.clone());
                }
            }
            save_settings_sync(app, &state);
        }
    }

    Ok(())
}

pub fn clear(app: &AppHandle, name: &str) -> Result<(), String> {
    let file = store_file(app, name)?;
    if file.exists() {
        fs::remove_file(&file).map_err(|error| format!("删除存储失败: {:?}", error))?;
    }
    Ok(())
}
