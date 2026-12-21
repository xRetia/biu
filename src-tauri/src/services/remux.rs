//! 进程内 FFmpeg remux：下载完成后把 m4s 音视频无损封装成 mp4/m4a/mkv/flac/mp3。
//!
//! 通过 `biu_ffmpeg_remux` cfg 启用（build.rs 检测到 `resources/ffmpeg-libs/<target>/lib`
//! 下的 FFmpeg 静态库时定义）。调用 FFmpeg 的 avformat 接口，不启动外部 ffmpeg.exe、
//! 不写临时可执行文件，转换在 Biu 进程内完成。

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_double, c_int, c_void};
use std::path::Path;

extern "C" {
    fn biu_remux(
        video_path: *const c_char,
        audio_path: *const c_char,
        output_path: *const c_char,
        format_name: *const c_char,
        faststart: c_int,
        duration_secs: c_double,
        callback: Option<extern "C" fn(*mut c_void, c_double, c_double) -> c_int>,
        user: *mut c_void,
        error_buffer: *mut c_char,
        error_buffer_size: c_int,
    ) -> c_int;
}

#[derive(Debug)]
pub enum RemuxError {
    Cancelled,
    Paused,
    Failed(String),
}

struct CallbackData<'a> {
    callback: &'a mut dyn FnMut(f64, f64) -> i32,
}

extern "C" fn progress_trampoline(
    user: *mut c_void,
    position: c_double,
    duration: c_double,
) -> c_int {
    if user.is_null() {
        return 0;
    }
    let data = unsafe { &mut *(user as *mut CallbackData<'_>) };
    (data.callback)(position, duration)
}

fn to_cstring(value: &str) -> Result<CString, RemuxError> {
    CString::new(value).map_err(|_| RemuxError::Failed(String::from("路径包含无效字符")))
}

pub fn remux_file(
    video_path: Option<&Path>,
    audio_path: Option<&Path>,
    output_path: &Path,
    format_name: &str,
    faststart: bool,
    duration_secs: f64,
    on_progress: &mut dyn FnMut(f64, f64) -> i32,
) -> Result<(), RemuxError> {
    let video = match video_path {
        Some(path) => Some(to_cstring(&path.to_string_lossy())?),
        None => None,
    };
    let audio = match audio_path {
        Some(path) => Some(to_cstring(&path.to_string_lossy())?),
        None => None,
    };
    let output = to_cstring(&output_path.to_string_lossy())?;
    let format = to_cstring(format_name)?;

    let mut error_buffer = [0 as c_char; 512];
    let mut data = CallbackData {
        callback: on_progress,
    };

    let result = unsafe {
        biu_remux(
            video.as_ref().map_or(std::ptr::null(), |value| value.as_ptr()),
            audio.as_ref().map_or(std::ptr::null(), |value| value.as_ptr()),
            output.as_ptr(),
            format.as_ptr(),
            if faststart { 1 } else { 0 },
            duration_secs,
            Some(progress_trampoline),
            &mut data as *mut CallbackData as *mut c_void,
            error_buffer.as_mut_ptr(),
            error_buffer.len() as c_int,
        )
    };

    match result {
        0 => Ok(()),
        1 => Err(RemuxError::Cancelled),
        2 => Err(RemuxError::Paused),
        _ => {
            let detail = unsafe { CStr::from_ptr(error_buffer.as_ptr()) }
                .to_string_lossy()
                .trim()
                .to_string();
            Err(RemuxError::Failed(if detail.is_empty() {
                format!("转换失败（错误码 {result}）")
            } else {
                detail
            }))
        }
    }
}
