use tauri::AppHandle;
use tauri_plugin_autostart::ManagerExt;

/// 按设置项 `appSettings.autoStart` 对齐系统启动项：
/// 开启且尚未注册时补注册，关闭时不主动清理（仅由设置开关触发清理）。
pub fn sync_on_startup(app: &AppHandle) {
    let enabled = crate::services::storage::get(app, "app-settings")
        .ok()
        .flatten()
        .and_then(|value| value.pointer("/appSettings/autoStart").and_then(|item| item.as_bool()))
        .unwrap_or(false);
    if !enabled {
        return;
    }
    let manager = app.autolaunch();
    if matches!(manager.is_enabled(), Ok(true)) {
        return;
    }
    if let Err(error) = manager.enable() {
        crate::backend_log!("ERROR", "[autostart] 同步开机自启动失败: {error}");
    }
}

/// 设置开关直接生效：开启时写系统启动项，关闭时移除。
pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let manager = app.autolaunch();
    if enabled {
        manager.enable().map_err(|error| error.to_string())
    } else {
        manager.disable().map_err(|error| error.to_string())
    }
}
