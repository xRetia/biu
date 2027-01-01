use serde_json::Value;
use tauri::AppHandle;

use crate::services::storage;

const ALLOWED_STORES: [&str; 9] = [
    "app-settings",
    "user-login-info",
    "media-downloads",
    "shortcut-settings",
    "bbp-account",
    "desktop-lyrics",
    "kugou-account",
    "mini-player",
    "user-token",
];

fn ensure_allowed_store(name: &str) -> Result<(), String> {
    if ALLOWED_STORES.contains(&name) {
        Ok(())
    } else {
        Err(format!("未知的存储: {name}"))
    }
}

#[tauri::command]
pub fn store_get(app: AppHandle, name: String) -> Result<Option<Value>, String> {
    ensure_allowed_store(&name)?;
    storage::get(&app, &name)
}

#[tauri::command]
pub fn store_set(app: AppHandle, name: String, value: Value) -> Result<(), String> {
    ensure_allowed_store(&name)?;
    storage::set(&app, &name, &value)?;
    if name == "app-settings" {
        crate::services::tray::sync_menu_theme(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn lyrics_cache_get(app: AppHandle, key: String) -> Result<Option<Value>, String> {
    tauri::async_runtime::spawn_blocking(move || crate::services::lyrics_cache::get(&app, &key))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?
}

#[tauri::command]
pub async fn lyrics_cache_set(app: AppHandle, key: String, value: Value) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || crate::services::lyrics_cache::set(&app, &key, &value))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?
}

#[tauri::command]
pub fn store_clear(app: AppHandle, name: String) -> Result<(), String> {
    ensure_allowed_store(&name)?;
    storage::clear(&app, &name)
}

/// 同步命令默认在主线程执行；这里与 Electron 版同步要做全目录复制，改为后台线程执行。
#[tauri::command]
pub async fn legacy_local_storage_sync(
    app: AppHandle,
    entries: Vec<[String; 2]>,
    local_updated_at: Option<u64>,
    allow_apply: bool,
) -> Result<crate::services::legacy_ls::SyncResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::services::legacy_ls::sync_entries(&app, entries, local_updated_at, allow_apply)
    })
    .await
    .map_err(|error| format!("后台任务失败: {error}"))
}
