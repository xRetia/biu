use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

const QQ_CONFIG_URLS: [&str; 2] = [
    "https://qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/pcConfig.json",
    "https://im.qq.com/proxy/domain/qq-web.cdn-go.cn/im.qq.com_new/latest/rainbow/pcConfig.json",
];
const QQ_DOWNLOAD_CHUNK: usize = 256 * 1024;
const QQ_PROGRESS_INTERVAL: Duration = Duration::from_millis(400);
const QQ_INSTALL_TIMEOUT: Duration = Duration::from_secs(600);

static QQ_BUSY: AtomicBool = AtomicBool::new(false);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QqOpenResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QqClientStatus {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub downloaded: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

struct QqBusyGuard;

impl Drop for QqBusyGuard {
    fn drop(&mut self) {
        QQ_BUSY.store(false, Ordering::SeqCst);
    }
}

/// 打开 QQ 群链接；未检测到 QQ 客户端时自动下载并启动官方安装包。
pub fn open_or_install(app: &AppHandle, url: &str) -> Result<QqOpenResult, String> {
    let url = url.trim();
    if !(url.starts_with("mqqapi://") || url.starts_with("http://") || url.starts_with("https://")) {
        return Err(String::from("不支持的 QQ 链接"));
    }

    if is_qq_installed() {
        match open_qq_url(url) {
            Ok(()) => {
                return Ok(QqOpenResult {
                    status: String::from("opened"),
                    message: None,
                });
            }
            Err(error) => {
                if find_qq_executable().is_some() {
                    return Err(error);
                }
            }
        }
    }

    if QQ_BUSY.swap(true, Ordering::SeqCst) {
        return Ok(QqOpenResult {
            status: String::from("downloading"),
            message: Some(String::from("正在下载 QQ 客户端安装包，请稍候")),
        });
    }

    let app_handle = app.clone();
    let target_url = url.to_string();
    let spawned = std::thread::Builder::new()
        .name("qq-install".into())
        .spawn(move || {
            let _guard = QqBusyGuard;
            if let Err(error) = run_install_task(&app_handle, &target_url) {
                emit_status(&app_handle, "error", None, None, None, Some(error));
            }
        });

    if let Err(error) = spawned {
        QQ_BUSY.store(false, Ordering::SeqCst);
        return Err(format!("启动 QQ 下载线程失败: {:?}", error));
    }

    Ok(QqOpenResult {
        status: String::from("downloading"),
        message: None,
    })
}

fn run_install_task(app: &AppHandle, url: &str) -> Result<(), String> {
    let config = fetch_config()?;
    let platform = std::env::consts::OS;
    let arch = std::env::consts::ARCH;
    let download_url = select_download_url(&config, platform, arch)
        .ok_or_else(|| String::from("未找到适用于当前平台的 QQ 安装包"))?;

    let dir = installer_dir(app);
    fs::create_dir_all(&dir).map_err(|error| format!("创建 QQ 安装包目录失败: {:?}", error))?;
    let dest = dir.join(installer_file_name(&download_url, platform));

    let need_download = match fs::metadata(&dest) {
        Ok(meta) => meta.len() < 1024 * 1024,
        Err(_) => true,
    };
    if need_download {
        download_file(app, &download_url, &dest)?;
    }

    launch_installer(app, url, &dest)
}

fn fetch_config() -> Result<Value, String> {
    let mut last_error = String::new();
    for url in QQ_CONFIG_URLS {
        let result = crate::services::proxy::agent()
            .get(url)
            .header("User-Agent", concat!("Biu/", env!("CARGO_PKG_VERSION")))
            .call();
        let mut response = match result {
            Ok(response) => response,
            Err(error) => {
                last_error = format!("{:?}", error);
                continue;
            }
        };
        if response.status().as_u16() >= 400 {
            last_error = format!("HTTP {}", response.status().as_u16());
            continue;
        }
        let text = match response.body_mut().read_to_string() {
            Ok(text) => text,
            Err(error) => {
                last_error = format!("{:?}", error);
                continue;
            }
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(value) => return Ok(value),
            Err(error) => last_error = format!("{:?}", error),
        }
    }
    Err(format!("获取 QQ 下载配置失败: {last_error}"))
}

pub fn select_download_url(config: &Value, platform: &str, arch: &str) -> Option<String> {
    fn pick(value: Option<&Value>) -> Option<String> {
        value
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(String::from)
    }

    match platform {
        "windows" => {
            let windows = config.get("Windows")?;
            match arch {
                "aarch64" => pick(windows.get("ntDownloadARMUrl"))
                    .or_else(|| pick(windows.get("ntDownloadUrl")))
                    .or_else(|| pick(windows.get("downloadUrl"))),
                "x86" => pick(windows.get("ntDownloadUrl"))
                    .or_else(|| pick(windows.get("ntDownloadX64Url")))
                    .or_else(|| pick(windows.get("downloadUrl"))),
                _ => pick(windows.get("ntDownloadX64Url"))
                    .or_else(|| pick(windows.get("ntDownloadUrl")))
                    .or_else(|| pick(windows.get("downloadUrl"))),
            }
        }
        "macos" => pick(config.pointer("/macOS/downloadUrl")),
        "linux" => {
            let linux = config.get("Linux")?;
            if arch == "aarch64" {
                pick(linux.pointer("/armDownloadUrl/appimage"))
            } else {
                pick(linux.pointer("/x64DownloadUrl/appimage"))
            }
        }
        _ => None,
    }
}

fn installer_dir(app: &AppHandle) -> PathBuf {
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
        .join("qq-client")
}

fn installer_file_name(url: &str, platform: &str) -> String {
    let raw = url
        .split(['?', '#'])
        .next()
        .unwrap_or(url)
        .rsplit('/')
        .next()
        .unwrap_or("");
    let name: String = raw
        .chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
        .collect();
    if !name.is_empty() {
        return name;
    }
    match platform {
        "windows" => String::from("QQ-installer.exe"),
        "macos" => String::from("QQ-installer.dmg"),
        _ => String::from("QQ-installer.AppImage"),
    }
}

fn download_file(app: &AppHandle, url: &str, dest: &Path) -> Result<(), String> {
    let part = dest.with_extension("part");
    let _ = fs::remove_file(&part);

    let result = (|| -> Result<(), String> {
        let mut response = crate::services::proxy::agent()
            .get(url)
            .header("User-Agent", concat!("Biu/", env!("CARGO_PKG_VERSION")))
            .header("Accept", "application/octet-stream")
            .call()
            .map_err(|error| format!("下载 QQ 安装包失败: {:?}", error))?;
        let status = response.status().as_u16();
        if status >= 400 {
            return Err(format!("下载 QQ 安装包失败: HTTP {status}"));
        }
        let total = response
            .headers()
            .get("content-length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);

        let mut file = fs::File::create(&part).map_err(|error| format!("创建 QQ 安装包失败: {:?}", error))?;
        let mut reader = response.body_mut().as_reader();
        let mut buffer = vec![0u8; QQ_DOWNLOAD_CHUNK];
        let mut downloaded: u64 = 0;
        let mut last_emit = Instant::now();

        emit_status(app, "downloading", Some(0.0), Some(0), Some(total), None);

        loop {
            let read = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) => return Err(format!("读取 QQ 安装包失败: {:?}", error)),
            };
            file.write_all(&buffer[..read])
                .map_err(|error| format!("写入 QQ 安装包失败: {:?}", error))?;
            downloaded += read as u64;

            if last_emit.elapsed() >= QQ_PROGRESS_INTERVAL {
                let percent = if total > 0 {
                    (downloaded as f64 / total as f64 * 100.0).min(100.0)
                } else {
                    0.0
                };
                emit_status(app, "downloading", Some(percent), Some(downloaded), Some(total), None);
                last_emit = Instant::now();
            }
        }

        file.flush().map_err(|error| format!("写入 QQ 安装包失败: {:?}", error))?;
        drop(file);
        fs::rename(&part, dest).map_err(|error| format!("保存 QQ 安装包失败: {:?}", error))?;
        emit_status(app, "downloading", Some(100.0), Some(downloaded), Some(total), None);
        Ok(())
    })();

    if result.is_err() {
        let _ = fs::remove_file(&part);
    }
    result
}

