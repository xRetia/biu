use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha512;
use tauri::AppHandle;

type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;
type Aes256CbcEnc = cbc::Encryptor<aes::Aes256>;

const APP_SETTINGS_NAME: &str = "app-settings";
const APP_SETTINGS_SYNC_FILE: &str = "app-settings-sync.json";
const PROXY_CREDENTIALS_NAME: &str = "proxy-credentials";
/// 与 Electron 版 electron-store 的 encryptionKey 一致：这些 store 加密落盘。
const ENCRYPTED_STORES: [&str; 5] = [
    "user-login-info",
    "bbp-account",
    "kugou-account",
    "user-token",
    PROXY_CREDENTIALS_NAME,
];

static STORE_WRITE_LOCK: Mutex<()> = Mutex::new(());
static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn write_lock() -> std::sync::MutexGuard<'static, ()> {
    STORE_WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner())
}

fn tmp_file_for(file: &Path) -> Result<PathBuf, String> {
    let parent = file
        .parent()
        .ok_or_else(|| String::from("无效的存储路径"))?;
    let name = file
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("store");
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    Ok(parent.join(format!(".{name}.{}.{}.tmp", std::process::id(), seq)))
}

/// 先写同目录临时文件再原子替换，避免崩溃/断电留下半截 JSON。
pub(crate) fn write_atomic(file: &Path, data: &[u8]) -> Result<(), String> {
    let tmp = tmp_file_for(file)?;
    if let Err(error) = fs::write(&tmp, data) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入存储失败: {:?}", error));
    }
    if let Err(error) = fs::rename(&tmp, file) {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入存储失败: {:?}", error));
    }
    Ok(())
}

fn is_encrypted_store(name: &str) -> bool {
    ENCRYPTED_STORES.contains(&name)
}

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
    let dir = crate::services::paths::data_dir(app)?.join("store");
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

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

fn hex_decode(bytes: &[u8]) -> Option<Vec<u8>> {
    if !bytes.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() / 2);
    let (chunks, _) = bytes.as_chunks::<2>();
    for pair in chunks {
        let text = std::str::from_utf8(pair).ok()?;
        out.push(u8::from_str_radix(text, 16).ok()?);
    }
    Some(out)
}

fn derive_conf_key(key: &str, iv: &[u8]) -> [u8; 32] {
    let salt = String::from_utf8_lossy(iv);
    let mut derived = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<Sha512>(key.as_bytes(), salt.as_bytes(), 10_000, &mut derived);
    derived
}

fn decrypt_conf_buffer(derived: &[u8; 32], iv: &[u8], mut buffer: Vec<u8>) -> Option<Vec<u8>> {
    let cipher = Aes256CbcDec::new_from_slices(derived, iv).ok()?;
    let plain = cipher.decrypt_padded_mut::<Pkcs7>(&mut buffer).ok()?;
    Some(plain.to_vec())
}

fn decrypt_conf(data: &[u8], key: &str) -> Option<Vec<u8>> {
    if data.len() <= 17 || data[16] != b':' {
        return None;
    }
    let iv = &data[..16];
    let derived = derive_conf_key(key, iv);
    let body = &data[17..];
    if let Some(hex) = hex_decode(body) {
        if let Some(plain) = decrypt_conf_buffer(&derived, iv, hex) {
            return Some(plain);
        }
    }
    decrypt_conf_buffer(&derived, iv, body.to_vec())
}

