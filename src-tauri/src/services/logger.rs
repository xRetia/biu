use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};

const LOG_FILE: &str = "backend.log";
const OLD_LOG_FILE: &str = "backend.old.log";
const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

static LOG_DIR: OnceLock<PathBuf> = OnceLock::new();
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// 初始化 Rust 后端日志目录（应用日志目录），与前端 `frontend.log` 并列写入 `backend.log`。
pub fn init(app: &AppHandle) {
    if let Ok(dir) = app.path().app_log_dir() {
        let _ = fs::create_dir_all(&dir);
        let _ = LOG_DIR.set(dir);
    }
}

pub fn write(level: &str, message: &str) {
    let Some(dir) = LOG_DIR.get() else {
        return;
    };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
    let path = dir.join(LOG_FILE);
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() >= MAX_LOG_BYTES {
            let old = dir.join(OLD_LOG_FILE);
            let _ = fs::remove_file(&old);
            let _ = fs::rename(&path, &old);
        }
    }
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let text: String = message.chars().take(4000).collect();
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "[{millis}] [{}] {text}", level.to_uppercase());
    }
}

/// 输出到 stderr 并写入 `backend.log`（release 下 Windows 无控制台时仍保留文件日志）。
#[macro_export]
macro_rules! backend_log {
    ($level:expr, $($arg:tt)*) => {{
        let message = format!($($arg)*);
        eprintln!("{message}");
        $crate::services::logger::write($level, &message);
    }};
}