fn open_qq_url(url: &str) -> Result<(), String> {
    if let Err(error) = crate::services::system::open_path(url) {
        if let Some(exe) = find_qq_executable() {
            let mut command = std::process::Command::new(exe);
            command.arg(url);
            command
                .spawn()
                .map_err(|spawn_error| format!("启动 QQ 失败: {:?} ({})", spawn_error, error))?;
            return Ok(());
        }
        return Err(format!("打开 QQ 链接失败: {error}"));
    }
    Ok(())
}

fn emit_status(
    app: &AppHandle,
    status: &str,
    percent: Option<f64>,
    downloaded: Option<u64>,
    total: Option<u64>,
    message: Option<String>,
) {
    let payload = QqClientStatus {
        status: status.to_string(),
        percent,
        downloaded,
        total,
        message,
    };
    let _ = app.emit_to("main", "qq-client-status", payload);
}

fn wait_for_install_and_open(app: &AppHandle, url: &str) -> Result<(), String> {
    let deadline = Instant::now() + QQ_INSTALL_TIMEOUT;
    while Instant::now() < deadline {
        if is_qq_installed() {
            open_qq_url(url)?;
            emit_status(app, "opened", None, None, None, None);
            return Ok(());
        }
        std::thread::sleep(Duration::from_secs(2));
    }
    emit_status(
        app,
        "installed",
        None,
        None,
        None,
        Some(String::from("QQ 安装程序已启动，请完成安装后再次点击加入群聊")),
    );
    Ok(())
}

