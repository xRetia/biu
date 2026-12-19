pub fn open_path(target: &str) -> Result<(), String> {
    if cfg!(target_os = "windows") {
        return windows_open(target);
    }
    let result = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(target).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(target).spawn()
    };
    result
        .map(|_| ())
        .map_err(|error| format!("打开失败: {:?}", error))
}

#[cfg(target_os = "windows")]
fn windows_open(target: &str) -> Result<(), String> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    let to_wide = |value: &str| -> Vec<u16> {
        OsStr::new(value)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect()
    };
    let file = to_wide(target);
    let result = unsafe {
        ShellExecuteW(
            None,
            PCWSTR::null(),
            PCWSTR(file.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNORMAL,
        )
    };
    if result.0 as usize > 32 {
        Ok(())
    } else {
        Err(format!("打开失败: code {}", result.0 as usize))
    }
}

#[cfg(not(target_os = "windows"))]
fn windows_open(_target: &str) -> Result<(), String> {
    Err(String::from("unsupported"))
}

pub fn open_external(url: &str) -> Result<(), String> {
    open_path(url).map_err(|error| format!("打开外部链接失败: {:?}", error))
}

pub fn select_directory(title: Option<String>) -> Option<String> {
    let mut dialog = rfd::FileDialog::new();
    if let Some(title) = title {
        dialog = dialog.set_title(&title);
    }
    dialog
        .pick_folder()
        .map(|path| path.to_string_lossy().to_string())
}

pub fn select_file() -> Option<String> {
    rfd::FileDialog::new()
        .pick_file()
        .map(|path| path.to_string_lossy().to_string())
}

pub fn show_file_in_folder(file_path: &str) -> bool {
    let path = std::path::Path::new(file_path);
    if !path.exists() {
        return false;
    }
    if cfg!(target_os = "windows") {
        use std::os::windows::process::CommandExt;
        let arg = format!("/select,\"{}\"", file_path);
        return std::process::Command::new("explorer")
            .arg(arg)
            .creation_flags(0x08000000)
            .spawn()
            .is_ok();
    }
    if cfg!(target_os = "macos") {
        return std::process::Command::new("open")
            .args(["-R", file_path])
            .spawn()
            .is_ok();
    }
    let parent = path.parent().map(|parent| parent.to_string_lossy().to_string());
    match parent {
        Some(parent) => open_path(&parent).is_ok(),
        None => false,
    }
}
