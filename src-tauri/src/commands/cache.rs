use tauri::AppHandle;

use crate::services::cache::{self, CacheClearResult, CacheInfo};

#[tauri::command]
pub async fn cache_info(app: AppHandle) -> Result<CacheInfo, String> {
    tauri::async_runtime::spawn_blocking(move || cache::info(&app))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn cache_clear(app: AppHandle) -> Result<CacheClearResult, String> {
    tauri::async_runtime::spawn_blocking(move || cache::clear(&app))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}