#[cfg(target_os = "windows")]
fn launch_installer(app: &AppHandle, url: &str, installer: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;

    let mut command = std::process::Command::new(installer);
    command.creation_flags(0x08000000);
    if command.spawn().is_err() {
        crate::services::system::open_path(&installer.to_string_lossy())?;
    }
    emit_status(app, "installing", None, None, None, None);
    wait_for_install_and_open(app, url)
}

#[cfg(target_os = "macos")]
fn launch_installer(app: &AppHandle, url: &str, installer: &Path) -> Result<(), String> {
    emit_status(app, "installing", None, None, None, None);

    let mount = std::env::temp_dir().join(format!("biu-qq-dmg-{}", std::process::id()));
    let _ = fs::remove_dir_all(&mount);
    fs::create_dir_all(&mount).map_err(|error| format!("创建 QQ 挂载目录失败: {:?}", error))?;

    let attached = std::process::Command::new("hdiutil")
        .args(["attach", "-nobrowse", "-noautoopen", "-mountpoint"])
        .arg(&mount)
        .arg(installer)
        .status()
        .map(|status| status.success())
        .unwrap_or(false);

    if attached {
        let app_bundle = fs::read_dir(&mount).ok().and_then(|entries| {
            entries.filter_map(Result::ok).map(|entry| entry.path()).find(|path| {
                path.extension()
                    .and_then(|ext| ext.to_str())
                    .map(|ext| ext.eq_ignore_ascii_case("app"))
                    .unwrap_or(false)
            })
        });

        if let Some(bundle) = app_bundle {
            if let Some(home) = std::env::var_os("HOME") {
                let dest = PathBuf::from(home).join("Applications").join("QQ.app");
                if let Some(parent) = dest.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                let copied = std::process::Command::new("ditto")
                    .arg(&bundle)
                    .arg(&dest)
                    .status()
                    .map(|status| status.success())
                    .unwrap_or(false);
                let _ = std::process::Command::new("hdiutil")
                    .args(["detach", "-quiet"])
                    .arg(&mount)
                    .status();
                if copied {
                    let opened = std::process::Command::new("open")
                        .arg("-a")
                        .arg(&dest)
                        .arg(url)
                        .status()
                        .map(|status| status.success())
                        .unwrap_or(false);
                    if opened {
                        emit_status(app, "opened", None, None, None, None);
                        return Ok(());
                    }
                }
            }
        }
    }

    let _ = std::process::Command::new("hdiutil")
        .args(["detach", "-quiet"])
        .arg(&mount)
        .status();
    let _ = fs::remove_dir_all(&mount);
    crate::services::system::open_path(&installer.to_string_lossy())?;
    wait_for_install_and_open(app, url)
}

