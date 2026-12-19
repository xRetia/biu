use std::path::PathBuf;

use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, KeyIvInit};
use serde_json::Value;
use sha2::Sha512;
use tauri::{AppHandle, Manager};

type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

fn store_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("路径错误: {:?}", error))?
        .join("store");
    std::fs::create_dir_all(&dir).map_err(|error| format!("创建存储目录失败: {:?}", error))?;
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

pub fn get(app: &AppHandle, name: &str) -> Result<Option<Value>, String> {
    let file = store_file(app, name)?;
    if file.exists() {
        let text =
            std::fs::read_to_string(&file).map_err(|error| format!("读取存储失败: {:?}", error))?;
        if !text.trim().is_empty() {
            let value: Value =
                serde_json::from_str(&text).map_err(|error| format!("解析存储失败: {:?}", error))?;
            return Ok(Some(value));
        }
    }

    if let Some(value) = read_legacy(name) {
        let _ = set(app, name, &value);
        return Ok(Some(value));
    }

    Ok(None)
}

pub fn set(app: &AppHandle, name: &str, value: &Value) -> Result<(), String> {
    let file = store_file(app, name)?;
    let text =
        serde_json::to_string_pretty(value).map_err(|error| format!("序列化失败: {:?}", error))?;
    std::fs::write(&file, text).map_err(|error| format!("写入存储失败: {:?}", error))
}

pub fn clear(app: &AppHandle, name: &str) -> Result<(), String> {
    let file = store_file(app, name)?;
    if file.exists() {
        std::fs::remove_file(&file).map_err(|error| format!("删除存储失败: {:?}", error))?;
    }
    Ok(())
}
