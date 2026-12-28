use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[cfg(not(biu_ffmpeg_remux))]
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager};

use crate::services::bili::{self, HttpRequest, USER_AGENT};
use crate::services::storage;

const STORE_NAME: &str = "media-downloads";
const EVENT_NAME: &str = "download-sync";
const MAX_CONCURRENT: usize = 3;
const READ_CHUNK: usize = 256 * 1024;
const EMIT_INTERVAL: Duration = Duration::from_millis(250);

const ERR_PAUSED: &str = "__paused__";
const ERR_CANCELLED: &str = "__cancelled__";
const ERR_EXPANDED: &str = "__expanded__";

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct DownloadTask {
    pub id: String,
    pub output_file_type: String,
    pub title: String,
    pub cover: Option<String>,
    pub bvid: Option<String>,
    pub cid: Option<Value>,
    pub sid: Option<Value>,
    pub status: String,
    pub created_time: Option<i64>,
    pub audio_codecs: Option<String>,
    pub audio_bandwidth: Option<i64>,
    pub video_resolution: Option<String>,
    pub video_frame_rate: Option<String>,
    pub save_path: Option<String>,
    pub total_bytes: Option<i64>,
    pub download_progress: Option<i64>,
    pub merge_progress: Option<i64>,
    pub convert_progress: Option<i64>,
    pub error: Option<String>,
    pub audio_url: Option<String>,
    pub video_url: Option<String>,
    pub file_name: Option<String>,
    pub temp_dir: Option<String>,
    pub audio_temp_path: Option<String>,
    pub video_temp_path: Option<String>,
    pub save_dir: Option<String>,
    pub downloaded_bytes: Option<i64>,
    pub audio_total_bytes: Option<i64>,
    pub video_total_bytes: Option<i64>,
    pub duration_secs: Option<i64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct MediaDownloadInfo {
    pub output_file_type: Option<String>,
    pub title: Option<String>,
    pub cover: Option<String>,
    pub bvid: Option<String>,
    pub cid: Option<Value>,
    pub sid: Option<Value>,
}

#[derive(Default)]
struct Control {
    paused: AtomicBool,
    cancelled: AtomicBool,
}

struct Gate {
    active: Mutex<usize>,
    cv: Condvar,
}

struct GateGuard<'a>(&'a Gate);

impl Gate {
    fn new() -> Self {
        Self {
            active: Mutex::new(0),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self) -> GateGuard<'_> {
        let mut active = lock(&self.active);
        while *active >= MAX_CONCURRENT {
            active = match self.cv.wait(active) {
                Ok(guard) => guard,
                Err(error) => error.into_inner(),
            };
        }
        *active += 1;
        GateGuard(self)
    }
}

impl Drop for GateGuard<'_> {
    fn drop(&mut self) {
        let mut active = lock(&self.0.active);
        *active = active.saturating_sub(1);
        self.0.cv.notify_one();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    match mutex.lock() {
        Ok(guard) => guard,
        Err(error) => error.into_inner(),
    }
}

fn task_lock(task: &Arc<Mutex<DownloadTask>>) -> MutexGuard<'_, DownloadTask> {
    lock(task)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn value_to_i64(value: &Value) -> Option<i64> {
    if let Some(number) = value.as_i64() {
        return Some(number);
    }
    value.as_str().and_then(|text| text.trim().parse::<i64>().ok())
}

fn stream_is_complete(offset: u64, stream_total: i64) -> bool {
    stream_total > 0 && offset >= stream_total as u64
}

fn value_to_string(value: &Value) -> Option<String> {
    if let Some(text) = value.as_str() {
        if !text.trim().is_empty() {
            return Some(String::from(text));
        }
        return None;
    }
    if let Some(number) = value.as_i64() {
        return Some(number.to_string());
    }
    None
}

fn url_valid(url: &Option<String>) -> bool {
    let Some(url) = url else {
        return false;
    };
    if url.trim().is_empty() {
        return false;
    }
    if let Some(index) = url.find("deadline=") {
        let rest = &url[index + "deadline=".len()..];
        let digits: String = rest.chars().take_while(|ch| ch.is_ascii_digit()).collect();
        if let Ok(deadline) = digits.parse::<i64>() {
            return deadline > now_secs() + 30;
        }
    }
    true
}

fn sanitize_filename(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    for ch in input.chars() {
        let illegal = matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || (ch as u32) < 0x20;
        if illegal {
            output.push('_');
        } else {
            output.push(ch);
        }
    }
    let cleaned = output.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = cleaned.trim().trim_end_matches('.').trim();
    if trimmed.is_empty() {
        return String::from("biu-download");
    }
    trimmed.chars().take(180).collect()
}

fn available_path(path: &Path) -> PathBuf {
    if !path.exists() {
        return path.to_path_buf();
    }
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let stem = path
        .file_stem()
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|| String::from("download"));
    let ext = path
        .extension()
        .map(|value| format!(".{}", value.to_string_lossy()))
        .unwrap_or_default();
    for index in 1..10000 {
        let candidate = parent.join(format!("{} ({}){}", stem, index, ext));
        if !candidate.exists() {
            return candidate;
        }
    }
    path.to_path_buf()
}

struct DashAudio {
    url: String,
    codecs: String,
    bandwidth: i64,
}

fn parse_dash_audio(value: &Value) -> Option<DashAudio> {
    let url = value
        .get("baseUrl")
        .or_else(|| value.get("base_url"))
        .and_then(|item| item.as_str())
        .map(String::from)
        .or_else(|| {
            value
                .get("backupUrl")
                .or_else(|| value.get("backup_url"))
                .and_then(|item| item.as_array())
                .and_then(|list| list.first())
                .and_then(|item| item.as_str())
                .map(String::from)
        })?;
    Some(DashAudio {
        url,
        codecs: value
            .get("codecs")
            .and_then(|item| item.as_str())
            .unwrap_or("")
            .to_string(),
        bandwidth: value.get("bandwidth").and_then(|item| item.as_i64()).unwrap_or(0),
    })
}

