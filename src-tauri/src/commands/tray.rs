use tauri::AppHandle;

#[tauri::command]
pub fn tray_menu_action(app: AppHandle, action: String) {
    crate::services::tray::handle_action(&app, &action);
}
