use std::sync::Mutex;

use tauri::{AppHandle, Emitter};

use crate::services::windows::show_main_window;

const MAIN_LABEL: &str = "main";
const MAX_LINKS: usize = 8;
const MAX_URL_LEN: usize = 2048;

static PENDING: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// 校验并规范化深链：`biu://add?type=fav|bbp&id=...` 或 `biu://room?host=...&port=...&room=...&invite=...`
pub fn normalize_deep_link(raw: &str) -> Option<String> {
    let value = raw.trim().trim_matches('"');
    if value.is_empty() || value.len() > MAX_URL_LEN {
        return None;
    }

    if let Some(query) = value
        .strip_prefix("biu://room?")
        .or_else(|| value.strip_prefix("biu://room/?"))
    {
        return normalize_room_deep_link(value, query);
    }

    let query = value
        .strip_prefix("biu://add?")
        .or_else(|| value.strip_prefix("biu://add/?"))?;
    let mut kind: Option<&str> = None;
    let mut id: Option<&str> = None;

    for pair in query.split('&') {
        let (key, val) = pair.split_once('=')?;
        match key {
            "type" => {
                if kind.is_some() {
                    return None;
                }
                kind = Some(val);
            }
            "id" => {
                if id.is_some() {
                    return None;
                }
                id = Some(val);
            }
            _ => return None,
        }
    }

    let id = id?;
    match kind? {
        "fav" => {
            if id.is_empty()
                || id.len() > 15
                || !id.bytes().all(|byte| byte.is_ascii_digit())
                || id.bytes().all(|byte| byte == b'0')
            {
                return None;
            }
            Some(value.to_string())
        }
        "bbp" => {
            if id.is_empty()
                || id.len() > 64
                || !id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
            {
                return None;
            }
            Some(value.to_string())
        }
        _ => None,
    }
}

fn decode_ascii_percent(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
            let byte = u8::from_str_radix(hex, 16).ok()?;
            if !byte.is_ascii() {
                return None;
            }
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn valid_room_host(value: &str) -> Option<bool> {
    let host = decode_ascii_percent(value)?;
    let host = host.trim();
    if host.is_empty() || host.len() > 128 {
        return None;
    }

    let lower = host.to_ascii_lowercase();
    let ws_scheme = ["wss://", "ws://"]
        .iter()
        .find(|scheme| lower.starts_with(**scheme))
        .and_then(|scheme| host.get(scheme.len()..));
    match ws_scheme {
        Some(authority) => {
            let valid = !authority.is_empty()
                && authority.bytes().all(|byte| {
                    byte.is_ascii_alphanumeric()
                        || matches!(byte, b'.' | b'_' | b'-' | b':' | b'[' | b']')
                });
            valid.then_some(true)
        }
        None => {
            let valid = host
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b':'));
            valid.then_some(false)
        }
    }
}

/// 校验一起听房间邀请深链；参数在链接里已做 URL 编码，这里只接受 ASCII 可见字符
fn normalize_room_deep_link(value: &str, query: &str) -> Option<String> {
    if query.is_empty() {
        return None;
    }
    let mut host: Option<&str> = None;
    let mut port: Option<&str> = None;
    let mut room: Option<&str> = None;
    let mut password: Option<&str> = None;
    let mut invite: Option<&str> = None;

    for pair in query.split('&') {
        let (key, val) = pair.split_once('=')?;
        let slot = match key {
            "host" => &mut host,
            "port" => &mut port,
            "room" => &mut room,
            "password" => &mut password,
            "invite" => &mut invite,
            _ => return None,
        };
        if slot.is_some() {
            return None;
        }
        *slot = Some(val);
    }

    let host = host?;
    let is_ws_host = valid_room_host(host)?;
    let room = room?;
    if !is_ws_host {
        let port = port?;
        if port.is_empty()
            || port.len() > 5
            || !port.bytes().all(|byte| byte.is_ascii_digit())
            || port
                .parse::<u32>()
                .map(|number| number == 0 || number > 65535)
                .unwrap_or(true)
        {
            return None;
        }
    }
    if room.is_empty() || room.len() > 400 || !room.bytes().all(|byte| byte.is_ascii_graphic()) {
        return None;
    }
    if let Some(password) = password {
        if password.len() > 256 || !password.bytes().all(|byte| byte.is_ascii_graphic()) {
            return None;
        }
    }
    if let Some(invite) = invite {
        if invite.len() > 128 || !invite.bytes().all(|byte| byte.is_ascii_graphic()) {
            return None;
        }
    }
    Some(value.to_string())
}