fn audio_stream_from_dash(dash: &Value) -> Option<DashAudio> {
    if let Some(audio) = dash.pointer("/flac/audio").and_then(parse_dash_audio) {
        return Some(audio);
    }
    if let Some(audio) = dash.pointer("/dolby/audio/0").and_then(parse_dash_audio) {
        return Some(audio);
    }
    dash.get("audio")
        .and_then(|item| item.as_array())
        .and_then(|list| {
            list.iter()
                .filter_map(parse_dash_audio)
                .max_by_key(|audio| audio.bandwidth)
        })
}

struct DashVideo {
    url: String,
    resolution: String,
    frame_rate: String,
    codec_priority: u8,
    pixels: i64,
    bandwidth: i64,
}

fn video_codec_priority(codecs: &str) -> u8 {
    let lower = codecs.to_lowercase();
    if lower.contains("avc1") || lower.contains("avc3") {
        3
    } else if lower.contains("hev1") || lower.contains("hvc1") {
        2
    } else if lower.contains("av01") {
        1
    } else {
        0
    }
}

fn parse_dash_video(value: &Value) -> Option<DashVideo> {
    let url = value
        .get("baseUrl")
        .or_else(|| value.get("base_url"))
        .and_then(|item| item.as_str())
        .map(String::from)
        .or_else(|| {
            value
                .get("backupUrl")
                .or_else(|| value.get("backup_url"))
                .and_then(|item| item.as_array())
                .and_then(|list| list.first())
                .and_then(|item| item.as_str())
                .map(String::from)
        })?;
    let width = value.get("width").and_then(|item| item.as_i64()).unwrap_or(0);
    let height = value.get("height").and_then(|item| item.as_i64()).unwrap_or(0);
    let codecs = value.get("codecs").and_then(|item| item.as_str()).unwrap_or("");
    let frame_rate = value
        .get("frameRate")
        .or_else(|| value.get("frame_rate"))
        .map(|item| match item {
            Value::String(text) => text.clone(),
            other => other.to_string(),
        })
        .map(|text| {
            text.parse::<f64>()
                .map(|value| format!("{}", value.floor() as i64))
                .unwrap_or(text)
        })
        .unwrap_or_default();
    Some(DashVideo {
        url,
        resolution: if width > 0 && height > 0 {
            format!("{}*{}", width, height)
        } else {
            String::new()
        },
        frame_rate,
        codec_priority: video_codec_priority(codecs),
        pixels: width * height,
        bandwidth: value.get("bandwidth").and_then(|item| item.as_i64()).unwrap_or(0),
    })
}

fn pick_video_from_dash(dash: &Value) -> Option<DashVideo> {
    dash.get("video")
        .and_then(|item| item.as_array())
        .and_then(|list| {
            list.iter()
                .filter_map(parse_dash_video)
                .max_by_key(|video| (video.codec_priority, video.pixels, video.bandwidth))
        })
}

fn audio_ext(codecs: &Option<String>) -> &'static str {
    let codecs = codecs.as_deref().unwrap_or("").to_lowercase();
    if codecs.contains("flac") {
        ".flac"
    } else if codecs.contains("mp3") {
        ".mp3"
    } else {
        ".m4a"
    }
}

fn video_ext(codecs: &Option<String>) -> &'static str {
    let codecs = codecs.as_deref().unwrap_or("").to_lowercase();
    if codecs.contains("flac") {
        ".mkv"
    } else {
        ".mp4"
    }
}

fn probe_size(url: &str) -> Result<u64, String> {
    let range_result = crate::services::proxy::agent().get(url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .header("Range", "bytes=0-0")
        .call();

    match range_result {
        Ok(response) => {
            if let Some(value) = response.headers().get("content-range") {
                if let Ok(text) = value.to_str() {
                    if let Some(total) = text.rsplit('/').next() {
                        if let Ok(size) = total.trim().parse::<u64>() {
                            return Ok(size);
                        }
                    }
                }
            }
            if let Some(value) = response.headers().get("content-length") {
                if let Ok(text) = value.to_str() {
                    if let Ok(size) = text.trim().parse::<u64>() {
                        return Ok(size);
                    }
                }
            }
            Err(String::from("无法获取文件大小"))
        }
        Err(error) => {
            let head_result = crate::services::proxy::agent().head(url)
                .header("User-Agent", USER_AGENT)
                .header("Referer", "https://www.bilibili.com/")
                .header("Origin", "https://www.bilibili.com")
                .call();
            match head_result {
                Ok(response) => {
                    if let Some(value) = response.headers().get("content-length") {
                        if let Ok(text) = value.to_str() {
                            if let Ok(size) = text.trim().parse::<u64>() {
                                return Ok(size);
                            }
                        }
                    }
                    Err(String::from("无法获取文件大小"))
                }
                Err(_) => Err(format!("探测文件大小失败: {:?}", error)),
            }
        }
    }
}

#[cfg(not(biu_ffmpeg_remux))]
fn parse_ffmpeg_time(text: &str) -> Option<f64> {
    let token: String = text
        .chars()
        .take_while(|ch| ch.is_ascii_digit() || *ch == ':' || *ch == '.')
        .collect();
    if !token.contains(':') {
        return None;
    }
    let mut total = 0.0;
    for part in token.split(':') {
        total = total * 60.0 + part.parse::<f64>().ok()?;
    }
    Some(total)
}

#[cfg(not(biu_ffmpeg_remux))]
/// 当前平台对应的精简版 ffmpeg，编译时嵌入可执行文件，转换时临时释放，用完立即删除。
#[allow(unreachable_code)]
fn embedded_ffmpeg_bytes() -> Option<&'static [u8]> {
    #[cfg(target_os = "windows")]
    {
        return Some(include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/ffmpeg/ffmpeg.exe"
        )));
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    {
        return Some(include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/ffmpeg/ffmpeg-mac-arm64"
        )));
    }
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    {
        return Some(include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/ffmpeg/ffmpeg-mac-x64"
        )));
    }
    #[cfg(target_os = "linux")]
    {
        return Some(include_bytes!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/resources/ffmpeg/ffmpeg-linux"
        )));
    }
    None
}

#[cfg(not(biu_ffmpeg_remux))]
struct FfmpegBinary {
    path: PathBuf,
    temporary: Option<PathBuf>,
}

#[cfg(not(biu_ffmpeg_remux))]
impl FfmpegBinary {
    fn external(path: PathBuf) -> Self {
        Self {
            path,
            temporary: None,
        }
    }

