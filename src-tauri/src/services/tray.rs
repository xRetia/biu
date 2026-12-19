use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};

use crate::services::windows::show_main_window;

fn toggle_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show_main_window(app);
        }
    }
}

pub fn setup(app: &AppHandle) {
    if cfg!(target_os = "macos") {
        return;
    }

    let menu = (|| -> tauri::Result<Menu<tauri::Wry>> {
        let toggle_play = MenuItem::with_id(app, "toggle_play", "播放/暂停", true, None::<&str>)?;
        let prev = MenuItem::with_id(app, "prev", "上一曲", true, None::<&str>)?;
        let next = MenuItem::with_id(app, "next", "下一曲", true, None::<&str>)?;
        let toggle_window = MenuItem::with_id(app, "toggle_window", "显示/隐藏界面", true, None::<&str>)?;
        let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
        Menu::with_items(
            app,
            &[
                &toggle_play,
                &prev,
                &next,
                &PredefinedMenuItem::separator(app)?,
                &toggle_window,
                &settings,
                &PredefinedMenuItem::separator(app)?,
                &quit,
            ],
        )
    })();

    let menu = match menu {
        Ok(menu) => menu,
        Err(error) => {
            eprintln!("[tray] build menu failed: {:?}", error);
            return;
        }
    };

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("Biu")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "toggle_play" => {
                let _ = app.emit_to("main", "player-command", "toggle");
            }
            "prev" => {
                let _ = app.emit_to("main", "player-command", "prev");
            }
            "next" => {
                let _ = app.emit_to("main", "player-command", "next");
            }
            "toggle_window" => toggle_main_window(app),
            "settings" => {
                show_main_window(app);
                let _ = app.emit_to("main", "navigate", "/settings");
            }
            "quit" => {
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                toggle_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    if let Err(error) = builder.build(app) {
        eprintln!("[tray] create tray failed: {:?}", error);
    }
}