#[cfg(target_os = "linux")]
fn launch_installer(app: &AppHandle, url: &str, installer: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;

    fs::set_permissions(installer, fs::Permissions::from_mode(0o755))
        .map_err(|error| format!("设置 QQ 可执行权限失败: {:?}", error))?;
    emit_status(app, "installing", None, None, None, None);
    let mut command = std::process::Command::new(installer);
    command.arg(url);
    command
        .spawn()
        .map_err(|error| format!("启动 QQ 客户端失败: {:?}", error))?;
    emit_status(app, "opened", None, None, None, None);
    Ok(())
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn launch_installer(_app: &AppHandle, _url: &str, _installer: &Path) -> Result<(), String> {
    Err(String::from("当前平台暂不支持自动安装 QQ 客户端"))
}

fn is_qq_installed() -> bool {
    find_qq_executable().is_some() || protocol_registered()
}

#[cfg(target_os = "windows")]
fn find_qq_executable() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    let mut push_under = |base: Option<std::ffi::OsString>, relative: &[&str]| {
        if let Some(base) = base {
            let mut path = PathBuf::from(base);
            for part in relative {
                path.push(part);
            }
            candidates.push(path);
        }
    };

    for relative in [
        &["Tencent", "QQNT", "QQ.exe"][..],
        &["Tencent", "QQ", "Bin", "QQ.exe"][..],
    ] {
        push_under(std::env::var_os("ProgramFiles"), relative);
        push_under(std::env::var_os("ProgramFiles(x86)"), relative);
    }
    push_under(std::env::var_os("LOCALAPPDATA"), &["Programs", "QQNT", "QQ.exe"]);
    push_under(std::env::var_os("LOCALAPPDATA"), &["Tencent", "QQ", "Bin", "QQ.exe"]);
    push_under(std::env::var_os("APPDATA"), &["Tencent", "QQ", "Bin", "QQ.exe"]);

    // 用户可能把 QQ 装到自定义目录，补查 Windows 注册表记录的安装路径
    for key in [
        "HKLM\\SOFTWARE\\Tencent\\QQNT",
        "HKCU\\Software\\Tencent\\QQNT",
        "HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\QQ",
        "HKLM\\SOFTWARE\\Tencent\\QQ",
        "HKCU\\Software\\Tencent\\QQ",
    ] {
        if let Some(root) = registry_install_path(key) {
            let mut path = root;
            path.push("QQ.exe");
            if path.is_file() {
                return Some(path);
            }
        }
    }

    candidates.into_iter().find(|path| path.is_file())
}

#[cfg(target_os = "windows")]
fn registry_install_path(key: &str) -> Option<PathBuf> {
    use std::os::windows::process::CommandExt;

    let output = std::process::Command::new("reg")
        .args(["query", key, "/ve"])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf16_lossy(
        &output
            .stdout
            .chunks_exact(2)
            .map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
            .collect::<Vec<_>>(),
    );
    let line = text.lines().find(|line| line.contains("REG_SZ"))?;
    let value = line.split("REG_SZ").nth(1)?.trim();
    if value.is_empty() {
        None
    } else {
        Some(PathBuf::from(value))
    }
}

