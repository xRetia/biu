use std::sync::atomic::Ordering;

use tauri::{AppHandle, Manager, State};

use crate::services::player::PlayerStatus;
use crate::services::{audio, bili, cache};
use crate::state::AppState;

#[tauri::command]
pub async fn player_load(
    app: AppHandle,
    state: State<'_, AppState>,
    bvid: String,
    cid: i64,
    volume: f32,
    muted: bool,
    token: u64,
) -> Result<(), String> {
    let player = state.player.clone();
    let latest = state.latest_token.clone();
    latest.store(token, Ordering::SeqCst);

    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("路径错误: {:?}", error))?
        .join("audio")
        .to_string_lossy()
        .to_string();
    let effective_volume = if muted { 0.0 } else { volume };

    tauri::async_runtime::spawn_blocking(move || {
        let _cache_usage = cache::track_audio_cache_path(&bili::cached_audio_path(&bvid, cid, &cache_dir));
        player.set_volume(effective_volume);
        let path = bili::prepare_audio(&bvid, cid, &cache_dir)?;
        if latest.load(Ordering::SeqCst) != token {
            return Ok(());
        }
        player.load(path)
    })
    .await
    .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub fn player_pause(state: State<'_, AppState>) {
    state.player.pause();
}

#[tauri::command]
pub fn player_resume(state: State<'_, AppState>) {
    state.player.resume();
}

#[tauri::command]
pub fn player_seek(state: State<'_, AppState>, seconds: f64) {
    state.player.seek(seconds);
}

#[tauri::command]
pub fn player_set_volume(state: State<'_, AppState>, volume: f32) {
    state.player.set_volume(volume);
}

#[tauri::command]
pub fn player_stop(state: State<'_, AppState>) {
    state.player.stop();
}

#[tauri::command]
pub fn player_status(state: State<'_, AppState>) -> PlayerStatus {
    state.player.status()
}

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
