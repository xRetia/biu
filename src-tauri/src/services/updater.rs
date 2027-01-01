use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

const RELEASES_URL: &str = "https://api.github.com/repos/biumuisc/biumusic/releases?per_page=30";
const EVENT_AVAILABLE: &str = "app-update-available";
const EVENT_MESSAGE: &str = "app-update-message";
const READ_CHUNK: usize = 256 * 1024;
const EMIT_INTERVAL: Duration = Duration::from_millis(200);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UpdateAvailablePayload {
    pub latest_version: String,
    pub release_notes: String,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct CheckUpdateResult {
    pub is_update_available: bool,
    pub latest_version: Option<String>,
    pub release_notes: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug)]
struct Asset {
    name: String,
    url: String,
    size: u64,
    /// GitHub Release API 提供的摘要，形如 `sha256:<hex>`。
    digest: Option<String>,
}

#[derive(Clone, Debug)]
struct Release {
    version: semver::Version,
    tag: String,
    notes: String,
    assets: Vec<Asset>,
}

static LATEST: Mutex<Option<Release>> = Mutex::new(None);
static DOWNLOADING: AtomicBool = AtomicBool::new(false);

#[derive(Clone)]
struct DownloadedUpdate {
    path: PathBuf,
    sha256: String,
}

static DOWNLOADED: Mutex<Option<DownloadedUpdate>> = Mutex::new(None);

fn current_version() -> semver::Version {
    semver::Version::parse(env!("CARGO_PKG_VERSION"))
        .unwrap_or_else(|_| semver::Version::new(0, 0, 0))
}

fn fetch_releases() -> Result<Vec<Release>, String> {
    let mut response = crate::services::proxy::agent()
        .get(RELEASES_URL)
        .header("User-Agent", concat!("Biu/", env!("CARGO_PKG_VERSION")))
        .header("Accept", "application/vnd.github.html+json")
        .call()
        .map_err(|error| format!("检查更新失败: {:?}", error))?;

    let text = response
        .body_mut()
        .read_to_string()
        .map_err(|error| format!("读取更新信息失败: {:?}", error))?;
    let list: Value =
        serde_json::from_str(&text).map_err(|error| format!("解析更新信息失败: {:?}", error))?;
    let Some(items) = list.as_array() else {
        return Err(String::from("更新信息格式错误"));
    };

    let mut releases = Vec::new();
    for item in items {
        if item.get("draft").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        let Some(tag) = item.get("tag_name").and_then(Value::as_str) else {
            continue;
        };
        let Ok(version) = semver::Version::parse(tag.trim_start_matches('v')) else {
            continue;
        };
        let notes = item
            .get("body_html")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let assets = item
            .get("assets")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|asset| {
                        Some(Asset {
                            name: asset.get("name")?.as_str()?.to_string(),
                            url: asset.get("browser_download_url")?.as_str()?.to_string(),
                            size: asset.get("size").and_then(Value::as_u64).unwrap_or(0),
                            digest: asset
                                .get("digest")
                                .and_then(Value::as_str)
                                .filter(|text| !text.trim().is_empty())
                                .map(String::from),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        releases.push(Release {
            version,
            tag: tag.to_string(),
            notes,
            assets,
        });
    }
    releases.sort_by(|a, b| b.version.cmp(&a.version));
    Ok(releases)
}

fn remember_latest(release: &Release) {
    if let Ok(mut guard) = LATEST.lock() {
        *guard = Some(release.clone());
    }
}

pub fn check_update() -> CheckUpdateResult {
    let releases = match fetch_releases() {
        Ok(releases) => releases,
        Err(error) => {
            return CheckUpdateResult {
                error: Some(error),
                ..Default::default()
            };
        }
    };
    let Some(latest) = releases.into_iter().next() else {
        return CheckUpdateResult::default();
    };
    remember_latest(&latest);
    let available = latest.version > current_version();
    CheckUpdateResult {
        is_update_available: available,
        latest_version: if available {
            Some(latest.tag.clone())
        } else {
            None
        },
        release_notes: if available {
            Some(latest.notes.clone())
        } else {
            None
        },
        error: None,
    }
}

/// 启动后延迟检查一次，之后每小时检查一次；有新版本时通知主窗口。
pub fn start_background_check(app: AppHandle) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(5));
        loop {
            let result = check_update();
            if result.is_update_available {
                if let (Some(latest_version), Some(release_notes)) =
                    (result.latest_version, result.release_notes)
                {
                    let _ = app.emit_to(
                        "main",
                        EVENT_AVAILABLE,
                        UpdateAvailablePayload {
                            latest_version,
                            release_notes,
                        },
                    );
                }
            }
            std::thread::sleep(Duration::from_secs(3600));
        }
    });
}

