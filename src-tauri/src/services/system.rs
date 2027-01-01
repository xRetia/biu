use std::fs;

use tauri::AppHandle;

pub fn write_frontend_log(_app: &AppHandle, level: &str, message: &str) -> Result<(), String> {
    crate::services::logger::write(level, message);
    Ok(())
}

pub fn save_text_file(file_name: &str, content: &str) -> Result<Option<String>, String> {
    let Some(path) = rfd::FileDialog::new().set_file_name(file_name).save_file() else {
        return Ok(None);
    };
    fs::write(&path, content.as_bytes()).map_err(|error| format!("保存文件失败: {:?}", error))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

pub fn download_remote_file(url: &str, file_name: &str) -> Result<Option<String>, String> {
    let agent = crate::services::proxy::agent();
    let lower = url.to_ascii_lowercase();
    let is_bilibili = ["bilibili.com", "bilivideo.com", "hdslb.com", "biliapi.net", "bilivideo.cn", "mountaintoys.cn"]
        .iter()
        .any(|host| lower.contains(host));
    let mut builder = agent
        .get(url)
        .header("User-Agent", crate::services::bili::USER_AGENT);
    if is_bilibili {
        builder = builder
            .header("Referer", "https://www.bilibili.com/")
            .header("Origin", "https://www.bilibili.com");
    }
    let mut response = builder.call().map_err(|error| format!("下载失败: {:?}", error))?;
    if response.status().as_u16() >= 400 {
        return Err(format!("下载失败: HTTP {}", response.status().as_u16()));
    }
    let content_type = response
        .headers()
        .get("content-type")
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let extension = if content_type.contains("png") {
        "png"
    } else if content_type.contains("webp") {
        "webp"
    } else if content_type.contains("gif") {
        "gif"
    } else {
        "jpg"
    };
    let bytes = response
        .body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_to_vec()
        .map_err(|error| format!("读取下载内容失败: {:?}", error))?;
    let suggested = format!("{file_name}.{extension}");
    let Some(path) = rfd::FileDialog::new().set_file_name(&suggested).save_file() else {
        return Ok(None);
    };
    fs::write(&path, &bytes).map_err(|error| format!("保存文件失败: {:?}", error))?;
    Ok(Some(path.to_string_lossy().to_string()))
}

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
    let target = normalized_external_url(url).ok_or_else(|| String::from("不支持的外部链接"))?;
    open_path(&target).map_err(|error| format!("打开外部链接失败: {:?}", error))
}

/// 仅放行 http/https 与 Windows 设置页 URI，避免把任意字符串交给 ShellExecuteW。
fn normalized_external_url(url: &str) -> Option<String> {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    let parsed = tauri::Url::parse(trimmed).ok()?;
    let allowed = match parsed.scheme() {
        "http" | "https" => parsed.host_str().is_some(),
        "ms-settings" => cfg!(target_os = "windows"),
        _ => false,
    };
    allowed.then(|| parsed.as_str().to_string())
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
        return show_file_in_folder_windows(file_path);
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

#[cfg(target_os = "windows")]
fn show_file_in_folder_windows(file_path: &str) -> bool {
    use std::os::windows::process::CommandExt;
    let arg = format!("/select,\"{}\"", file_path);
    let mut command = std::process::Command::new("explorer");
    command.creation_flags(0x08000000);
    command.raw_arg(arg);
    command.spawn().is_ok()
}

#[cfg(not(target_os = "windows"))]
fn show_file_in_folder_windows(_file_path: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::normalized_external_url;

    #[test]
    fn external_url_allows_http_and_https() {
        assert!(normalized_external_url("https://www.bilibili.com/video/BV1xx411c7mD").is_some());
        assert!(normalized_external_url("http://example.com/path?q=1").is_some());
        assert!(normalized_external_url("  https://example.com  ").is_some());
    }

    #[test]
    fn external_url_rejects_local_and_script_schemes() {
        assert!(normalized_external_url("file:///C:/Windows/System32/cmd.exe").is_none());
        assert!(normalized_external_url("C:\\Windows\\System32\\cmd.exe").is_none());
        assert!(normalized_external_url("\\\\attacker\\share\\evil.exe").is_none());
        assert!(normalized_external_url("javascript:alert(1)").is_none());
        assert!(normalized_external_url("vbscript:msgbox(1)").is_none());
        assert!(normalized_external_url("data:text/html,<script>alert(1)</script>").is_none());
        assert!(normalized_external_url("https://example.com\n--flag").is_none());
        assert!(normalized_external_url("").is_none());
        assert!(normalized_external_url("   ").is_none());
    }

    #[test]
    fn external_url_ms_settings_only_on_windows() {
        let allowed = normalized_external_url("ms-settings:apps-volume").is_some();
        assert_eq!(allowed, cfg!(target_os = "windows"));
    }
}
