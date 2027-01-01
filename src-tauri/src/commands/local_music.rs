use std::path::Path;

use serde_json::Value;
use tauri::{AppHandle, Manager};

use crate::services::local_music;

#[tauri::command]
pub async fn scan_local_music(app: AppHandle, dirs: Vec<String>) -> Vec<Value> {
    let data_dir = app
        .path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir().join("biu-local-music"));
    tauri::async_runtime::spawn_blocking(move || local_music::scan(&dirs, &data_dir))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn delete_local_music_file(app: AppHandle, file_path: String) -> bool {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| std::env::temp_dir().join("biu-local-music"));
        let dirs = local_music::local_music_dirs(&app);
        local_music::delete_file(&file_path, &data_dir, &dirs)
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn read_local_lyric(app: AppHandle, audio_path: String, title: Option<String>) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = Path::new(&audio_path);
        let dirs = local_music::local_music_dirs(&app);
        if !local_music::path_within_local_dirs(path, &dirs) {
            return None;
        }
        let ext = path
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase());
        let supported = matches!(
            ext.as_deref(),
            Some("mp3" | "flac" | "wav" | "m4a" | "aac" | "ogg" | "wma" | "aiff")
        );
        if !supported {
            return None;
        }
        local_music::read_companion_lyric(path, title.as_deref())
    })
    .await
    .unwrap_or(None)
}

#[tauri::command]
pub async fn fetch_local_audio(app: AppHandle, path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        let dirs = local_music::local_music_dirs(&app);
        local_music::read_audio_file(&path, &dirs)
    })
    .await
    .map_err(|error| format!("后台任务失败: {:?}", error))??;
    Ok(tauri::ipc::Response::new(bytes))
}
