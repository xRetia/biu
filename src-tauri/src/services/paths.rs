//! 应用数据/缓存/日志目录解析。
//!
//! 便携版（Portable）模式下把数据重定向到可执行文件所在目录，否则沿用系统默认目录：
//! - 环境变量 `BIU_PORTABLE_DATA_DIR` 优先：显式指定便携数据根目录（Linux 主要走这个变量）；
//! - Windows：可执行文件旁存在 `biu-portable` 标记文件时，以可执行文件目录为便携根目录；
//! - 未命中便携模式时，回退到 Tauri 提供的系统目录。
//!
//! 注意：WebView2 / Chromium 自身的用户数据目录（localStorage 等）由浏览器内核管理，
//! 不在本模块重定向范围内，仍落在系统默认位置。

use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// 便携标记文件名：放在可执行文件同目录时，Windows 判定为便携版。
#[cfg(windows)]
const PORTABLE_MARKER: &str = "biu-portable";
const DATA_SUBDIR: &str = "data";
const CACHE_SUBDIR: &str = "cache";
#[cfg(windows)]
const LOCAL_DATA_SUBDIR: &str = "local";
const LOG_SUBDIR: &str = "logs";

/// 便携数据根目录；未命中便携模式时返回 `None`。
fn portable_base() -> Option<PathBuf> {
    if let Ok(dir) = std::env::var("BIU_PORTABLE_DATA_DIR") {
        let trimmed = dir.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    #[cfg(windows)]
    {
        let exe = std::env::current_exe().ok()?;
        let parent = exe.parent()?;
        if parent.join(PORTABLE_MARKER).is_file() {
            return Some(parent.to_path_buf());
        }
    }
    None
}

fn resolve(
    subdir: &str,
    fallback: impl FnOnce() -> Result<PathBuf, String>,
) -> Result<PathBuf, String> {
    if let Some(base) = portable_base() {
        let _ = std::fs::create_dir_all(&base);
        return Ok(base.join(subdir));
    }
    fallback()
}

/// 持久化数据目录（设置、登录态、歌词缓存、假名词典、封面缓存等）。
pub fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    resolve(DATA_SUBDIR, || {
        app.path()
            .app_data_dir()
            .map_err(|error| format!("路径错误: {:?}", error))
    })
}

/// 可重建的缓存目录（音频缓存、视频歌词临时画面等）。
pub fn cache_dir(app: &AppHandle) -> Result<PathBuf, String> {
    resolve(CACHE_SUBDIR, || {
        app.path()
            .app_cache_dir()
            .map_err(|error| format!("路径错误: {:?}", error))
    })
}

/// 本机本地数据目录（视频歌词增强包等）。
#[cfg(windows)]
pub fn local_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    resolve(LOCAL_DATA_SUBDIR, || {
        app.path()
            .app_local_data_dir()
            .map_err(|error| format!("路径错误: {:?}", error))
    })
}

/// 运行日志目录。
pub fn log_dir(app: &AppHandle) -> Result<PathBuf, String> {
    resolve(LOG_SUBDIR, || {
        app.path()
            .app_log_dir()
            .map_err(|error| format!("路径错误: {:?}", error))
    })
}
