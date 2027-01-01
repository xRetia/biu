use tauri::AppHandle;

use crate::services::cache::{self, StorageClearResult, StorageInfo};

#[tauri::command]
pub async fn storage_info(app: AppHandle) -> Result<StorageInfo, String> {
    tauri::async_runtime::spawn_blocking(move || cache::info(&app))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn storage_clear(app: AppHandle, items: Vec<String>) -> Result<StorageClearResult, String> {
    tauri::async_runtime::spawn_blocking(move || cache::clear(&app, &items))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}
