use tauri::{AppHandle, Manager};

use crate::services::font::{self, FontInfo};
use crate::services::proxy::{self, ProxySettings};
use crate::services::system;

#[tauri::command]
pub fn app_version() -> String {
    // Cargo.toml 写合法 semver（4.0.0），对外展示时加上 `v` 前缀（v4.0.0）。
    format!("v{}", env!("CARGO_PKG_VERSION"))
}

#[tauri::command]
pub fn system_version() -> String {
    os_info::get().version().to_string()
}

/// 与 Electron 版 `isDev`（未打包构建）对齐：debug 构建为 true，release 构建为 false。
#[tauri::command]
pub fn is_dev() -> bool {
    cfg!(debug_assertions)
}

/// 同步命令默认在主线程执行；扫描系统字体是重活，放到后台线程。
#[tauri::command]
pub async fn get_fonts() -> Vec<FontInfo> {
    tauri::async_runtime::spawn_blocking(font::get_fonts)
        .await
        .map_err(|error| format!("后台任务失败: {error}"))
        .unwrap_or_default()
}

#[tauri::command]
pub fn set_proxy_settings(settings: ProxySettings) {
    proxy::set(&settings);
}

#[tauri::command]
pub fn set_auto_start(app: AppHandle, enabled: bool) -> Result<(), String> {
    crate::services::autostart::set_enabled(&app, enabled)
}

#[tauri::command]
pub async fn add_furigana(text: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::services::furigana::add_furigana(&text))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))
}

#[tauri::command]
pub fn prepare_furigana() {
    crate::services::furigana::prepare();
}

#[tauri::command]
pub fn furigana_status() -> crate::services::furigana::FuriganaStatus {
    crate::services::furigana::status()
}

#[tauri::command]
pub fn release_furigana() {
    crate::services::furigana::release();
}

#[tauri::command]
pub fn open_external(url: String) -> Result<(), String> {
    system::open_external(&url)
}

#[tauri::command]
pub fn select_directory(title: Option<String>) -> Option<String> {
    system::select_directory(title)
}

#[tauri::command]
pub fn select_file() -> Option<String> {
    system::select_file()
}

#[tauri::command]
pub fn open_directory(app: AppHandle, path: Option<String>) -> bool {
    let target = path
        .filter(|value| !value.trim().is_empty())
        .or_else(|| {
            crate::services::storage::get(&app, "app-settings")
                .ok()
                .flatten()
                .and_then(|value| {
                    value
                        .pointer("/appSettings/downloadPath")
                        .and_then(|item| item.as_str())
                        .map(|text| text.trim().to_string())
                })
                .filter(|value| !value.is_empty())
        })
        .or_else(|| {
            app.path()
                .download_dir()
                .ok()
                .map(|dir| dir.to_string_lossy().to_string())
        });
    match target {
        Some(target) => system::open_path(&target).is_ok(),
        None => false,
    }
}

#[tauri::command]
pub fn show_file_in_folder(file_path: String) -> bool {
    system::show_file_in_folder(&file_path)
}

#[tauri::command]
pub fn open_log_dir(app: AppHandle) -> bool {
    match crate::services::paths::log_dir(&app) {
        Ok(dir) => {
            let _ = std::fs::create_dir_all(&dir);
            system::open_path(&dir.to_string_lossy()).is_ok()
        }
        Err(_) => false,
    }
}

#[tauri::command]
pub fn write_log(app: AppHandle, level: String, message: String) {
    let _ = system::write_frontend_log(&app, &level, &message);
}

#[tauri::command]
pub fn save_text_file(file_name: String, content: String) -> Result<Option<String>, String> {
    system::save_text_file(&file_name, &content)
}

/// 同步命令默认在主线程执行；下载走网络，放到后台线程避免阻塞 UI。
#[tauri::command]
pub async fn download_remote_file(url: String, file_name: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || system::download_remote_file(&url, &file_name))
        .await
        .map_err(|error| format!("后台任务失败: {error}"))?
}
