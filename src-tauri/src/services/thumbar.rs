use tauri::AppHandle;

#[cfg(not(windows))]
pub fn setup(_app: &AppHandle) {}

#[cfg(not(windows))]
pub fn update(_is_playing: bool) {}

#[cfg(windows)]
mod platform {
    use std::ffi::c_void;
    use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    use tauri::{AppHandle, Emitter, Manager};
    use windows::core::IUnknown;
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        CreateBitmap, CreateDIBSection, DeleteObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB,
        DIB_RGB_COLORS, HBITMAP, HGDIOBJ,
    };
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};
    use windows::Win32::UI::Shell::{
        ITaskbarList3, TaskbarList, THUMBBUTTON, THUMBBUTTONFLAGS, THUMBBUTTONMASK, THBF_ENABLED,
        THB_FLAGS, THB_ICON, THB_TOOLTIP, THBN_CLICKED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallWindowProcW, CreateIconIndirect, DefWindowProcW, SetWindowLongPtrW, GWLP_WNDPROC,
        HICON, ICONINFO, WNDPROC,
    };

    const WM_COMMAND: u32 = 0x0111;

    const ICON_PREV: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/icons/win/prev.png"
    ));
    const ICON_NEXT: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/icons/win/next.png"
    ));
    const ICON_PLAY: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/icons/win/play.png"
    ));
    const ICON_PAUSE: &[u8] = include_bytes!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/icons/win/pause.png"
    ));

    static APP: OnceLock<AppHandle> = OnceLock::new();
    static BUTTON_HWND: AtomicIsize = AtomicIsize::new(0);
    static OLD_PROC: AtomicIsize = AtomicIsize::new(0);
    static ADDED: AtomicBool = AtomicBool::new(false);
    static ICONS: Mutex<[isize; 4]> = Mutex::new([0; 4]);

    fn png_to_hicon(bytes: &[u8]) -> Option<HICON> {
        let image = image::load_from_memory(bytes).ok()?.to_rgba8();
        let (width, height) = image.dimensions();
        if width == 0 || height == 0 {
            return None;
        }
        unsafe {
            let header = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let color =
                CreateDIBSection(None, &header, DIB_RGB_COLORS, &mut bits, None, 0).ok()?;
            if bits.is_null() {
                let _ = DeleteObject(HGDIOBJ(color.0));
                return None;
            }
            let pixels =
                std::slice::from_raw_parts_mut(bits as *mut u32, (width * height) as usize);
            for (index, pixel) in image.pixels().enumerate() {
                let [r, g, b, a] = pixel.0;
                let alpha = a as u32;
                let pr = (r as u32 * alpha) / 255;
                let pg = (g as u32 * alpha) / 255;
                let pb = (b as u32 * alpha) / 255;
                pixels[index] = (alpha << 24) | (pr << 16) | (pg << 8) | pb;
            }
            let mask: HBITMAP = CreateBitmap(width as i32, height as i32, 1, 1, None);
            let info = ICONINFO {
                fIcon: true.into(),
                xHotspot: 0,
                yHotspot: 0,
                hbmMask: mask,
                hbmColor: color,
            };
            let icon = CreateIconIndirect(&info).ok();
            let _ = DeleteObject(HGDIOBJ(color.0));
            let _ = DeleteObject(HGDIOBJ(mask.0));
            icon
        }
    }

    fn icons() -> [HICON; 4] {
        let mut guard = match ICONS.lock() {
            Ok(guard) => guard,
            Err(error) => error.into_inner(),
        };
        if guard[0] == 0 {
            let sources = [ICON_PREV, ICON_NEXT, ICON_PLAY, ICON_PAUSE];
            for (index, source) in sources.iter().enumerate() {
                if let Some(icon) = png_to_hicon(source) {
                    guard[index] = icon.0 as isize;
                }
            }
        }
        [
            HICON(guard[0] as *mut c_void),
            HICON(guard[1] as *mut c_void),
            HICON(guard[2] as *mut c_void),
            HICON(guard[3] as *mut c_void),
        ]
    }

    fn make_button(id: u32, icon: HICON, tip: &str) -> THUMBBUTTON {
        let mut buffer = [0u16; 260];
        for (index, unit) in tip.encode_utf16().take(259).enumerate() {
            buffer[index] = unit;
        }
        THUMBBUTTON {
            dwMask: THUMBBUTTONMASK(THB_ICON.0 | THB_TOOLTIP.0 | THB_FLAGS.0),
            iId: id,
            iBitmap: 0,
            hIcon: icon,
            szTip: buffer,
            dwFlags: THUMBBUTTONFLAGS(THBF_ENABLED.0),
        }
    }

    fn build_buttons(is_playing: bool) -> [THUMBBUTTON; 3] {
        let loaded = icons();
        [
            make_button(0, loaded[0], "上一首"),
            make_button(
                1,
                if is_playing { loaded[3] } else { loaded[2] },
                if is_playing { "暂停" } else { "播放" },
            ),
            make_button(2, loaded[1], "下一曲"),
        ]
    }

    unsafe extern "system" fn wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_COMMAND {
            let id = (wparam.0 & 0xFFFF) as u32;
            let notification = ((wparam.0 >> 16) & 0xFFFF) as u32;
            if notification == THBN_CLICKED && id <= 2 {
                if let Some(app) = APP.get() {
                    let command = match id {
                        0 => "prev",
                        1 => "toggle",
                        _ => "next",
                    };
                    let _ = app.emit_to("main", "player-command", command);
                    return LRESULT(0);
                }
            }
        }
        let old = OLD_PROC.load(Ordering::SeqCst);
        if old != 0 {
            let old_proc: WNDPROC = std::mem::transmute::<isize, WNDPROC>(old);
            return CallWindowProcW(old_proc, hwnd, msg, wparam, lparam);
        }
        unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) }
    }

    fn ensure_subclass(hwnd: HWND) {
        let existing = BUTTON_HWND.load(Ordering::SeqCst);
        if existing == hwnd.0 as isize && existing != 0 {
            return;
        }
        unsafe {
            let new_proc: WNDPROC = Some(wndproc);
            let new_addr = new_proc.map(|f| f as usize as isize).unwrap_or(0);
            let old = SetWindowLongPtrW(hwnd, GWLP_WNDPROC, new_addr);
            if old != 0 {
                OLD_PROC.store(old, Ordering::SeqCst);
                BUTTON_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
            }
        }
    }

    fn add_buttons(hwnd: HWND, is_playing: bool) -> bool {
        unsafe {
            let taskbar: ITaskbarList3 =
                match CoCreateInstance(&TaskbarList, None::<&IUnknown>, CLSCTX_ALL) {
                    Ok(value) => value,
                    Err(error) => {
                        crate::backend_log!("WARN", "[thumbar] create taskbar list failed: {:?}", error);
                        return false;
                    }
                };
            let buttons = build_buttons(is_playing);
            if !ADDED.load(Ordering::SeqCst) {
                if let Err(error) = taskbar.ThumbBarAddButtons(hwnd, &buttons) {
                    crate::backend_log!("WARN", "[thumbar] add buttons failed: {:?}", error);
                    return false;
                }
                ADDED.store(true, Ordering::SeqCst);
            } else if let Err(error) = taskbar.ThumbBarUpdateButtons(hwnd, &buttons) {
                crate::backend_log!("WARN", "[thumbar] update buttons failed: {:?}", error);
                return false;
            }
            true
        }
    }

    pub fn setup(app: &AppHandle) {
        let _ = APP.set(app.clone());
        if let Some(win) = app.get_webview_window("main") {
            if let Ok(hwnd) = win.hwnd() {
                ensure_subclass(hwnd);
                let _ = add_buttons(hwnd, false);
            }
        }
    }

    pub fn update(is_playing: bool) {
        let address = BUTTON_HWND.load(Ordering::SeqCst);
        if address == 0 {
            if let Some(app) = APP.get() {
                if let Some(win) = app.get_webview_window("main") {
                    if let Ok(hwnd) = win.hwnd() {
                        ensure_subclass(hwnd);
                        let _ = add_buttons(hwnd, is_playing);
                    }
                }
            }
            return;
        }
        let hwnd = HWND(address as *mut c_void);
        let _ = add_buttons(hwnd, is_playing);
    }
}

#[cfg(windows)]
pub fn setup(app: &AppHandle) {
    platform::setup(app);
}

#[cfg(windows)]
pub fn update(is_playing: bool) {
    platform::update(is_playing);
}