    fn embedded() -> Option<Self> {
        let bytes = embedded_ffmpeg_bytes()?;
        let path = materialize_embedded_ffmpeg(bytes)?;
        Some(Self {
            temporary: Some(path.clone()),
            path,
        })
    }
}

#[cfg(not(biu_ffmpeg_remux))]
impl Drop for FfmpegBinary {
    fn drop(&mut self) {
        if let Some(path) = &self.temporary {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(not(biu_ffmpeg_remux))]
/// 每次转换写入一个唯一的临时可执行文件，返回的 guard 在转换结束（含失败/暂停/取消）后删除。
fn materialize_embedded_ffmpeg(bytes: &[u8]) -> Option<PathBuf> {
    static SEQUENCE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let name = if cfg!(windows) {
        format!("biu-ffmpeg-{}-{sequence}.exe", std::process::id())
    } else {
        format!("biu-ffmpeg-{}-{sequence}", std::process::id())
    };
    let path = std::env::temp_dir().join(name);
    let mut file = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
    {
        Ok(file) => file,
        Err(_) => return None,
    };
    if file.write_all(bytes).is_err() {
        drop(file);
        let _ = fs::remove_file(&path);
        return None;
    }
    drop(file);
    ensure_executable(&path);
    Some(path)
}

#[cfg(not(biu_ffmpeg_remux))]
fn configured_ffmpeg(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(Some(value)) = storage::get(app, "app-settings") {
        if let Some(configured) = value
            .pointer("/appSettings/ffmpegPath")
            .and_then(|item| item.as_str())
            .map(str::trim)
            .filter(|item| !item.is_empty())
        {
            candidates.push(PathBuf::from(configured));
        }
    }
    if let Ok(path) = std::env::var("BIU_FFMPEG") {
        if !path.trim().is_empty() {
            candidates.push(PathBuf::from(path));
        }
    }
    candidates.into_iter().find(|candidate| candidate.is_file())
}

#[cfg(not(biu_ffmpeg_remux))]
fn find_ffmpeg(app: &AppHandle) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "ffmpeg.exe" } else { "ffmpeg" };
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Ok(dir) = app.path().resource_dir() {
        candidates.push(dir.join(exe_name));
        if cfg!(target_os = "macos") {
            let arch_name = if cfg!(target_arch = "aarch64") {
                "ffmpeg-arm64"
            } else {
                "ffmpeg-x64"
            };
            candidates.push(dir.join(arch_name));
        }
    }

    if let Ok(current) = std::env::current_exe() {
        if let Some(dir) = current.parent() {
            candidates.push(dir.join(exe_name));
        }
    }

    let dev_names: Vec<&str> = if cfg!(windows) {
        vec!["ffmpeg.exe"]
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") {
            vec!["ffmpeg-mac-arm64"]
        } else {
            vec!["ffmpeg-mac-x64"]
        }
    } else {
        vec!["ffmpeg-linux"]
    };

    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd.clone());
        roots.push(cwd.join(".."));
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    roots.push(manifest.clone());
    roots.push(manifest.join(".."));

    for root in roots {
        for name in &dev_names {
            candidates.push(
                root.join("src-tauri")
                    .join("resources")
                    .join("ffmpeg")
                    .join(name),
            );
            candidates.push(root.join("resources").join("ffmpeg").join(name));
            candidates.push(root.join("ffmpeg").join(name));
        }
    }

    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    let mut probe_command = std::process::Command::new("ffmpeg");
    probe_command
        .arg("-version")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        probe_command.creation_flags(0x08000000);
    }
    let probe = probe_command.status();
    if probe.map(|status| status.success()).unwrap_or(false) {
        return Some(PathBuf::from("ffmpeg"));
    }

    None
}

#[cfg(all(unix, not(biu_ffmpeg_remux)))]
fn ensure_executable(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(metadata) = fs::metadata(path) {
        let mut permissions = metadata.permissions();
        if permissions.mode() & 0o111 == 0 {
            permissions.set_mode(permissions.mode() | 0o755);
            let _ = fs::set_permissions(path, permissions);
        }
    }
}

#[cfg(all(not(unix), not(biu_ffmpeg_remux)))]
fn ensure_executable(_path: &Path) {}

#[derive(Clone)]
pub struct DownloadManager {
    app: AppHandle,
    tasks: Arc<Mutex<HashMap<String, Arc<Mutex<DownloadTask>>>>>,
    controls: Arc<Mutex<HashMap<String, Arc<Control>>>>,
    gate: Arc<Gate>,
    persist_lock: Arc<Mutex<()>>,
    emit_state: Arc<Mutex<HashMap<String, Instant>>>,
    counter: Arc<AtomicU64>,
}

impl DownloadManager {
    pub fn new(app: AppHandle) -> Self {
        let manager = Self {
            app,
            tasks: Arc::new(Mutex::new(HashMap::new())),
            controls: Arc::new(Mutex::new(HashMap::new())),
            gate: Arc::new(Gate::new()),
            persist_lock: Arc::new(Mutex::new(())),
            emit_state: Arc::new(Mutex::new(HashMap::new())),
            counter: Arc::new(AtomicU64::new(0)),
        };
        manager.restore();
        manager
    }

    fn restore(&self) {
        let value = match storage::get(&self.app, STORE_NAME) {
            Ok(Some(value)) => value,
            _ => return,
        };
        let Some(object) = value.as_object() else {
            return;
        };
        let mut tasks = lock(&self.tasks);
        for item in object.values() {
            let mut task: DownloadTask = match serde_json::from_value(item.clone()) {
                Ok(task) => task,
                Err(_) => continue,
            };
            if task.id.is_empty() {
                continue;
            }
            task.status = match task.status.as_str() {
                "" | "waiting" | "downloading" => String::from("downloadPaused"),
                "merging" => String::from("mergePaused"),
                "converting" => String::from("convertPaused"),
                other => String::from(other),
            };
            if task.output_file_type.is_empty() {
                task.output_file_type = String::from("audio");
            }
            tasks.insert(task.id.clone(), Arc::new(Mutex::new(task)));
        }
    }

