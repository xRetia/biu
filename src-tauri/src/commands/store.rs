use serde_json::Value;
use tauri::AppHandle;

use crate::services::storage;

#[tauri::command]
pub fn store_get(app: AppHandle, name: String) -> Result<Option<Value>, String> {
    storage::get(&app, &name)
}

#[tauri::command]
pub fn store_set(app: AppHandle, name: String, value: Value) -> Result<(), String> {
    storage::set(&app, &name, &value)
}

#[tauri::command]
pub fn store_clear(app: AppHandle, name: String) -> Result<(), String> {
    storage::clear(&app, &name)
}

#[tauri::command]
pub fn legacy_local_storage(app: AppHandle) -> Vec<[String; 2]> {
    crate::services::legacy_ls::read_legacy_entries(&app)
}