#[cfg(target_os = "windows")]
fn protocol_registered() -> bool {
    use std::os::windows::process::CommandExt;

    let keys = [
        "HKCR\\mqqapi",
        "HKCU\\Software\\Classes\\mqqapi",
        "HKLM\\SOFTWARE\\Tencent\\QQNT",
        "HKCU\\Software\\Tencent\\QQNT",
        "HKLM\\SOFTWARE\\WOW6432Node\\Tencent\\QQ",
        "HKLM\\SOFTWARE\\Tencent\\QQ",
        "HKCU\\Software\\Tencent\\QQ",
    ];
    keys.iter().any(|key| {
        std::process::Command::new("reg")
            .args(["query", key])
            .creation_flags(0x08000000)
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    })
}

#[cfg(target_os = "macos")]
fn find_qq_executable() -> Option<PathBuf> {
    let mut candidates = vec![PathBuf::from("/Applications/QQ.app")];
    if let Some(home) = std::env::var_os("HOME") {
        candidates.push(PathBuf::from(home).join("Applications").join("QQ.app"));
    }
    candidates.into_iter().find(|path| path.exists())
}

#[cfg(target_os = "macos")]
fn protocol_registered() -> bool {
    std::process::Command::new("open")
        .args(["-Ra", "QQ"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .map(|status| status.success())
        .unwrap_or(false)
}

#[cfg(target_os = "linux")]
fn find_qq_executable() -> Option<PathBuf> {
    let names = ["qq", "linuxqq", "QQ"];
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            for name in names {
                let path = dir.join(name);
                if path.is_file() {
                    return Some(path);
                }
            }
        }
    }
    for candidate in ["/usr/bin/qq", "/usr/bin/linuxqq", "/opt/QQ/qq", "/opt/linuxqq/qq"] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return Some(path);
        }
    }
    None
}

#[cfg(target_os = "linux")]
fn protocol_registered() -> bool {
    std::process::Command::new("xdg-mime")
        .args(["query", "default", "x-scheme-handler/mqqapi"])
        .output()
        .map(|output| {
            output.status.success() && !String::from_utf8_lossy(&output.stdout).trim().is_empty()
        })
        .unwrap_or(false)
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn find_qq_executable() -> Option<PathBuf> {
    None
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn protocol_registered() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = r#"{
        "Windows": {
            "version": "9.9.38",
            "downloadUrl": "https://example.com/QQ-old.exe",
            "ntDownloadUrl": "https://example.com/QQ-x86.exe",
            "ntDownloadX64Url": "https://example.com/QQ-x64.exe",
            "ntDownloadARMUrl": "https://example.com/QQ-arm64.exe"
        },
        "Linux": {
            "x64DownloadUrl": { "deb": "https://example.com/qq-amd64.deb", "appimage": "https://example.com/qq-x86_64.AppImage" },
            "armDownloadUrl": { "deb": "https://example.com/qq-arm64.deb", "appimage": "https://example.com/qq-arm64.AppImage" }
        },
        "macOS": { "downloadUrl": "https://example.com/QQ.dmg" }
    }"#;

    #[test]
    fn selects_platform_download_url() {
        let config: Value = serde_json::from_str(SAMPLE).unwrap();
        assert_eq!(
            select_download_url(&config, "windows", "x86_64").as_deref(),
            Some("https://example.com/QQ-x64.exe")
        );
        assert_eq!(
            select_download_url(&config, "windows", "aarch64").as_deref(),
            Some("https://example.com/QQ-arm64.exe")
        );
        assert_eq!(
            select_download_url(&config, "windows", "x86").as_deref(),
            Some("https://example.com/QQ-x86.exe")
        );
        assert_eq!(
            select_download_url(&config, "macos", "aarch64").as_deref(),
            Some("https://example.com/QQ.dmg")
        );
        assert_eq!(
            select_download_url(&config, "linux", "x86_64").as_deref(),
            Some("https://example.com/qq-x86_64.AppImage")
        );
        assert_eq!(
            select_download_url(&config, "linux", "aarch64").as_deref(),
            Some("https://example.com/qq-arm64.AppImage")
        );
        assert_eq!(select_download_url(&config, "unknown", "x86_64"), None);
    }
}
