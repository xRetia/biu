use tauri::AppHandle;

use crate::services::qq::{self, QqOpenResult};

#[tauri::command]
pub async fn qq_join_group(app: AppHandle, url: String) -> Result<QqOpenResult, String> {
    tauri::async_runtime::spawn_blocking(move || qq::open_or_install(&app, &url))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}