/// 对齐 electron-store/conf 的 AES-256-CBC + PBKDF2-SHA512 格式：`16 位十六进制 IV:密文十六进制`。
fn encrypt_conf(value: &Value, key: &str) -> Option<Vec<u8>> {
    let plain = serde_json::to_vec(value).ok()?;
    let iv = hex_encode(&rand::random::<u64>().to_be_bytes());
    let iv_bytes = iv.as_bytes();
    let derived = derive_conf_key(key, iv_bytes);
    let cipher = Aes256CbcEnc::new_from_slices(&derived, iv_bytes).ok()?;
    let encrypted = cipher.encrypt_padded_vec_mut::<Pkcs7>(&plain);
    let mut out = Vec::with_capacity(17 + encrypted.len() * 2);
    out.extend_from_slice(iv_bytes);
    out.push(b':');
    out.extend_from_slice(hex_encode(&encrypted).as_bytes());
    Some(out)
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

fn read_store_file(file: &Path, name: &str) -> Result<Option<Value>, String> {
    if !file.exists() {
        return Ok(None);
    }
    let data = fs::read(file).map_err(|error| format!("读取存储失败: {:?}", error))?;
    if data.iter().all(|byte| byte.is_ascii_whitespace()) {
        return Ok(None);
    }
    if let Ok(value) = serde_json::from_slice::<Value>(&data) {
        if is_encrypted_store(name) {
            // 兼容之前 Tauri 版写下的明文敏感 store：读到后自动改为加密落盘。
            let _ = write_store_file(file, name, &value);
        }
        return Ok(Some(value));
    }
    if let Some(plain) = decrypt_conf(&data, name) {
        if let Ok(value) = serde_json::from_slice::<Value>(&plain) {
            return Ok(Some(value));
        }
    }
    Err(format!("解析存储失败: {name}"))
}

fn write_store_file(file: &Path, name: &str, value: &Value) -> Result<(), String> {
    let data = if is_encrypted_store(name) {
        encrypt_conf(value, name).ok_or_else(|| String::from("加密存储失败"))?
    } else {
        serde_json::to_string_pretty(value)
            .map_err(|error| format!("序列化失败: {:?}", error))?
            .into_bytes()
    };
    let _guard = write_lock();
    write_atomic(file, &data)
}

fn write_plain_store_file(file: &Path, value: &Value) -> Result<(), String> {
    let text =
        serde_json::to_string_pretty(value).map_err(|error| format!("序列化失败: {:?}", error))?;
    let _guard = write_lock();
    write_atomic(file, text.as_bytes())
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
    let dir = crate::services::paths::data_dir(app)?;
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
            let _guard = write_lock();
            let _ = write_atomic(&path, text.as_bytes());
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
    write_plain_store_file(legacy_path, &legacy)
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
        write_store_file(own_file, APP_SETTINGS_NAME, &legacy)?;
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
        write_store_file(own_file, APP_SETTINGS_NAME, &merged)?;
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

/// 取出 app-settings 里的代理密码并把落盘字段清空；路径不存在时返回 None。
fn extract_proxy_password(value: &mut Value) -> Option<String> {
    let slot = value.pointer_mut("/appSettings/proxySettings/password")?;
    let password = slot.as_str().unwrap_or("").to_string();
    *slot = Value::String(String::new());
    Some(password)
}

fn inject_proxy_password(value: &mut Value, password: &str) {
    if let Some(slot) = value.pointer_mut("/appSettings/proxySettings/password") {
        *slot = Value::String(password.to_string());
    }
}

fn save_proxy_password(app: &AppHandle, password: &str) -> Result<(), String> {
    let file = store_file(app, PROXY_CREDENTIALS_NAME)?;
    if password.is_empty() {
        if file.exists() {
            fs::remove_file(&file).map_err(|error| format!("清除代理密码失败: {:?}", error))?;
        }
        return Ok(());
    }
    let value = serde_json::json!({ "password": password });
    write_store_file(&file, PROXY_CREDENTIALS_NAME, &value)
}

fn load_proxy_password(app: &AppHandle) -> Option<String> {
    let file = store_file(app, PROXY_CREDENTIALS_NAME).ok()?;
    let value = read_store_file(&file, PROXY_CREDENTIALS_NAME).ok().flatten()?;
    value
        .get("password")
        .and_then(Value::as_str)
        .filter(|password| !password.is_empty())
        .map(String::from)
}

/// 读取后把历史明文密码迁入加密文件，并把已保存的密码注入内存中的设置返回值。
fn attach_proxy_password(app: &AppHandle, file: &Path, value: &mut Value) {
    let Some(password) = extract_proxy_password(value) else {
        return;
    };
    if !password.is_empty() {
        if save_proxy_password(app, &password).is_err() {
            inject_proxy_password(value, &password);
            return;
        }
        let _ = write_store_file(file, APP_SETTINGS_NAME, value);
        if let Some(legacy_path) = legacy_app_settings_path() {
            let _ = push_app_settings_to_legacy(&legacy_path, value);
        }
    }
    if let Some(stored) = load_proxy_password(app) {
        inject_proxy_password(value, &stored);
    }
}

pub fn get(app: &AppHandle, name: &str) -> Result<Option<Value>, String> {
    let file = store_file(app, name)?;
    let own = read_store_file(&file, name)?;
    if name == APP_SETTINGS_NAME {
        let mut value = sync_app_settings(app, &file, own)?;
        if let Some(settings) = value.as_mut() {
            attach_proxy_password(app, &file, settings);
        }
        return Ok(value);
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
    if name == APP_SETTINGS_NAME {
        let mut scrubbed = value.clone();
        if let Some(password) = extract_proxy_password(&mut scrubbed) {
            save_proxy_password(app, &password)?;
        }
        write_store_file(&file, name, &scrubbed)?;
        if let Some(legacy_path) = legacy_app_settings_path() {
            let hash = hash_value(&settings_of(&scrubbed));
            let mut state = load_settings_sync(app);
            let running = crate::services::legacy_ls::electron_running();
            match push_app_settings_to_legacy(&legacy_path, &scrubbed) {
                Ok(()) => {
                    state.electron = hash.clone();
                    state.tauri = hash;
                    state.pending = if running {
                        Some(scrubbed)
                    } else {
                        None
                    };
                }
                Err(_) => {
                    state.tauri = hash;
                    state.pending = Some(scrubbed);
                }
            }
            save_settings_sync(app, &state);
        }
        return Ok(());
    }
    write_store_file(&file, name, value)?;
    Ok(())
}

pub fn clear(app: &AppHandle, name: &str) -> Result<(), String> {
    let file = store_file(app, name)?;
    if file.exists() {
        fs::remove_file(&file).map_err(|error| format!("删除存储失败: {:?}", error))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encrypted_store_roundtrip() {
        let value = serde_json::json!({"state": {"token": "secret", "mid": 123}, "version": 0});
        let encrypted = encrypt_conf(&value, "user-login-info").expect("encrypt");
        assert_eq!(encrypted[16], b':');
        assert!(serde_json::from_slice::<Value>(&encrypted).is_err());
        let plain = decrypt_conf(&encrypted, "user-login-info").expect("decrypt");
        assert_eq!(serde_json::from_slice::<Value>(&plain).unwrap(), value);
        assert!(decrypt_conf(&encrypted, "bbp-account").is_none());
    }

    #[test]
    fn decrypts_raw_ciphertext_conf_format() {
        let value = serde_json::json!({"state": {"ok": true}});
        let plain = serde_json::to_vec(&value).unwrap();
        let iv = *b"0123456789abcdef";
        let derived = derive_conf_key("user-login-info", &iv);
        let cipher = Aes256CbcEnc::new_from_slices(&derived, &iv).unwrap();
        let encrypted = cipher.encrypt_padded_vec_mut::<Pkcs7>(&plain);
        let mut data = iv.to_vec();
        data.push(b':');
        data.extend_from_slice(&encrypted);
        assert_eq!(parse_store_bytes(&data, "user-login-info").unwrap(), value);
    }

    #[test]
    fn sensitive_store_names() {
        assert!(is_encrypted_store("user-login-info"));
        assert!(is_encrypted_store("bbp-account"));
        assert!(is_encrypted_store("user-token"));
        assert!(is_encrypted_store("proxy-credentials"));
        assert!(!is_encrypted_store("app-settings"));
        assert!(!is_encrypted_store("lyrics-cache"));
    }

    #[test]
    fn proxy_password_is_extracted_and_scrubbed() {
        let mut value = serde_json::json!({
            "appSettings": { "proxySettings": { "type": "http", "host": "127.0.0.1", "password": "secret" } }
        });
        assert_eq!(extract_proxy_password(&mut value).as_deref(), Some("secret"));
        assert_eq!(value.pointer("/appSettings/proxySettings/password").unwrap(), "");
        inject_proxy_password(&mut value, "secret");
        assert_eq!(value.pointer("/appSettings/proxySettings/password").unwrap(), "secret");
        let mut without = serde_json::json!({ "appSettings": {} });
        assert!(extract_proxy_password(&mut without).is_none());
    }

    #[test]
    fn atomic_write_replaces_existing_file() {
        let dir = std::env::temp_dir().join(format!("biu-store-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app-settings.json");
        write_atomic(&file, b"{\"a\":1}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"a\":1}");
        write_atomic(&file, b"{\"a\":2}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"a\":2}");
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn atomic_write_tmp_names_are_unique() {
        let dir = std::env::temp_dir().join(format!("biu-store-tmp-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app-settings.json");
        let first = tmp_file_for(&file).unwrap();
        let second = tmp_file_for(&file).unwrap();
        assert_ne!(first, second);
        let pid = std::process::id().to_string();
        assert!(first.file_name().unwrap().to_string_lossy().contains(&pid));
        assert!(second.file_name().unwrap().to_string_lossy().contains(&pid));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn concurrent_atomic_writes_keep_file_valid() {
        let dir = std::env::temp_dir().join(format!("biu-store-concurrent-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("app-settings.json");
        std::thread::scope(|scope| {
            for thread in 0..8 {
                let file = &file;
                scope.spawn(move || {
                    for round in 0..50 {
                        let payload = format!("{{\"thread\":{thread},\"round\":{round}}}");
                        write_atomic(file, payload.as_bytes()).unwrap();
                    }
                });
            }
        });
        let data = fs::read(&file).unwrap();
        let value: Value = serde_json::from_slice(&data).unwrap();
        assert!(value.get("thread").is_some());
        assert!(value.get("round").is_some());
        let leftovers: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
