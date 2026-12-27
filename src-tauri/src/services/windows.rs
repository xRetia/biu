use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, Runtime,
    WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

use crate::services::storage;

const MAIN_LABEL: &str = "main";
const MINI_LABEL: &str = "mini-player";
const LYRICS_LABEL: &str = "desktop-lyrics";

const LYRICS_STORE: &str = "desktop-lyrics";
const MINI_STORE: &str = "mini-player";
const APP_SETTINGS_STORE: &str = "app-settings";

const LYRICS_HEIGHT: f64 = 244.0;
const SHADOW_GUTTER: f64 = 32.0;
const MIN_LYRICS_WIDTH: f64 = 520.0;
const LYRICS_WIDTH_DEFAULT: f64 = 70.0;
const HIT_POLL_MS: u64 = 60;
const BOUNDS_SAVE_DEBOUNCE: Duration = Duration::from_millis(400);

pub(crate) const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --autoplay-policy=no-user-gesture-required --app-user-model-id=com.biu.music";

pub(crate) fn browser_args() -> String {
    #[cfg(target_os = "windows")]
    if let Some(url) = crate::services::webview_proxy::url() {
        return format!("{BROWSER_ARGS} --proxy-server={url}");
    }
    String::from(BROWSER_ARGS)
}

const MINI_PANEL_WIDTH: f64 = 340.0;
const MINI_PANEL_HEIGHT: f64 = 58.0;
const MINI_GUTTER_X: f64 = 10.0;
const MINI_GUTTER_TOP: f64 = 0.0;
const MINI_GUTTER_BOTTOM: f64 = 20.0;

#[derive(Deserialize, Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HitRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy)]
struct PendingBounds {
    x: i64,
    y: i64,
    at: Instant,
}

#[derive(Default)]
struct LyricsState {
    locked: bool,
    width_percent: f64,
    hit_rect: Option<HitRect>,
    pointer_inside: bool,
    applied_inside: Option<bool>,
    force_emit: bool,
    pending_bounds: Option<PendingBounds>,
    last_saved_bounds: Option<(i64, i64)>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    }
}

fn clamp_width(value: f64) -> f64 {
    if !value.is_finite() {
        return LYRICS_WIDTH_DEFAULT;
    }
    (value / 5.0).round().clamp(6.0, 19.0) * 5.0
}

fn lyrics_window_width(percent: f64, work_width: f64) -> f64 {
    let computed = (work_width * percent / 100.0).round() + SHADOW_GUTTER * 2.0;
    computed.max(MIN_LYRICS_WIDTH).min(work_width)
}

fn with_webview_proxy<'a, R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'a, R, M>,
) -> WebviewWindowBuilder<'a, R, M> {
    #[cfg(not(target_os = "windows"))]
    if let Some(url) = crate::services::proxy::webview_proxy_url_current() {
        return builder.proxy_url(url);
    }
    builder
}

/// Windows 11（build 22000+）支持 DWM 圆角偏好与窗口边框颜色属性。
fn is_windows_11() -> bool {
    #[cfg(target_os = "windows")]
    {
        static IS_WINDOWS_11: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *IS_WINDOWS_11.get_or_init(|| {
            matches!(
                os_info::get().version(),
                os_info::Version::Semantic(_, _, build) if *build >= 22000
            )
        })
    }
    #[cfg(not(target_os = "windows"))]
    {
        false
    }
}

/// 主窗口在 `setup` 中手动创建（配置中 `create: false`），以便注入本地 WebView 代理。
pub fn create_main_window(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let args = browser_args();
    // Win11 保留 tao 的阴影边距并设置 DWM 圆角/阴影；Win10 的阴影边距会被 DWM 画成四周 1px 浅色边框线，维持关闭。
    let use_dwm_chrome = is_windows_11();
    let builder = WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
        .title("Biu")
        .inner_size(1180.0, 760.0)
        .min_inner_size(980.0, 600.0)
        .decorations(false)
        .shadow(use_dwm_chrome)
        .visible(!use_dwm_chrome)
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(false)
        .additional_browser_args(&args);
    let window = with_webview_proxy(builder).build()?;
    if use_dwm_chrome {
        #[cfg(target_os = "windows")]
        apply_windows11_dwm_chrome(&window);
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(window)
}

#[cfg(target_os = "windows")]
fn apply_windows11_dwm_chrome(window: &WebviewWindow) {
    use std::ffi::c_void;

    use windows::Win32::Graphics::Dwm::{
        DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
    };

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    unsafe {
        let corner = DWMWCP_ROUND;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &corner as *const _ as *const c_void,
            std::mem::size_of_val(&corner) as u32,
        );
        // COLORREF 0x00BBGGRR：#eeeeee 三通道相同。让系统 DWM 画 1px 边框，
        // 同时消除 DWMWA_COLOR_NONE 下顶部出现的 1px 异色阴影缝。
        let border: u32 = 0x00EEEEEE;
        let _ = DwmSetWindowAttribute(
            hwnd,
            DWMWA_BORDER_COLOR,
            &border as *const _ as *const c_void,
            std::mem::size_of_val(&border) as u32,
        );
    }
}

