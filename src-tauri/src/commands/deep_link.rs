use crate::services::deep_link;

#[tauri::command]
pub fn take_pending_deep_links() -> Vec<String> {
    deep_link::take_pending()
}
