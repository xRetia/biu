use tauri::{State, Window};

use crate::services::windows::{HitRect, WindowManager};

#[tauri::command]
pub fn window_minimize(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn window_toggle_maximize(window: Window) {
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    } else {
        let _ = window.maximize();
    }
}

#[tauri::command]
pub fn window_close(window: Window) {
    let _ = window.close();
}

#[tauri::command]
pub fn app_quit(app: tauri::AppHandle) {
    crate::services::legacy_ls::flush_pending(&app);
    app.exit(0);
}

#[tauri::command]
pub fn window_is_maximized(window: Window) -> bool {
    window.is_maximized().unwrap_or(false)
}

#[tauri::command]
pub fn window_is_fullscreen(window: Window) -> bool {
    window.is_fullscreen().unwrap_or(false)
}

#[tauri::command]
pub fn update_playback_state(is_playing: bool) {
    crate::services::thumbar::update(is_playing);
}

#[tauri::command]
pub fn window_toggle_devtools(window: tauri::WebviewWindow) {
    #[cfg(debug_assertions)]
    {
        if window.is_devtools_open() {
            window.close_devtools();
        } else {
            window.open_devtools();
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = window;
    }
}

#[tauri::command]
pub async fn toggle_mini_player(state: State<'_, WindowManager>) -> Result<(), String> {
    state.toggle_mini_player();
    Ok(())
}

#[tauri::command]
pub async fn desktop_lyrics_set_visible(
    state: State<'_, WindowManager>,
    visible: bool,
) -> Result<(), String> {
    state.set_desktop_lyrics_visible(visible);
    Ok(())
}

#[tauri::command]
pub fn desktop_lyrics_set_locked(state: State<'_, WindowManager>, locked: bool) {
    state.set_desktop_lyrics_locked(locked);
}

#[tauri::command]
pub fn desktop_lyrics_set_width(state: State<'_, WindowManager>, percent: f64) {
    state.set_desktop_lyrics_width(percent);
}

#[tauri::command]
pub fn desktop_lyrics_set_hit_rect(state: State<'_, WindowManager>, rect: Option<HitRect>) {
    state.set_desktop_lyrics_hit_rect(rect);
}
