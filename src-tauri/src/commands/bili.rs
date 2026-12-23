use serde_json::Value;

use crate::services::bili;

#[tauri::command]
pub async fn bili_rcmd(display_id: usize, request_count: usize) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || bili::rcmd_raw(display_id, request_count))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn bili_search(keyword: String, page: usize, page_size: usize) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || bili::search_raw(&keyword, page, page_size))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn bili_video_view(bvid: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || bili::video_view_raw(&bvid))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn bili_playurl(bvid: String, cid: i64) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || bili::playurl_raw(&bvid, cid))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn http_request(request: bili::HttpRequest) -> Result<bili::HttpResponse, String> {
    tauri::async_runtime::spawn_blocking(move || bili::http_request(request))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))?
}

#[tauri::command]
pub async fn cookie_get(name: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || bili::cookie_get(&name))
        .await
        .map_err(|error| format!("后台任务失败: {:?}", error))
}

#[tauri::command]
pub fn cookie_set(name: String, value: String, expiration_date: Option<i64>) {
    bili::cookie_set(&name, &value, expiration_date);
}