fn enqueue(link: String) {
    let Ok(mut pending) = PENDING.lock() else {
        return;
    };
    pending.retain(|item| item != &link);
    pending.push(link);
    if pending.len() > MAX_LINKS {
        let overflow = pending.len() - MAX_LINKS;
        pending.drain(0..overflow);
    }
}

pub fn take_pending() -> Vec<String> {
    PENDING
        .lock()
        .map(|mut pending| std::mem::take(&mut *pending))
        .unwrap_or_default()
}

fn dispatch_link(app: &AppHandle, link: String) {
    enqueue(link.clone());
    show_main_window(app);
    let _ = app.emit_to(MAIN_LABEL, "deep-link", link);
}

/// 处理命令行参数中的深链；返回是否包含有效深链
pub fn handle_args(app: &AppHandle, args: &[String]) -> bool {
    let mut handled = false;
    for arg in args {
        if let Some(link) = normalize_deep_link(arg) {
            handled = true;
            dispatch_link(app, link);
        }
    }
    handled
}

/// 冷启动时收集命令行参数中的深链，等待前端启动后主动取走
pub fn handle_startup_args(app: &AppHandle) {
    let args: Vec<String> = std::env::args().collect();
    let mut has_deep_link = false;
    for arg in &args {
        if let Some(link) = normalize_deep_link(arg) {
            has_deep_link = true;
            enqueue(link);
        }
    }
    if has_deep_link {
        show_main_window(app);
    }
}

#[cfg(target_os = "macos")]
pub fn handle_urls(app: &AppHandle, urls: &[String]) {
    for url in urls {
        if let Some(link) = normalize_deep_link(url) {
            dispatch_link(app, link);
        }
    }
}

/// 确保 `biu://` 协议已注册（Windows 便携版与 Linux AppImage 等未经过安装器时兜底）
pub fn register_protocol() {
    #[cfg(target_os = "windows")]
    register_windows_protocol();
    #[cfg(target_os = "linux")]
    register_linux_protocol();
}