fn asset_suffix() -> &'static str {
    #[cfg(target_os = "windows")]
    {
        if cfg!(target_arch = "aarch64") {
            return "-win-setup-arm64.exe";
        }
        return "-win-setup-x64.exe";
    }
    #[cfg(target_os = "macos")]
    {
        if cfg!(target_arch = "aarch64") {
            return "-mac-arm64.dmg";
        }
        return "-mac-x64.dmg";
    }
    #[cfg(target_os = "linux")]
    {
        if cfg!(target_arch = "aarch64") {
            return "-linux-arm64.AppImage";
        }
        return "-linux-x86_64.AppImage";
    }
    #[allow(unreachable_code)]
    ""
}

fn emit_message(app: &AppHandle, payload: Value) {
    let _ = app.emit_to("main", EVENT_MESSAGE, payload);
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// GitHub Release API 提供的 `sha256:<hex>` 摘要，必须存在且格式合法。
fn expected_sha256(digest: Option<&str>) -> Option<String> {
    let expected = digest?.trim().strip_prefix("sha256:")?.trim();
    let lower = expected.to_ascii_lowercase();
    (lower.len() == 64 && lower.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(lower)
}

fn digest_matches(digest: Option<&str>, actual_hex: &str) -> bool {
    expected_sha256(digest)
        .map(|expected| expected.eq_ignore_ascii_case(actual_hex))
        .unwrap_or(false)
}

fn file_sha256(path: &std::path::Path) -> Result<String, String> {
    let mut file = fs::File::open(path).map_err(|error| format!("打开更新包失败: {:?}", error))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; READ_CHUNK];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("读取更新包失败: {:?}", error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex_encode(&hasher.finalize()))
}

struct DownloadingGuard;

impl Drop for DownloadingGuard {
    fn drop(&mut self) {
        DOWNLOADING.store(false, Ordering::SeqCst);
    }
}

pub fn download_update(app: &AppHandle) -> Result<(), String> {
    if DOWNLOADING.swap(true, Ordering::SeqCst) {
        return Err(String::from("更新正在下载中"));
    }
    let _guard = DownloadingGuard;

    let release = {
        let cached = LATEST.lock().ok().and_then(|guard| guard.clone());
        match cached {
            Some(release) => release,
            None => {
                let result = check_update();
                if let Some(error) = result.error {
                    return Err(error);
                }
                LATEST
                    .lock()
                    .ok()
                    .and_then(|guard| guard.clone())
                    .ok_or_else(|| String::from("未找到可用更新"))?
            }
        }
    };

    let suffix = asset_suffix();
    let asset = release
        .assets
        .iter()
        .find(|asset| asset.name.ends_with(suffix))
        .cloned()
        .ok_or_else(|| format!("当前版本 {0} 未找到适用于本平台的安装包", release.tag))?;
    let Some(expected_digest) = expected_sha256(asset.digest.as_deref()) else {
        let message = String::from("更新包缺少有效的 SHA-256 摘要，已取消更新");
        emit_message(app, json!({ "status": "error", "error": message }));
        return Err(message);
    };

    let base_dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| std::env::temp_dir());
    let dest_dir = base_dir.join("Biu-updates");
    fs::create_dir_all(&dest_dir)
        .map_err(|error| format!("创建更新目录失败: {:?}", error))?;
    let dest = dest_dir.join(crate::services::download::sanitize_filename(&asset.name));

    let mut response = crate::services::proxy::agent()
        .get(&asset.url)
        .header("User-Agent", concat!("Biu/", env!("CARGO_PKG_VERSION")))
        .header("Accept", "application/octet-stream")
        .call()
        .map_err(|error| {
            let message = format!("下载更新失败: {:?}", error);
            emit_message(app, json!({ "status": "error", "error": message }));
            message
        })?;

    let status = response.status().as_u16();
    if status >= 400 {
        let message = format!("下载更新失败: HTTP {}", status);
        emit_message(app, json!({ "status": "error", "error": message }));
        return Err(message);
    }

    let total = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(asset.size);

    let mut file = fs::File::create(&dest).map_err(|error| {
        let message = format!("创建更新文件失败: {:?}", error);
        emit_message(app, json!({ "status": "error", "error": message }));
        message
    })?;

    emit_message(
        app,
        json!({
            "status": "downloading",
            "processInfo": {
                "total": total,
                "delta": 0,
                "transferred": 0,
                "percent": 0.0,
                "bytesPerSecond": 0.0
            }
        }),
    );

    let mut reader = response.body_mut().as_reader();
    let mut buffer = vec![0u8; READ_CHUNK];
    let mut hasher = Sha256::new();
    let mut transferred: u64 = 0;
    let mut last_emit = Instant::now();
    let mut last_transferred: u64 = 0;

    loop {
        let read = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => read,
            Err(error) => {
                let message = format!("读取更新数据失败: {:?}", error);
                emit_message(app, json!({ "status": "error", "error": message }));
                return Err(message);
            }
        };
        if let Err(error) = file.write_all(&buffer[..read]) {
            let message = format!("写入更新文件失败: {:?}", error);
            emit_message(app, json!({ "status": "error", "error": message }));
            return Err(message);
        }
        hasher.update(&buffer[..read]);
        transferred += read as u64;

        if last_emit.elapsed() >= EMIT_INTERVAL {
            let elapsed = last_emit.elapsed().as_secs_f64();
            let delta = transferred - last_transferred;
            let speed = if elapsed > 0.0 {
                delta as f64 / elapsed
            } else {
                0.0
            };
            let percent = if total > 0 {
                (transferred as f64 / total as f64 * 100.0).min(100.0)
            } else {
                0.0
            };
            emit_message(
                app,
                json!({
                    "status": "downloading",
                    "processInfo": {
                        "total": total,
                        "delta": delta,
                        "transferred": transferred,
                        "percent": percent,
                        "bytesPerSecond": speed
                    }
                }),
            );
            last_emit = Instant::now();
            last_transferred = transferred;
        }
    }

    if let Err(error) = file.flush() {
        let message = format!("写入更新文件失败: {:?}", error);
        emit_message(app, json!({ "status": "error", "error": message }));
        return Err(message);
    }
    drop(file);

    if asset.size > 0 && transferred != asset.size {
        let _ = fs::remove_file(&dest);
        let message = format!(
            "更新包大小不匹配：期望 {} 字节，实际 {} 字节",
            asset.size, transferred
        );
        emit_message(app, json!({ "status": "error", "error": message }));
        return Err(message);
    }
    if !digest_matches(Some(&format!("sha256:{}", expected_digest)), &hex_encode(&hasher.finalize())) {
        let _ = fs::remove_file(&dest);
        let message = String::from("更新包校验失败：SHA-256 不匹配");
        emit_message(app, json!({ "status": "error", "error": message }));
        return Err(message);
    }

    let percent = if total > 0 {
        (transferred as f64 / total as f64 * 100.0).min(100.0)
    } else {
        100.0
    };
    emit_message(
        app,
        json!({
            "status": "downloading",
            "processInfo": {
                "total": total,
                "delta": transferred - last_transferred,
                "transferred": transferred,
                "percent": percent,
                "bytesPerSecond": 0.0
            }
        }),
    );

    if let Ok(mut guard) = DOWNLOADED.lock() {
        *guard = Some(DownloadedUpdate {
            path: dest.clone(),
            sha256: expected_digest,
        });
    }
    emit_message(
        app,
        json!({
            "status": "downloaded",
            "downloadInfo": { "filePath": dest.to_string_lossy().to_string() }
        }),
    );
    Ok(())
}