    fn next_id(&self) -> String {
        let count = self.counter.fetch_add(1, Ordering::SeqCst);
        format!("{:x}{:04x}", now_ms(), count & 0xffff)
    }

    fn task(&self, id: &str) -> Option<Arc<Mutex<DownloadTask>>> {
        lock(&self.tasks).get(id).cloned()
    }

    fn control(&self, id: &str) -> Arc<Control> {
        let mut controls = lock(&self.controls);
        controls
            .entry(String::from(id))
            .or_insert_with(|| Arc::new(Control::default()))
            .clone()
    }

    fn save_all(&self) {
        let _guard = lock(&self.persist_lock);
        let tasks = lock(&self.tasks);
        let mut object = serde_json::Map::new();
        for (id, task) in tasks.iter() {
            let snapshot = task_lock(task).clone();
            if let Ok(value) = serde_json::to_value(&snapshot) {
                object.insert(format!("downloads.{}", id), value);
            }
        }
        let _ = storage::set(&self.app, STORE_NAME, &Value::Object(object));
    }

    pub fn save_now(&self) {
        self.save_all();
    }

    pub fn get_task_list(&self) -> Vec<DownloadTask> {
        let mut list: Vec<DownloadTask> = {
            let tasks = lock(&self.tasks);
            tasks
                .values()
                .map(|task| task_lock(task).clone())
                .collect()
        };
        list.sort_by_key(|task| task.created_time.unwrap_or(0));
        list
    }

    fn emit_task(&self, task: &DownloadTask, force: bool) {
        let now = Instant::now();
        {
            let mut state = lock(&self.emit_state);
            if !force {
                if let Some(last) = state.get(&task.id) {
                    if now.duration_since(*last) < EMIT_INTERVAL {
                        return;
                    }
                }
            }
            state.insert(task.id.clone(), now);
        }
        let _ = self.app.emit(
            EVENT_NAME,
            json!({ "type": "update", "data": [task] }),
        );
    }

    fn emit_snapshot(&self, task: &Arc<Mutex<DownloadTask>>, force: bool) {
        let snapshot = task_lock(task).clone();
        self.emit_task(&snapshot, force);
    }

    fn emit_full(&self) {
        let data = self.get_task_list();
        let _ = self.app.emit(EVENT_NAME, json!({ "type": "full", "data": data }));
    }

    fn save_dir(&self) -> PathBuf {
        let configured = storage::get(&self.app, "app-settings")
            .ok()
            .flatten()
            .and_then(|value| {
                value
                    .pointer("/appSettings/downloadPath")
                    .and_then(|item| item.as_str())
                    .map(String::from)
            })
            .unwrap_or_default();
        if !configured.trim().is_empty() {
            return PathBuf::from(configured);
        }
        self.app
            .path()
            .download_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
    }

    pub fn add_task(&self, info: MediaDownloadInfo) {
        let id = self.next_id();
        let title = info.title.unwrap_or_default();
        let title = if title.trim().is_empty() {
            format!("biu下载-{}", id)
        } else {
            title
        };
        let task = DownloadTask {
            id: id.clone(),
            output_file_type: info
                .output_file_type
                .filter(|value| value == "video")
                .unwrap_or_else(|| String::from("audio")),
            title,
            cover: info.cover,
            bvid: info.bvid,
            cid: info.cid,
            sid: info.sid,
            status: String::from("waiting"),
            created_time: Some(now_ms()),
            download_progress: Some(0),
            merge_progress: Some(0),
            convert_progress: Some(0),
            ..Default::default()
        };
        lock(&self.tasks).insert(id.clone(), Arc::new(Mutex::new(task)));
        lock(&self.controls).insert(id.clone(), Arc::new(Control::default()));
        self.save_all();
        self.emit_full();
        self.spawn_task(id);
    }

    pub fn add_tasks(&self, tasks: Vec<MediaDownloadInfo>) {
        for task in tasks {
            self.add_task(task);
        }
    }

    pub fn pause_task(&self, id: &str) {
        let Some(task) = self.task(id) else {
            return;
        };
        let control = self.control(id);
        control.paused.store(true, Ordering::SeqCst);
        {
            let mut current = task_lock(&task);
            current.status = match current.status.as_str() {
                "converting" | "convertPaused" => String::from("convertPaused"),
                "merging" | "mergePaused" => String::from("mergePaused"),
                _ => String::from("downloadPaused"),
            };
        }
        self.save_all();
        self.emit_snapshot(&task, true);
    }

    pub fn resume_task(&self, id: &str) {
        let Some(task) = self.task(id) else {
            return;
        };
        let control = self.control(id);
        control.paused.store(false, Ordering::SeqCst);
        control.cancelled.store(false, Ordering::SeqCst);
        {
            let mut current = task_lock(&task);
            if matches!(
                current.status.as_str(),
                "downloadPaused" | "mergePaused" | "convertPaused" | "waiting"
            ) {
                current.status = String::from("waiting");
                current.error = None;
            }
        }
        self.save_all();
        self.emit_snapshot(&task, true);
        self.spawn_task(String::from(id));
    }

    pub fn retry_task(&self, id: &str) {
        let Some(task) = self.task(id) else {
            return;
        };
        {
            let old = self.control(id);
            old.cancelled.store(true, Ordering::SeqCst);
        }
        let control = Arc::new(Control::default());
        lock(&self.controls).insert(String::from(id), control);
        {
            let mut current = task_lock(&task);
            current.status = String::from("waiting");
            current.error = None;
            current.download_progress = Some(0);
            current.merge_progress = Some(0);
            current.convert_progress = Some(0);
            current.downloaded_bytes = Some(0);
        }
        self.save_all();
        self.emit_full();
        self.spawn_task(String::from(id));
    }

