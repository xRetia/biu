use serde_json::Value;

use crate::services::local_music;

#[tauri::command]
pub async fn scan_local_music(dirs: Vec<String>) -> Vec<Value> {
    tauri::async_runtime::spawn_blocking(move || local_music::scan(&dirs))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub fn delete_local_music_file(file_path: String) -> bool {
    local_music::delete_file(&file_path)
}

#[tauri::command]
pub async fn fetch_local_audio(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || local_music::read_audio_file(&path))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))??;
    Ok(tauri::ipc::Response::new(bytes))
}
