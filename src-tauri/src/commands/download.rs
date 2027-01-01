use tauri::State;

use crate::services::download::{ClearDownloads, DownloadManager, DownloadTask, MediaDownloadInfo};

#[tauri::command]
pub async fn download_add(state: State<'_, DownloadManager>, task: MediaDownloadInfo) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.add_task(task))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?;
    Ok(())
}

#[tauri::command]
pub async fn download_add_list(
    state: State<'_, DownloadManager>,
    tasks: Vec<MediaDownloadInfo>,
) -> Result<(), String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.add_tasks(tasks))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?;
    Ok(())
}

#[tauri::command]
pub fn download_list(state: State<'_, DownloadManager>) -> Vec<DownloadTask> {
    state.get_task_list()
}

#[tauri::command]
pub fn download_pause(state: State<'_, DownloadManager>, id: String) {
    state.pause_task(&id);
}

#[tauri::command]
pub fn download_resume(state: State<'_, DownloadManager>, id: String) {
    state.resume_task(&id);
}

#[tauri::command]
pub fn download_retry(state: State<'_, DownloadManager>, id: String) {
    state.retry_task(&id);
}

#[tauri::command]
pub fn download_cancel(state: State<'_, DownloadManager>, id: String) {
    state.cancel_task(&id);
}

#[tauri::command]
pub fn download_clear(state: State<'_, DownloadManager>, request: ClearDownloads) -> usize {
    state.clear_tasks(request)
}
