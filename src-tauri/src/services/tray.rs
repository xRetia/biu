#[cfg(not(target_os = "windows"))]
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager};
#[cfg(target_os = "windows")]
use tauri::{LogicalPosition, WebviewUrl, WebviewWindowBuilder};

use crate::services::windows::{request_app_quit, show_main_window};

const MENU_LABEL: &str = "tray-menu";
#[cfg(target_os = "windows")]
const MENU_WIDTH: f64 = 118.0;
#[cfg(target_os = "windows")]
const MENU_HEIGHT: f64 = 209.0;
#[cfg(target_os = "windows")]
/// 给菜单 CSS 阴影留出的透明边距（四周各 10px），菜单本体尺寸不变
const MENU_SHADOW_PAD: f64 = 10.0;

/// 读取应用设置里的主题模式（light/dark/system，缺省或非法值按 system）。
#[cfg(target_os = "windows")]
fn menu_theme_mode(app: &AppHandle) -> String {
    let value = crate::services::storage::get(app, "app-settings").ok().flatten();
    let mode = value
        .as_ref()
        .and_then(|item| item.pointer("/appSettings/themeMode"))
        .and_then(|item| item.as_str())
        .unwrap_or("system");
    match mode {
        "light" | "dark" => mode.to_string(),
        _ => String::from("system"),
    }
}

/// 设置更新后通知已创建的托盘菜单窗口切换亮暗主题。
pub fn sync_menu_theme(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        if app.get_webview_window(MENU_LABEL).is_some() {
            let _ = app.emit_to(MENU_LABEL, "tray-menu-theme", menu_theme_mode(app));
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

#[cfg(target_os = "windows")]
static MENU_FOCUSED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[cfg(target_os = "windows")]
static MENU_CREATING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

fn toggle_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        } else {
            show_main_window(app);
        }
    }
}

/// 左键点击托盘：与旧 Electron 版一致，关闭迷你播放器并显示/聚焦主窗口（不隐藏）。
fn show_and_focus_main(app: &AppHandle) {
    if let Some(mini) = app.get_webview_window("mini-player") {
        let _ = mini.destroy();
    }
    if let Some(win) = app.get_webview_window("main") {
        if win.is_visible().unwrap_or(false) {
            if !win.is_focused().unwrap_or(false) {
                let _ = win.set_focus();
            }
        } else {
            show_main_window(app);
        }
    }
}

pub fn handle_action(app: &AppHandle, action: &str) {
    match action {
        "close" => close_menu(app),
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
        "quit" => request_app_quit(app),
        _ => {}
    }
}

pub fn close_menu(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MENU_LABEL) {
        #[cfg(target_os = "windows")]
        let _ = win.hide();
        #[cfg(not(target_os = "windows"))]
        let _ = win.destroy();
    }
    #[cfg(target_os = "windows")]
    MENU_FOCUSED.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// 托盘图标沿用旧 Electron 版的 tray.ico / dev.ico；Linux 用 logo.png 缩放到 32px。
fn tray_icon() -> Option<tauri::image::Image<'static>> {
    #[cfg(target_os = "windows")]
    let bytes: &'static [u8] = if cfg!(debug_assertions) {
        include_bytes!("../../icons/dev.ico")
    } else {
        include_bytes!("../../icons/tray.ico")
    };
    #[cfg(not(target_os = "windows"))]
    let bytes: &'static [u8] = include_bytes!("../../icons/logo.png");

    let image = image::load_from_memory(bytes).ok()?.to_rgba8();

    #[cfg(target_os = "windows")]
    let size = {
        use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};
        let size = unsafe { GetSystemMetrics(SM_CXSMICON) };
        if size > 0 {
            size as u32
        } else {
            32
        }
    };
    #[cfg(not(target_os = "windows"))]
    let size = 32u32;

    let resized = image::imageops::resize(&image, size, size, image::imageops::FilterType::Lanczos3);
    Some(tauri::image::Image::new_owned(resized.into_raw(), size, size))
}