pub fn is_supported() -> bool {
    #[cfg(target_os = "windows")]
    {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                return dir.join("uninstall.exe").exists();
            }
        }
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        return std::env::var("APPIMAGE")
            .map(|value| !value.trim().is_empty())
            .unwrap_or(false);
    }
    #[cfg(target_os = "macos")]
    {
        return false;
    }
    #[allow(unreachable_code)]
    false
}

pub fn quit_and_install(app: &AppHandle) -> Result<(), String> {
    let downloaded = DOWNLOADED
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
        .ok_or_else(|| String::from("尚未下载更新包"))?;
    let path = downloaded.path;
    if !path.exists() {
        return Err(String::from("更新包不存在，请重新下载"));
    }
    let actual = file_sha256(&path)?;
    if !actual.eq_ignore_ascii_case(&downloaded.sha256) {
        let _ = fs::remove_file(&path);
        return Err(String::from("更新包校验失败：文件已被修改，请重新下载"));
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        let mut command = std::process::Command::new(&path);
        command.args(["/S", "/UPDATE", "/R"]);
        command.creation_flags(0x08000000);
        command
            .spawn()
            .map_err(|error| format!("启动安装程序失败: {:?}", error))?;
    }

    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        let current = std::env::var("APPIMAGE")
            .map_err(|_| String::from("当前不是 AppImage 运行方式，无法自动安装更新"))?;
        let target = PathBuf::from(&current);
        let temp = target.with_extension("AppImage.new");
        fs::copy(&path, &temp).map_err(|error| format!("替换 AppImage 失败: {:?}", error))?;
        fs::set_permissions(&temp, fs::Permissions::from_mode(0o755))
            .map_err(|error| format!("设置 AppImage 权限失败: {:?}", error))?;
        fs::rename(&temp, &target).map_err(|error| format!("替换 AppImage 失败: {:?}", error))?;
        std::process::Command::new(&target)
            .spawn()
            .map_err(|error| format!("重启应用失败: {:?}", error))?;
    }

    #[cfg(target_os = "macos")]
    {
        return Err(String::from("macOS 暂不支持自动安装更新，请手动打开安装包"));
    }

    crate::services::legacy_ls::flush_pending(app);
    crate::services::storage::flush_pending_app_settings(app);
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{digest_matches, expected_sha256};

    #[test]
    fn digest_matching() {
        let actual = "a".repeat(64);
        let other = "b".repeat(64);
        assert!(digest_matches(Some(&format!("sha256:{actual}")), &actual));
        assert!(digest_matches(Some(&format!("sha256:{}", actual.to_uppercase())), &actual));
        assert!(!digest_matches(Some(&format!("sha256:{other}")), &actual));
        assert!(!digest_matches(None, &actual));
        assert!(!digest_matches(Some(&format!("sha512:{actual}")), &actual));
        assert!(!digest_matches(Some("sha256:abcdef0123456789"), &actual));
        assert_eq!(expected_sha256(Some(&format!("sha256:{actual}"))), Some(actual.clone()));
        assert!(expected_sha256(Some("sha256:")).is_none());
        assert!(expected_sha256(Some("sha256:xyz")).is_none());
        assert!(expected_sha256(None).is_none());
    }
}
