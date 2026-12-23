use tauri::{AppHandle, State};

use crate::services::syncplay::SyncplayManager;

#[tauri::command]
pub async fn syncplay_connect(
    app: AppHandle,
    state: State<'_, SyncplayManager>,
    host: String,
    port: u16,
) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.connect(app, &host, port))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?
}

/// 同步命令默认在主线程执行；这里改为 spawn_blocking，防止网络写阻塞卡住 UI。
#[tauri::command]
pub async fn syncplay_send(state: State<'_, SyncplayManager>, line: String) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.send(&line))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?
}

#[tauri::command]
pub async fn syncplay_disconnect(state: State<'_, SyncplayManager>) -> Result<(), String> {
    let manager = state.inner().clone();
    let _ = tauri::async_runtime::spawn_blocking(move || manager.disconnect()).await;
    Ok(())
}
