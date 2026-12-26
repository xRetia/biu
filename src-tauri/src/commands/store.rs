use serde_json::Value;
use tauri::AppHandle;

use crate::services::storage;

#[tauri::command]
pub fn store_get(app: AppHandle, name: String) -> Result<Option<Value>, String> {
    storage::get(&app, &name)
}

#[tauri::command]
pub fn store_set(app: AppHandle, name: String, value: Value) -> Result<(), String> {
    storage::set(&app, &name, &value)?;
    if name == "app-settings" {
        crate::services::tray::sync_menu_theme(&app);
    }
    Ok(())
}

#[tauri::command]
pub fn store_clear(app: AppHandle, name: String) -> Result<(), String> {
    storage::clear(&app, &name)
}

#[tauri::command]
pub fn legacy_local_storage_sync(
    app: AppHandle,
    entries: Vec<[String; 2]>,
    local_updated_at: Option<u64>,
    allow_apply: bool,
) -> crate::services::legacy_ls::SyncResult {
    crate::services::legacy_ls::sync_entries(&app, entries, local_updated_at, allow_apply)
}