#[cfg(not(target_os = "windows"))]
fn native_menu(app: &AppHandle) -> Option<Menu<tauri::Wry>> {
    let build = || -> tauri::Result<Menu<tauri::Wry>> {
        let toggle_play = MenuItem::with_id(app, "toggle_play", "播放/暂停", true, None::<&str>)?;
        let prev = MenuItem::with_id(app, "prev", "上一曲", true, None::<&str>)?;
        let next = MenuItem::with_id(app, "next", "下一曲", true, None::<&str>)?;
        let toggle_window = MenuItem::with_id(app, "toggle_window", "显示/隐藏界面", true, None::<&str>)?;
        let settings = MenuItem::with_id(app, "settings", "设置", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出程序", true, None::<&str>)?;
        Menu::with_items(
            app,
            &[
                &toggle_play,
                &prev,
                &next,
                &toggle_window,
                &PredefinedMenuItem::separator(app)?,
                &settings,
                &quit,
            ],
        )
    };
    match build() {
        Ok(menu) => Some(menu),
        Err(error) => {
            crate::backend_log!("WARN", "[tray] build menu failed: {:?}", error);
            None
        }
    }
}

/// Windows 上使用独立 WebView 弹窗自绘圆角菜单（118×209、8px 圆角，亮/暗主题跟随应用设置），
/// 避免 Tauri 原生菜单在不同系统版本下外观不一致。
/// 窗口首次右键时在独立线程创建（Tauri 文档：Windows 上在事件回调/同步命令里建窗口会死锁），
/// 窗口创建时保持隐藏，`on_page_load` 后显示并聚焦；之后隐藏复用。
#[cfg(target_os = "windows")]
pub fn show_menu_at(app: &AppHandle, x: f64, y: f64) {
    let monitor = app
        .monitor_from_point(x, y)
        .ok()
        .flatten()
        .or_else(|| app.primary_monitor().ok().flatten());
    let (scale, work_x, work_y, work_w, work_h) = if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let area = monitor.work_area();
        (
            scale,
            area.position.x as f64,
            area.position.y as f64,
            area.size.width as f64,
            area.size.height as f64,
        )
    } else {
        (1.0, 0.0, 0.0, 1920.0, 1080.0)
    };

    // 与系统托盘菜单一致：贴着鼠标左对齐、优先显示在鼠标上方，贴边时收回到工作区内。
    let menu_w = MENU_WIDTH * scale;
    let menu_h = MENU_HEIGHT * scale;
    let mut left = x - 4.0 * scale;
    let mut top = y + 2.0 * scale - menu_h;
    if top < work_y {
        top = y + 4.0 * scale;
    }
    let max_left = (work_x + work_w - menu_w).max(work_x);
    let max_top = (work_y + work_h - menu_h).max(work_y);
    left = left.clamp(work_x, max_left);
    top = top.clamp(work_y, max_top);
    let logical_left = left / scale;
    let logical_top = top / scale;
    let window_left = logical_left - MENU_SHADOW_PAD;
    let window_top = logical_top - MENU_SHADOW_PAD;

    MENU_FOCUSED.store(false, std::sync::atomic::Ordering::SeqCst);

    if let Some(win) = app.get_webview_window(MENU_LABEL) {
        let _ = win.set_position(LogicalPosition::new(window_left, window_top));
        // 菜单窗口复用，显示前把当前主题同步给页面，避免残留旧主题
        let _ = app.emit_to(MENU_LABEL, "tray-menu-theme", menu_theme_mode(app));
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    if MENU_CREATING
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_err()
    {
        return;
    }

    let app_handle = app.clone();
    std::thread::spawn(move || {
        let builder = WebviewWindowBuilder::new(
            &app_handle,
            MENU_LABEL,
            WebviewUrl::App("index.html#/tray-menu".into()),
        )
        .title("Biu")
        .inner_size(MENU_WIDTH + MENU_SHADOW_PAD * 2.0, MENU_HEIGHT + MENU_SHADOW_PAD * 2.0)
        .position(window_left, window_top)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(false)
        .additional_browser_args(&crate::services::windows::browser_args())
        .on_page_load(|win, _| {
            let _ = win.show();
            let _ = win.set_focus();
            MENU_CREATING.store(false, std::sync::atomic::Ordering::SeqCst);
        });

        if let Err(error) = builder.build() {
            crate::backend_log!("WARN", "[tray] create menu window failed: {:?}", error);
            MENU_CREATING.store(false, std::sync::atomic::Ordering::SeqCst);
            return;
        }
        // 页面加载失败时 on_page_load 不会触发，兜底释放创建标志，避免托盘菜单永久无法打开
        std::thread::spawn(|| {
            std::thread::sleep(std::time::Duration::from_secs(10));
            MENU_CREATING.store(false, std::sync::atomic::Ordering::SeqCst);
        });
    });
}

#[cfg(target_os = "windows")]
pub fn on_menu_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    match event {
        tauri::WindowEvent::Focused(true) => {
            MENU_FOCUSED.store(true, std::sync::atomic::Ordering::SeqCst);
        }
        tauri::WindowEvent::Focused(false) => {
            if MENU_FOCUSED.swap(false, std::sync::atomic::Ordering::SeqCst) {
                let window = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_millis(200));
                    if !window.is_focused().unwrap_or(false) {
                        let _ = window.hide();
                    }
                });
            }
        }
        tauri::WindowEvent::Destroyed => {
            MENU_FOCUSED.store(false, std::sync::atomic::Ordering::SeqCst);
            MENU_CREATING.store(false, std::sync::atomic::Ordering::SeqCst);
        }
        _ => {}
    }
}

#[cfg(not(target_os = "windows"))]
pub fn on_menu_window_event(_window: &tauri::Window, _event: &tauri::WindowEvent) {}

pub fn setup(app: &AppHandle) {
    if cfg!(target_os = "macos") {
        return;
    }

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .tooltip("Biu")
        .show_menu_on_left_click(false);

    #[cfg(not(target_os = "windows"))]
    {
        let Some(menu) = native_menu(app) else {
            return;
        };
        builder = builder
            .menu(&menu)
            .on_menu_event(|app, event| handle_action(app, event.id.as_ref()));
    }

    builder = builder.on_tray_icon_event(|tray, event| {
        if let TrayIconEvent::Click {
            button,
            button_state: MouseButtonState::Up,
            position,
            ..
        } = event
        {
            match button {
                MouseButton::Left => show_and_focus_main(tray.app_handle()),
                MouseButton::Right => {
                    #[cfg(target_os = "windows")]
                    show_menu_at(tray.app_handle(), position.x, position.y);
                    #[cfg(not(target_os = "windows"))]
                    let _ = position;
                }
                _ => {}
            }
        }
    });

    if let Some(icon) = tray_icon() {
        builder = builder.icon(icon);
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    if let Err(error) = builder.build(app) {
        crate::backend_log!("WARN", "[tray] create tray failed: {:?}", error);
    }

}
