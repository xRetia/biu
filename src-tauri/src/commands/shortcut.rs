use tauri::AppHandle;

use crate::services::shortcuts;

#[tauri::command]
pub fn shortcut_register(app: AppHandle, id: String, accelerator: String) -> bool {
    shortcuts::register(&app, &id, &accelerator)
}

#[tauri::command]
pub fn shortcut_unregister(app: AppHandle, id: String) {
    shortcuts::unregister(&app, &id);
}

#[tauri::command]
pub fn shortcut_unregister_all(app: AppHandle) {
    shortcuts::unregister_all(&app);
}

#[tauri::command]
pub fn shortcut_register_all(app: AppHandle) {
    shortcuts::register_all(&app);
}
