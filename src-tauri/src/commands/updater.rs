use tauri::AppHandle;

use crate::services::updater::{self, CheckUpdateResult};

#[tauri::command]
pub fn update_is_supported() -> bool {
    updater::is_supported()
}

#[tauri::command]
pub async fn app_check_update() -> CheckUpdateResult {
    tauri::async_runtime::spawn_blocking(updater::check_update)
        .await
        .unwrap_or_else(|error| CheckUpdateResult {
            error: Some(format!("后台任务失败: {:?}", error)),
            ..Default::default()
        })
}

#[tauri::command]
pub async fn app_download_update(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || updater::download_update(&app))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub fn app_quit_and_install(app: AppHandle) -> Result<(), String> {
    updater::quit_and_install(&app)
}
