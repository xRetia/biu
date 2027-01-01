use tauri::AppHandle;

use crate::services::audio;

#[tauri::command]
pub async fn audio_stream_url(app: AppHandle, url: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let normalized = crate::services::audio_proxy::normalize_source(&url)?;
        if !(normalized.starts_with("http://") || normalized.starts_with("https://")) {
            let dirs = crate::services::local_music::local_music_dirs(&app);
            if !crate::services::local_music::path_within_local_dirs(
                std::path::Path::new(&normalized),
                &dirs,
            ) {
                return Err(String::from("不允许访问本地音乐目录之外的文件"));
            }
        }
        crate::services::audio_proxy::stream_url(&normalized)
    })
    .await
    .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn fetch_audio(url: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || audio::fetch_audio_bytes(&url))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))??;
    Ok(tauri::ipc::Response::new(bytes))
}