pub fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(MAIN_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 退出前先让主窗口保存播放进度并做最后一次 localStorage 同步。
/// 超时后无论前端是否响应都强制退出，避免托盘「退出程序」卡住。
pub fn request_app_quit(app: &AppHandle) {
    let _ = app.emit_to(MAIN_LABEL, "app-quit-requested", ());
    let app_handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(1500));
        app_handle.exit(0);
    });
}

#[derive(Clone)]
pub struct WindowManager {
    app: AppHandle,
    lyrics: Arc<Mutex<LyricsState>>,
}

impl WindowManager {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            lyrics: Arc::new(Mutex::new(LyricsState {
                width_percent: LYRICS_WIDTH_DEFAULT,
                ..Default::default()
            })),
        }
    }

    pub fn start_poller(&self) {
        let manager = self.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(HIT_POLL_MS));
            manager.tick();
        });
    }

    fn work_area(&self) -> (f64, f64, f64, f64) {
        if let Ok(Some(monitor)) = self.app.primary_monitor() {
            let scale = monitor.scale_factor();
            if scale > 0.0 {
                let area = monitor.work_area();
                return (
                    area.position.x as f64 / scale,
                    area.position.y as f64 / scale,
                    area.size.width as f64 / scale,
                    area.size.height as f64 / scale,
                );
            }
        }
        (0.0, 0.0, 1920.0, 1080.0)
    }

    fn read_bounds(&self) -> Option<(f64, f64)> {
        let value = storage::get(&self.app, LYRICS_STORE).ok().flatten()?;
        let bounds = value.get("bounds")?;
        let x = bounds.get("x")?.as_f64()?;
        let y = bounds.get("y")?.as_f64()?;
        Some((x, y))
    }

    fn write_bounds(&self, x: i64, y: i64) {
        let value = json!({ "bounds": { "x": x, "y": y } });
        let _ = storage::set(&self.app, LYRICS_STORE, &value);
    }

    fn read_mini_bounds(&self) -> Option<(f64, f64)> {
        let value = storage::get(&self.app, MINI_STORE).ok().flatten()?;
        let bounds = value.get("bounds")?;
        let x = bounds.get("x")?.as_f64()?;
        let y = bounds.get("y")?.as_f64()?;
        Some((x, y))
    }

    fn write_mini_bounds(&self, x: i64, y: i64) {
        let value = json!({ "bounds": { "x": x, "y": y } });
        let _ = storage::set(&self.app, MINI_STORE, &value);
    }

    fn on_mini_moved(&self, window: &WebviewWindow, position: tauri::PhysicalPosition<i32>) {
        let scale = window.scale_factor().unwrap_or(1.0);
        let x = position.x as f64 / scale;
        let y = position.y as f64 / scale;
        self.write_mini_bounds(x.round() as i64, y.round() as i64);
    }

    fn read_lyrics_settings(&self) -> (bool, f64) {
        let value = storage::get(&self.app, APP_SETTINGS_STORE).ok().flatten();
        let locked = value
            .as_ref()
            .and_then(|item| item.pointer("/appSettings/desktopLyricsLocked"))
            .and_then(|item| item.as_bool())
            .unwrap_or(false);
        let width = value
            .as_ref()
            .and_then(|item| item.pointer("/appSettings/desktopLyricsWidth"))
            .and_then(|item| item.as_f64())
            .unwrap_or(LYRICS_WIDTH_DEFAULT);
        (locked, clamp_width(width))
    }

    pub fn toggle_mini_player(&self) {
        let main = self.app.get_webview_window(MAIN_LABEL);

        if let Some(mini) = self.app.get_webview_window(MINI_LABEL) {
            let _ = mini.destroy();
            if let Some(main) = main {
                let _ = main.show();
                let _ = main.set_focus();
            }
            return;
        }

        if let Some(main) = &main {
            let _ = main.hide();
        }

        let width = MINI_PANEL_WIDTH + MINI_GUTTER_X * 2.0;
        let height = MINI_PANEL_HEIGHT + MINI_GUTTER_TOP + MINI_GUTTER_BOTTOM;

        // 读取上次保存的位置并做防溢出 clamp
        let saved = self.read_mini_bounds();
        let (work_x, work_y, work_width, work_height) = self.work_area();
        let default_x = work_x + ((work_width - width) / 2.0).round();
        let default_y = work_y + ((work_height - height) / 2.0).round();
        let x = saved
            .map(|(value, _)| value)
            .unwrap_or(default_x)
            .clamp(work_x, (work_x + work_width - width).max(work_x));
        let y = saved
            .map(|(_, value)| value)
            .unwrap_or(default_y)
            .clamp(work_y, (work_y + work_height - height).max(work_y));

        let args = browser_args();
        let builder = WebviewWindowBuilder::new(
            &self.app,
            MINI_LABEL,
            WebviewUrl::App("index.html?gutter=0,10,20#/mini-player".into()),
        )
        .title("Biu Mini Player")
        .inner_size(width, height)
        .position(x, y)
        .resizable(false)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .maximizable(false)
        .focused(true)
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(false)
        .additional_browser_args(&args);
        let builder = with_webview_proxy(builder);

        match builder.build() {
            Ok(win) => {
                let manager = self.clone();
                let win_clone = win.clone();
                win.on_window_event(move |event| match event {
                    tauri::WindowEvent::Moved(position) => {
                        manager.on_mini_moved(&win_clone, *position);
                    }
                    _ => {}
                });
                let _ = win.set_focus();
            }
            Err(error) => {
                crate::backend_log!("WARN", "[windows] create mini player failed: {:?}", error);
                if let Some(main) = main {
                    let _ = main.show();
                }
            }
        }
    }

    pub fn set_desktop_lyrics_visible(&self, visible: bool) {
        if visible {
            self.show_desktop_lyrics();
        } else {
            self.destroy_desktop_lyrics();
        }
    }

    fn show_desktop_lyrics(&self) {
        if let Some(win) = self.app.get_webview_window(LYRICS_LABEL) {
            let _ = win.show();
            return;
        }

        let (locked, width_percent) = self.read_lyrics_settings();
        let saved = self.read_bounds();
        {
            let mut state = lock(&self.lyrics);
            state.locked = locked;
            state.width_percent = width_percent;
            state.hit_rect = None;
            state.pointer_inside = false;
            state.applied_inside = None;
            state.force_emit = false;
            state.pending_bounds = None;
            state.last_saved_bounds = saved.map(|(x, y)| (x.round() as i64, y.round() as i64));
        }

        let (work_x, work_y, work_width, work_height) = self.work_area();
        let width = lyrics_window_width(width_percent, work_width);
        let height = LYRICS_HEIGHT;
        let default_x = work_x + ((work_width - width) / 2.0).round();
        let default_y = work_y + work_height - height - 24.0;
        let x = saved
            .map(|(value, _)| value)
            .unwrap_or(default_x)
            .clamp(work_x, work_x + work_width - width);
        let y = saved
            .map(|(_, value)| value)
            .unwrap_or(default_y)
            .clamp(work_y, work_y + work_height - height);

        let args = browser_args();
        let builder = WebviewWindowBuilder::new(
            &self.app,
            LYRICS_LABEL,
            WebviewUrl::App("index.html#/desktop-lyrics".into()),
        )
        .title("Biu Desktop Lyrics")
        .inner_size(width, height)
        .position(x, y)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .focused(false)
        .focusable(false)
        .visible(false)
        .browser_accelerator_keys(false)
        .zoom_hotkeys_enabled(false)
        .additional_browser_args(&args)
        .on_page_load(|win, _| {
            let _ = win.show();
        });
        let builder = with_webview_proxy(builder);

        let win = match builder.build() {
            Ok(win) => win,
            Err(error) => {
                crate::backend_log!("WARN", "[windows] create desktop lyrics failed: {:?}", error);
                let mut state = lock(&self.lyrics);
                state.applied_inside = None;
                return;
            }
        };

        let _ = win.set_ignore_cursor_events(true);

        let manager = self.clone();
        let win_clone = win.clone();
        win.on_window_event(move |event| match event {
            tauri::WindowEvent::Moved(position) => {
                manager.on_lyrics_moved(&win_clone, *position);
            }
            tauri::WindowEvent::Destroyed => {
                manager.on_lyrics_destroyed();
            }
            _ => {}
        });

        self.tick();
    }

    fn destroy_desktop_lyrics(&self) {
        if let Some(win) = self.app.get_webview_window(LYRICS_LABEL) {
            let _ = win.destroy();
        }
        let mut state = lock(&self.lyrics);
        state.hit_rect = None;
        state.pointer_inside = false;
        state.applied_inside = None;
        state.force_emit = false;
    }

    fn on_lyrics_moved(&self, win: &WebviewWindow, position: PhysicalPosition<i32>) {
        let scale = win.scale_factor().unwrap_or(1.0);
        let x = (position.x as f64 / scale).round() as i64;
        let y = (position.y as f64 / scale).round() as i64;
        lock(&self.lyrics).pending_bounds = Some(PendingBounds {
            x,
            y,
            at: Instant::now(),
        });
    }

    fn on_lyrics_destroyed(&self) {
        self.flush_pending_bounds(true);
        let mut state = lock(&self.lyrics);
        state.hit_rect = None;
        state.pointer_inside = false;
        state.applied_inside = None;
        state.force_emit = false;
        state.pending_bounds = None;
    }

    fn flush_pending_bounds(&self, force: bool) {
        let target = {
            let mut state = lock(&self.lyrics);
            let Some(pending) = state.pending_bounds else {
                return;
            };
            if !force && pending.at.elapsed() < BOUNDS_SAVE_DEBOUNCE {
                return;
            }
            state.pending_bounds = None;
            if state.last_saved_bounds == Some((pending.x, pending.y)) {
                return;
            }
            state.last_saved_bounds = Some((pending.x, pending.y));
            (pending.x, pending.y)
        };
        self.write_bounds(target.0, target.1);
    }

    fn pointer_in_rect(&self, win: &WebviewWindow, rect: Option<HitRect>) -> bool {
        let Some(rect) = rect else {
            return false;
        };
        let Ok(cursor) = self.app.cursor_position() else {
            return false;
        };
        let Ok(position) = win.outer_position() else {
            return false;
        };
        let scale = win.scale_factor().unwrap_or(1.0);
        if scale <= 0.0 {
            return false;
        }
        let local_x = (cursor.x - position.x as f64) / scale;
        let local_y = (cursor.y - position.y as f64) / scale;
        local_x >= rect.x
            && local_x <= rect.x + rect.width
            && local_y >= rect.y
            && local_y <= rect.y + rect.height
    }

    fn tick(&self) {
        self.flush_pending_bounds(false);

        let Some(win) = self.app.get_webview_window(LYRICS_LABEL) else {
            let mut state = lock(&self.lyrics);
            if state.applied_inside.is_some() || state.pointer_inside || state.force_emit {
                state.applied_inside = None;
                state.pointer_inside = false;
                state.force_emit = false;
            }
            return;
        };

        let (locked, rect, applied, force) = {
            let state = lock(&self.lyrics);
            (
                state.locked,
                state.hit_rect,
                state.applied_inside,
                state.force_emit,
            )
        };

        let inside = if locked {
            false
        } else {
            self.pointer_in_rect(&win, rect)
        };
        let changed = applied != Some(inside) || force;
        {
            let mut state = lock(&self.lyrics);
            state.pointer_inside = inside;
            if changed {
                state.applied_inside = Some(inside);
                state.force_emit = false;
            }
        }
        if changed {
            let _ = win.set_ignore_cursor_events(!inside);
            let _ = self
                .app
                .emit_to(LYRICS_LABEL, "desktop-lyrics-hit", inside);
        }
    }

    pub fn set_desktop_lyrics_locked(&self, locked: bool) {
        {
            let mut state = lock(&self.lyrics);
            state.locked = locked;
            if locked {
                state.pointer_inside = false;
            }
        }
        self.tick();
    }

    pub fn set_desktop_lyrics_width(&self, percent: f64) {
        let next = clamp_width(percent);
        {
            let mut state = lock(&self.lyrics);
            state.width_percent = next;
        }

        let Some(win) = self.app.get_webview_window(LYRICS_LABEL) else {
            return;
        };
        let (work_x, _, work_width, _) = self.work_area();
        let width = lyrics_window_width(next, work_width);
        let height = LYRICS_HEIGHT;
        let scale = win.scale_factor().unwrap_or(1.0);
        let Ok(position) = win.outer_position() else {
            return;
        };
        let current_x = position.x as f64 / scale;
        let current_y = position.y as f64 / scale;
        let old_width = win
            .outer_size()
            .map(|size| size.width as f64 / scale)
            .unwrap_or(width);
        let center_x = current_x + old_width / 2.0;
        let x = (center_x - width / 2.0)
            .round()
            .clamp(work_x, (work_x + work_width - width).max(work_x));

        let _ = win.set_size(LogicalSize::new(width, height));
        let _ = win.set_position(LogicalPosition::new(x, current_y));

        let saved = (x.round() as i64, current_y.round() as i64);
        {
            let mut state = lock(&self.lyrics);
            state.pending_bounds = None;
            state.last_saved_bounds = Some(saved);
        }
        self.write_bounds(saved.0, saved.1);
    }

    pub fn set_desktop_lyrics_hit_rect(&self, rect: Option<HitRect>) {
        let sanitized = rect.filter(|item| {
            item.x.is_finite()
                && item.y.is_finite()
                && item.width.is_finite()
                && item.height.is_finite()
                && item.width > 0.0
                && item.height > 0.0
        });
        {
            let mut state = lock(&self.lyrics);
            state.hit_rect = sanitized;
            state.force_emit = true;
        }
        self.tick();
    }
}