#[cfg(target_os = "windows")]
fn register_windows_protocol() {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let exe = exe.to_string_lossy().to_string();
    let command = format!("\"{exe}\" \"%1\"");

    if query_windows_protocol_command().as_deref() == Some(command.as_str()) {
        return;
    }

    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Classes\biu",
            "/ve",
            "/d",
            "URL:Biu Protocol",
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Classes\biu",
            "/v",
            "URL Protocol",
            "/d",
            "",
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Classes\biu\DefaultIcon",
            "/ve",
            "/d",
            &format!("\"{exe}\",0"),
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    let _ = Command::new("reg")
        .args([
            "add",
            r"HKCU\Software\Classes\biu\shell\open\command",
            "/ve",
            "/d",
            &command,
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
}

#[cfg(target_os = "windows")]
fn query_windows_protocol_command() -> Option<String> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = Command::new("reg")
        .args([
            "query",
            r"HKCU\Software\Classes\biu\shell\open\command",
            "/ve",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let bytes = &output.stdout;
    let (chunks, _) = bytes.as_chunks::<2>();
    let utf16: Vec<u16> = chunks
        .iter()
        .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
        .collect();
    let decoded = String::from_utf16_lossy(&utf16);
    let text = if decoded.contains("REG_SZ") {
        decoded
    } else {
        String::from_utf8_lossy(bytes).to_string()
    };
    let line = text.lines().find(|line| line.contains("REG_SZ"))?;
    let value = line.split("REG_SZ").nth(1)?.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

#[cfg(target_os = "linux")]
fn register_linux_protocol() {
    use std::path::PathBuf;
    use std::process::Command;

    // AppImage 运行时 current_exe() 指向 /tmp/.mount_* 的临时挂载点，重启后失效；
    // 优先用 AppImage 注入的环境变量定位真实入口，再回退 current_exe()。
    let exe_path = std::env::var_os("APPIMAGE")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("APPDIR")
                .filter(|value| !value.is_empty())
                .map(|dir| PathBuf::from(&dir).join("AppRun"))
        })
        .or_else(|| std::env::current_exe().ok());
    let Some(exe_path) = exe_path else {
        return;
    };
    let Some(home) = std::env::var_os("HOME") else {
        return;
    };

    let apps_dir = PathBuf::from(&home).join(".local/share/applications");
    if std::fs::create_dir_all(&apps_dir).is_err() {
        return;
    }

    let exe = exe_path.to_string_lossy();
    let exec_path = if exe.contains(' ') {
        format!("\"{exe}\"")
    } else {
        exe.to_string()
    };
    let content = format!(
        "[Desktop Entry]\nType=Application\nName=Biu\nExec={exec_path} %u\nTerminal=false\nNoDisplay=true\nMimeType=x-scheme-handler/biu;\n"
    );
    let desktop_path = apps_dir.join("biu-url-handler.desktop");
    let unchanged = std::fs::read_to_string(&desktop_path)
        .map(|existing| existing == content)
        .unwrap_or(false);
    if !unchanged {
        let _ = std::fs::write(&desktop_path, content);
    }

    let _ = Command::new("xdg-mime")
        .args(["default", "biu-url-handler.desktop", "x-scheme-handler/biu"])
        .output();
}

#[cfg(test)]
mod tests {
    use super::normalize_deep_link;

    #[test]
    fn accepts_fav_and_bbp_links() {
        assert_eq!(
            normalize_deep_link("biu://add?type=fav&id=123456"),
            Some(String::from("biu://add?type=fav&id=123456"))
        );
        assert_eq!(
            normalize_deep_link("\"biu://add?type=bbp&id=Abc_123-x\""),
            Some(String::from("biu://add?type=bbp&id=Abc_123-x"))
        );
        // Windows ShellExecute 会把 biu://add? 规范成 biu://add/?
        assert_eq!(
            normalize_deep_link("biu://add/?type=fav&id=123456"),
            Some(String::from("biu://add/?type=fav&id=123456"))
        );
    }

    #[test]
    fn rejects_invalid_links() {
        assert_eq!(normalize_deep_link(""), None);
        assert_eq!(normalize_deep_link("https://example.com"), None);
        assert_eq!(normalize_deep_link("biu://other?type=fav&id=1"), None);
        assert_eq!(normalize_deep_link("biu://add?type=fav&id=abc"), None);
        assert_eq!(normalize_deep_link("biu://add?type=fav&id=000"), None);
        assert_eq!(normalize_deep_link("biu://add?type=bbp&id=abc%20def"), None);
        assert_eq!(normalize_deep_link("biu://add?type=fav&id=1&extra=1"), None);
    }

    #[test]
    fn accepts_room_invites() {
        let link = "biu://room?host=syncplay.pl&port=8999&room=%E6%88%BF%E9%97%B4&password=abc";
        assert_eq!(normalize_deep_link(link), Some(String::from(link)));
        // Windows ShellExecute 会把 biu://room? 规范成 biu://room/?
        let link = "biu://room/?host=syncplay.pl&port=8999&room=test";
        assert_eq!(normalize_deep_link(link), Some(String::from(link)));
        let link = "biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=443&room=test";
        assert_eq!(normalize_deep_link(link), Some(String::from(link)));
        let link = "biu://room?host=wss%3A%2F%2Fbiumusic.xyz&room=test";
        assert_eq!(normalize_deep_link(link), Some(String::from(link)));
        let link = "biu://room?host=wss%3A%2F%2Fbiumusic.xyz&port=443&room=test&invite=abc12345";
        assert_eq!(normalize_deep_link(link), Some(String::from(link)));
    }

    #[test]
    fn rejects_invalid_room_invites() {
        assert_eq!(
            normalize_deep_link("biu://room?host=syncplay.pl&port=99999&room=x"),
            None
        );
        assert_eq!(
            normalize_deep_link("biu://room?host=evil%20host&port=8999&room=x"),
            None
        );
        assert_eq!(
            normalize_deep_link("biu://room?host=syncplay.pl&port=8999"),
            None
        );
        assert_eq!(
            normalize_deep_link("biu://room?host=syncplay.pl&port=8999&room="),
            None
        );
        assert_eq!(
            normalize_deep_link("biu://room?host=syncplay.pl&port=8999&room=x&extra=1"),
            None
        );
        assert_eq!(
            normalize_deep_link("biu://room?host=syncplay.pl&port=8999&room=x&invite=a b"),
            None
        );
    }
}