    pub fn cancel_task(&self, id: &str) {
        if let Some(control) = lock(&self.controls).remove(id) {
            control.cancelled.store(true, Ordering::SeqCst);
        }
        let removed = lock(&self.tasks).remove(id);
        if let Some(task) = removed {
            let temp_dir = task_lock(&task).temp_dir.clone();
            if let Some(dir) = temp_dir {
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(600));
                    let _ = fs::remove_dir_all(dir);
                });
            }
        }
        self.save_all();
        self.emit_full();
    }

    pub fn clear_tasks(&self) {
        {
            let controls = lock(&self.controls);
            for control in controls.values() {
                control.cancelled.store(true, Ordering::SeqCst);
            }
        }
        lock(&self.controls).clear();
        let tasks: Vec<Arc<Mutex<DownloadTask>>> = {
            let mut guard = lock(&self.tasks);
            let values = guard.values().cloned().collect();
            guard.clear();
            values
        };
        let dirs: Vec<String> = tasks
            .iter()
            .filter_map(|task| task_lock(task).temp_dir.clone())
            .collect();
        if !dirs.is_empty() {
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(600));
                for dir in dirs {
                    let _ = fs::remove_dir_all(dir);
                }
            });
        }
        self.save_all();
        self.emit_full();
    }

    fn spawn_task(&self, id: String) {
        let manager = self.clone();
        std::thread::spawn(move || {
            let _permit = manager.gate.acquire();
            manager.run_task(&id);
        });
    }

    fn run_task(&self, id: &str) {
        let Some(task) = self.task(id) else {
            return;
        };
        let control = self.control(id);
        if control.cancelled.load(Ordering::SeqCst) || control.paused.load(Ordering::SeqCst) {
            return;
        }

        match self.execute(&task, &control) {
            Ok(()) => {}
            Err(error) if error == ERR_EXPANDED => {}
            Err(error) if error == ERR_CANCELLED || control.cancelled.load(Ordering::SeqCst) => {
                let temp_dir = task_lock(&task).temp_dir.clone();
                if let Some(dir) = temp_dir {
                    let _ = fs::remove_dir_all(dir);
                }
            }
            Err(error) if error == ERR_PAUSED || control.paused.load(Ordering::SeqCst) => {
                {
                    let mut current = task_lock(&task);
                    current.status = match current.status.as_str() {
                        "converting" | "convertPaused" => String::from("convertPaused"),
                        "merging" | "mergePaused" => String::from("mergePaused"),
                        _ => String::from("downloadPaused"),
                    };
                }
                self.save_all();
                self.emit_snapshot(&task, true);
            }
            Err(error) => {
                {
                    let mut current = task_lock(&task);
                    current.status = String::from("failed");
                    current.error = Some(error);
                }
                self.save_all();
                self.emit_snapshot(&task, true);
            }
        }
    }

    fn execute(&self, task: &Arc<Mutex<DownloadTask>>, control: &Arc<Control>) -> Result<(), String> {
        {
            let mut current = task_lock(task);
            current.status = String::from("downloading");
            current.error = None;
            current.download_progress = Some(0);
            current.merge_progress = Some(0);
            current.convert_progress = Some(0);
            current.downloaded_bytes = Some(0);
        }
        self.emit_snapshot(task, true);

        self.resolve_video_pages(task)?;
        if control.cancelled.load(Ordering::SeqCst) {
            return Err(String::from(ERR_CANCELLED));
        }

        self.ensure_urls(task)?;
        self.measure_sizes(task)?;
        self.download_streams(task, control)?;

        if control.paused.load(Ordering::SeqCst) {
            return Err(String::from(ERR_PAUSED));
        }

        self.convert(task, control)?;

        {
            let mut current = task_lock(task);
            current.status = String::from("completed");
            current.download_progress = Some(100);
            current.convert_progress = Some(100);
        }
        self.save_all();
        self.emit_snapshot(task, true);
        Ok(())
    }

    fn resolve_video_pages(&self, task: &Arc<Mutex<DownloadTask>>) -> Result<(), String> {
        let (bvid, cid, output_type, title, cover) = {
            let current = task_lock(task);
            (
                current.bvid.clone(),
                current.cid.clone(),
                current.output_file_type.clone(),
                current.title.clone(),
                current.cover.clone(),
            )
        };
        let Some(bvid) = bvid.filter(|value| !value.trim().is_empty()) else {
            return Ok(());
        };
        if cid.and_then(|value| value_to_i64(&value)).is_some() {
            return Ok(());
        }

        let view = bili::video_view_raw(&bvid)?;
        let pages = view
            .pointer("/data/pages")
            .and_then(|value| value.as_array())
            .cloned()
            .unwrap_or_default();
        if pages.is_empty() {
            return Err(String::from("无法获取视频分集信息"));
        }

        if pages.len() == 1 {
            let cid = pages[0].get("cid").cloned().unwrap_or(Value::Null);
            task_lock(task).cid = Some(cid);
            return Ok(());
        }

        let id = task_lock(task).id.clone();
        self.cancel_task(&id);
        for page in pages {
            let page_title = page
                .get("part")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .map(String::from)
                .unwrap_or_else(|| title.clone());
            let page_cover = page
                .get("first_frame")
                .and_then(|value| value.as_str())
                .filter(|value| !value.trim().is_empty())
                .map(String::from)
                .or_else(|| cover.clone());
            self.add_task(MediaDownloadInfo {
                output_file_type: Some(output_type.clone()),
                title: Some(page_title),
                cover: page_cover,
                bvid: Some(bvid.clone()),
                cid: page.get("cid").cloned(),
                sid: None,
            });
        }
        Err(String::from(ERR_EXPANDED))
    }

    fn ensure_urls(&self, task: &Arc<Mutex<DownloadTask>>) -> Result<(), String> {
        let (output_type, bvid, cid, sid, audio_url, video_url) = {
            let current = task_lock(task);
            (
                current.output_file_type.clone(),
                current.bvid.clone(),
                current.cid.clone(),
                current.sid.clone(),
                current.audio_url.clone(),
                current.video_url.clone(),
            )
        };

        let need_audio = !url_valid(&audio_url);
        let need_video = output_type == "video" && !url_valid(&video_url);
        if !need_audio && !need_video {
            return Ok(());
        }

        if let Some(sid) = sid.and_then(|value| value_to_string(&value)) {
            if !sid.chars().all(|ch| ch.is_ascii_alphanumeric()) {
                return Err(String::from("音频 sid 无效"));
            }
            let value = self.audio_stream_url(&sid)?;
            let data = value.get("data").cloned().unwrap_or(Value::Null);
            let url = data
                .get("cdns")
                .and_then(|item| item.as_array())
                .and_then(|list| list.first())
                .and_then(|item| item.as_str())
                .map(String::from)
                .ok_or_else(|| String::from("无法获取音频下载链接"))?;
            let kind = data.get("type").and_then(|item| item.as_i64()).unwrap_or(0);
            let codecs = if kind == 3 { "flac" } else { "aac" };
            let bandwidth = match kind {
                0 => 128000,
                1 => 192000,
                2 => 320000,
                _ => 0,
            };
            let mut current = task_lock(task);
            current.audio_url = Some(url);
            current.audio_codecs = Some(String::from(codecs));
            current.audio_bandwidth = Some(bandwidth);
            return Ok(());
        }

        let (Some(bvid), Some(cid)) = (bvid, cid.and_then(|value| value_to_i64(&value))) else {
            return Err(String::from("缺少下载链接参数"));
        };

        let value = bili::playurl_raw(&bvid, cid)?;
        let dash = value
            .pointer("/data/dash")
            .cloned()
            .ok_or_else(|| String::from("无法获取视频播放信息"))?;

        let audio = audio_stream_from_dash(&dash);
        let video = if output_type == "video" {
            pick_video_from_dash(&dash)
        } else {
            None
        };
        let duration = dash
            .get("duration")
            .and_then(|item| item.as_i64())
            .filter(|value| *value > 0);

        if need_audio && audio.is_none() {
            return Err(String::from("该视频没有可用的音频流"));
        }
        if output_type == "video" && need_video && video.is_none() {
            return Err(String::from("无法获取视频下载链接"));
        }

        let mut current = task_lock(task);
        if let Some(audio) = audio {
            current.audio_url = Some(audio.url);
            current.audio_codecs = Some(audio.codecs);
            current.audio_bandwidth = Some(audio.bandwidth);
        }
        if let Some(video) = video {
            current.video_url = Some(video.url);
            current.video_resolution = Some(video.resolution);
            current.video_frame_rate = Some(video.frame_rate);
        }
        if let Some(duration) = duration {
            current.duration_secs = Some(duration);
        }
        Ok(())
    }

    fn audio_stream_url(&self, sid: &str) -> Result<Value, String> {
        let response = bili::http_request(HttpRequest {
            method: String::from("GET"),
            url: format!(
                "https://api.bilibili.com/audio/music-service-c/url?songid={}&quality=3&privilege=2&platform=web",
                sid
            ),
            headers: Vec::new(),
            body: None,
            skip_cookies: false,
        })?;
        serde_json::from_str(&response.body).map_err(|error| format!("解析音频链接失败: {:?}", error))
    }

    fn measure_sizes(&self, task: &Arc<Mutex<DownloadTask>>) -> Result<(), String> {
        let (audio_url, video_url, output_type) = {
            let current = task_lock(task);
            (
                current.audio_url.clone(),
                current.video_url.clone(),
                current.output_file_type.clone(),
            )
        };

        let mut total: i64 = 0;
        let audio_size = match audio_url {
            Some(url) => {
                let size = probe_size(&url)?;
                if size == 0 {
                    return Err(String::from("无法获取音频文件大小"));
                }
                size as i64
            }
            None => 0,
        };
        total += audio_size;

        let video_size = if output_type == "video" {
            match video_url {
                Some(url) => {
                    let size = probe_size(&url)?;
                    if size == 0 {
                        return Err(String::from("无法获取视频文件大小"));
                    }
                    size as i64
                }
                None => 0,
            }
        } else {
            0
        };
        total += video_size;

        {
            let mut current = task_lock(task);
            current.audio_total_bytes = Some(audio_size);
            current.video_total_bytes = Some(video_size);
            current.total_bytes = Some(total);
        }
        Ok(())
    }

    fn download_streams(
        &self,
        task: &Arc<Mutex<DownloadTask>>,
        control: &Arc<Control>,
    ) -> Result<(), String> {
        let (audio_url, video_url, output_type, total, audio_total, video_total) = {
            let current = task_lock(task);
            (
                current.audio_url.clone(),
                current.video_url.clone(),
                current.output_file_type.clone(),
                current.total_bytes.unwrap_or(0),
                current.audio_total_bytes.unwrap_or(0),
                current.video_total_bytes.unwrap_or(0),
            )
        };

        let temp_dir = self
            .app
            .path()
            .temp_dir()
            .unwrap_or_else(|_| std::env::temp_dir())
            .join("biu-temp-downloader")
            .join(task_lock(task).id.clone());
        fs::create_dir_all(&temp_dir).map_err(|error| format!("创建临时目录失败: {:?}", error))?;

        let audio_path = temp_dir.join("audio.m4s");
        let video_path = temp_dir.join("video.m4s");
        {
            let mut current = task_lock(task);
            current.temp_dir = Some(temp_dir.to_string_lossy().to_string());
            current.audio_temp_path = Some(audio_path.to_string_lossy().to_string());
            if output_type == "video" {
                current.video_temp_path = Some(video_path.to_string_lossy().to_string());
            }
        }

        if let Some(url) = audio_url {
            self.download_file(task, control, &url, &audio_path, audio_total, total, "audio")?;
        }
        if output_type == "video" {
            if let Some(url) = video_url {
                self.download_file(task, control, &url, &video_path, video_total, total, "video")?;
            }
        }
        Ok(())
    }

    fn download_file(
        &self,
        task: &Arc<Mutex<DownloadTask>>,
        control: &Arc<Control>,
        url: &str,
        dest: &Path,
        stream_total: i64,
        task_total: i64,
        kind: &str,
    ) -> Result<(), String> {
        let audio_total = task_lock(task).audio_total_bytes.unwrap_or(0);
        let base = if kind == "video" { audio_total } else { 0 };

        let mut offset = fs::metadata(dest).map(|meta| meta.len()).unwrap_or(0);
        if stream_is_complete(offset, stream_total) {
            return Ok(());
        }

        let mut request = crate::services::proxy::agent().get(url)
            .header("User-Agent", USER_AGENT)
            .header("Referer", "https://www.bilibili.com/")
            .header("Origin", "https://www.bilibili.com");
        if offset > 0 {
            request = request.header("Range", &format!("bytes={}-", offset));
        }

        let mut response = request
            .call()
            .map_err(|error| format!("下载请求失败: {:?}", error))?;

        if offset > 0 && response.status().as_u16() != 206 {
            offset = 0;
        }

        let mut file = if offset > 0 {
            fs::OpenOptions::new()
                .append(true)
                .open(dest)
                .map_err(|error| format!("打开临时文件失败: {:?}", error))?
        } else {
            fs::File::create(dest).map_err(|error| format!("创建临时文件失败: {:?}", error))?
        };

        let mut reader = response.body_mut().as_reader();
        let mut buffer = vec![0u8; READ_CHUNK];

        loop {
            if control.cancelled.load(Ordering::SeqCst) {
                return Err(String::from(ERR_CANCELLED));
            }
            if control.paused.load(Ordering::SeqCst) {
                return Err(String::from(ERR_PAUSED));
            }

            let read = match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) => return Err(format!("读取数据失败: {:?}", error)),
            };
            file.write_all(&buffer[..read])
                .map_err(|error| format!("写入临时文件失败: {:?}", error))?;
            offset += read as u64;

            let downloaded = base + offset as i64;
            {
                let mut current = task_lock(task);
                current.downloaded_bytes = Some(downloaded);
                current.download_progress = Some(if task_total > 0 {
                    ((downloaded as f64 / task_total as f64) * 100.0).min(99.0) as i64
                } else {
                    0
                });
            }
            self.emit_snapshot(task, false);
        }

        file.flush()
            .map_err(|error| format!("写入临时文件失败: {:?}", error))?;
        Ok(())
    }

    #[cfg(biu_ffmpeg_remux)]
    fn convert_native(&self, task: &Arc<Mutex<DownloadTask>>, control: &Arc<Control>) -> Result<(), String> {
        use crate::services::remux::{remux_file, RemuxError};

        let (output_type, title, audio_temp, video_temp, audio_codecs, duration) = {
            let current = task_lock(task);
            (
                current.output_file_type.clone(),
                current.title.clone(),
                current.audio_temp_path.clone(),
                current.video_temp_path.clone(),
                current.audio_codecs.clone(),
                current.duration_secs.unwrap_or(0),
            )
        };

        if output_type == "video" && video_temp.is_none() {
            return Err(String::from("缺少视频临时文件"));
        }
        if output_type != "video" && audio_temp.is_none() {
            return Err(String::from("缺少音频临时文件"));
        }

        let save_dir = self.save_dir();
        fs::create_dir_all(&save_dir).map_err(|error| format!("创建下载目录失败: {:?}", error))?;
        let extension = if output_type == "video" {
            video_ext(&audio_codecs)
        } else {
            audio_ext(&audio_codecs)
        };
        let file_name = format!("{}{}", sanitize_filename(&title), extension);
        let save_path = available_path(&save_dir.join(&file_name));

        {
            let mut current = task_lock(task);
            current.status = String::from("converting");
            current.file_name = Some(
                save_path
                    .file_name()
                    .map(|value| value.to_string_lossy().to_string())
                    .unwrap_or_else(|| file_name.clone()),
            );
            current.save_path = Some(save_path.to_string_lossy().to_string());
            current.save_dir = Some(save_dir.to_string_lossy().to_string());
            current.convert_progress = Some(0);
        }
        self.emit_snapshot(task, true);

        let format_name = match extension {
            ".mp4" => "mp4",
            ".mkv" => "matroska",
            ".m4a" => "ipod",
            ".flac" => "flac",
            ".mp3" => "mp3",
            _ => "mp4",
        };
        let faststart = extension == ".mp4";

        let manager = self.clone();
        let cb_task = task.clone();
        let cb_control = control.clone();
        let mut last_emit = Instant::now();
        let mut on_progress = |position: f64, duration_secs: f64| -> i32 {
            if cb_control.cancelled.load(Ordering::SeqCst) {
                return 1;
            }
            if cb_control.paused.load(Ordering::SeqCst) {
                return 2;
            }
            let total = if duration_secs > 0.0 {
                duration_secs
            } else {
                duration.max(1) as f64
            };
            let percent = if total > 0.0 {
                ((position / total) * 100.0).clamp(0.0, 99.0) as i64
            } else {
                0
            };
            task_lock(&cb_task).convert_progress = Some(percent);
            if last_emit.elapsed() >= EMIT_INTERVAL {
                manager.emit_snapshot(&cb_task, false);
                last_emit = Instant::now();
            }
            0
        };

        let result = remux_file(
            video_temp.as_deref().map(Path::new),
            audio_temp.as_deref().map(Path::new),
            &save_path,
            format_name,
            faststart,
            duration as f64,
            &mut on_progress,
        );

        match result {
            Ok(()) => {
                task_lock(task).convert_progress = Some(100);
                self.emit_snapshot(task, false);
                if let Some(path) = audio_temp {
                    let _ = fs::remove_file(path);
                }
                if let Some(path) = video_temp {
                    let _ = fs::remove_file(path);
                }
                Ok(())
            }
            Err(RemuxError::Cancelled) => {
                let _ = fs::remove_file(&save_path);
                Err(String::from(ERR_CANCELLED))
            }
            Err(RemuxError::Paused) => {
                let _ = fs::remove_file(&save_path);
                Err(String::from(ERR_PAUSED))
            }
            Err(RemuxError::Failed(detail)) => {
                let _ = fs::remove_file(&save_path);
                Err(format!("ffmpeg 转换失败: {}", detail))
            }
        }
    }

    #[cfg(not(biu_ffmpeg_remux))]
    fn convert_external(&self, task: &Arc<Mutex<DownloadTask>>, control: &Arc<Control>) -> Result<(), String> {
        let (output_type, title, audio_temp, video_temp, audio_codecs, duration) = {
            let current = task_lock(task);
            (
                current.output_file_type.clone(),
                current.title.clone(),
                current.audio_temp_path.clone(),
                current.video_temp_path.clone(),
                current.audio_codecs.clone(),
                current.duration_secs.unwrap_or(0),
            )
        };

        let ffmpeg = if let Some(configured) = configured_ffmpeg(&self.app) {
            FfmpegBinary::external(configured)
        } else if let Some(embedded) = FfmpegBinary::embedded() {
            embedded
        } else {
            FfmpegBinary::external(
                find_ffmpeg(&self.app)
                    .ok_or_else(|| String::from("未找到 ffmpeg，无法转换音频/视频文件"))?,
            )
        };
        ensure_executable(&ffmpeg.path);

        let save_dir = self.save_dir();
        fs::create_dir_all(&save_dir).map_err(|error| format!("创建下载目录失败: {:?}", error))?;
        let extension = if output_type == "video" {
            video_ext(&audio_codecs)
        } else {
            audio_ext(&audio_codecs)
        };
        let file_name = format!("{}{}", sanitize_filename(&title), extension);
        let save_path = available_path(&save_dir.join(&file_name));

        {
            let mut current = task_lock(task);
            current.status = String::from("converting");
            current.file_name = Some(
                save_path
                    .file_name()
                    .map(|value| value.to_string_lossy().to_string())
                    .unwrap_or_else(|| file_name.clone()),
            );
            current.save_path = Some(save_path.to_string_lossy().to_string());
            current.save_dir = Some(save_dir.to_string_lossy().to_string());
            current.convert_progress = Some(0);
        }
        self.emit_snapshot(task, true);

        let mut args: Vec<String> = vec![String::from("-y")];
        if output_type == "video" {
            let Some(video_temp) = &video_temp else {
                return Err(String::from("缺少视频临时文件"));
            };
            args.push(String::from("-i"));
            args.push(video_temp.to_string());
            if let Some(audio_temp) = &audio_temp {
                args.push(String::from("-i"));
                args.push(audio_temp.clone());
                args.push(String::from("-c:v"));
                args.push(String::from("copy"));
                args.push(String::from("-c:a"));
                args.push(String::from("copy"));
                args.push(String::from("-shortest"));
            } else {
                args.push(String::from("-c:v"));
                args.push(String::from("copy"));
            }
            if extension == ".mp4" {
                args.push(String::from("-movflags"));
                args.push(String::from("+faststart"));
            }
        } else {
            let Some(audio_temp) = &audio_temp else {
                return Err(String::from("缺少音频临时文件"));
            };
            args.push(String::from("-i"));
            args.push(audio_temp.to_string());
            args.push(String::from("-c:a"));
            args.push(String::from("copy"));
        }
        args.push(String::from("-stats_period"));
        args.push(String::from("0.5"));
        args.push(save_path.to_string_lossy().to_string());

        let mut command = std::process::Command::new(&ffmpeg.path);
        command
            .args(&args)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }

        let mut child = command
            .spawn()
            .map_err(|error| format!("启动 ffmpeg 失败: {:?}", error))?;

        let progress = Arc::new(AtomicI64::new(0));
        let error_text = Arc::new(Mutex::new(String::new()));

        let stderr_handle = child.stderr.take().map(|mut stderr| {
            let progress = progress.clone();
            let error_text = error_text.clone();
            let duration = (duration.max(1)) as f64;
            std::thread::spawn(move || {
                let mut buffer = [0u8; 4096];
                let mut tail: Vec<u8> = Vec::new();
                let mut pending: Vec<u8> = Vec::new();
                loop {
                    let read = match stderr.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(read) => read,
                        Err(_) => break,
                    };
                    tail.extend_from_slice(&buffer[..read]);
                    if tail.len() > 16384 {
                        let cut = tail.len() - 8192;
                        tail.drain(..cut);
                    }
                    let mut combined = std::mem::take(&mut pending);
                    combined.extend_from_slice(&buffer[..read]);
                    let text = String::from_utf8_lossy(&combined);
                    if let Some(index) = text.rfind("time=") {
                        if let Some(seconds) = parse_ffmpeg_time(&text[index + 5..]) {
                            let percent = (seconds / duration * 100.0).clamp(0.0, 99.0) as i64;
                            progress.store(percent, Ordering::Relaxed);
                        }
                    }
                    let keep = combined.len().saturating_sub(64);
                    pending = combined.split_off(keep);
                }
                *lock(&error_text) = String::from_utf8_lossy(&tail).to_string();
            })
        });

        let mut last_emit = Instant::now();
        loop {
            if control.cancelled.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_file(&save_path);
                return Err(String::from(ERR_CANCELLED));
            }
            if control.paused.load(Ordering::SeqCst) {
                let _ = child.kill();
                let _ = child.wait();
                let _ = fs::remove_file(&save_path);
                return Err(String::from(ERR_PAUSED));
            }

            match child.try_wait() {
                Ok(Some(status)) => {
                    if status.success() {
                        break;
                    }
                    let message = lock(&error_text).trim().to_string();
                    let _ = fs::remove_file(&save_path);
                    let detail: String = message.chars().rev().take(400).collect::<String>().chars().rev().collect();
                    return Err(if detail.is_empty() {
                        String::from("ffmpeg 转换失败")
                    } else {
                        format!("ffmpeg 转换失败: {}", detail)
                    });
                }
                Ok(None) => {}
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("等待 ffmpeg 失败: {:?}", error));
                }
            }

            if last_emit.elapsed() >= EMIT_INTERVAL {
                let percent = progress.load(Ordering::Relaxed);
                task_lock(task).convert_progress = Some(percent);
                self.emit_snapshot(task, false);
                last_emit = Instant::now();
            }
            std::thread::sleep(Duration::from_millis(120));
        }

        if let Some(handle) = stderr_handle {
            let _ = handle.join();
        }

        task_lock(task).convert_progress = Some(100);

        if let Some(path) = audio_temp {
            let _ = fs::remove_file(path);
        }
        if let Some(path) = video_temp {
            let _ = fs::remove_file(path);
        }
        Ok(())
    }

    fn convert(&self, task: &Arc<Mutex<DownloadTask>>, control: &Arc<Control>) -> Result<(), String> {
        #[cfg(biu_ffmpeg_remux)]
        {
            self.convert_native(task, control)
        }
        #[cfg(not(biu_ffmpeg_remux))]
        {
            self.convert_external(task, control)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::stream_is_complete;

    #[test]
    fn completed_audio_is_skipped_when_video_is_still_partial() {
        let audio_size: i64 = 1_000_000;
        let video_size: i64 = 5_000_000;
        assert!(stream_is_complete(audio_size as u64, audio_size));
        assert!(!stream_is_complete(500_000, audio_size));
        assert!(stream_is_complete(video_size as u64, video_size));
    }
}
