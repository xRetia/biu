use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use md5::{Digest, Md5};

const MAX_UPSTREAM_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_REGISTERED_SOURCES: usize = 4096;
const ALLOWED_ORIGINS: [&str; 3] = [
    "http://tauri.localhost",
    "https://tauri.localhost",
    "tauri://localhost",
];

fn allowed_origin(headers: &[(String, String)]) -> Option<String> {
    headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("origin"))
        .map(|(_, value)| value.trim())
        .filter(|value| ALLOWED_ORIGINS.iter().any(|allowed| allowed.eq_ignore_ascii_case(value)))
        .map(String::from)
}

fn cors_headers(origin: Option<&str>) -> String {
    match origin {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Private-Network: true\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\nVary: Origin\r\n"
        ),
        None => String::from("Vary: Origin\r\n"),
    }
}

/// 远程源的连续前缀缓存状态：只缓存 `[0, cached_size)` 连续区间，避免 seek 跳跃留洞。
struct SeekCacheState {
    file: PathBuf,
    cached_size: u64,
    /// 资源总字节数（来自上游 Content-Range/Content-Length，另存同名 `.total` 文件跨运行复用）。
    total_size: Option<u64>,
}

struct Inner {
    token_to_source: HashMap<String, String>,
    source_to_token: HashMap<String, String>,
    /// token 最近使用序号（单调递增），淘汰时优先清最久未用的，避免踢掉正在播放的流。
    last_used: HashMap<String, u64>,
    /// token → seek 前缀缓存文件状态。
    seek_cache: HashMap<String, SeekCacheState>,
    /// 正在写透缓存的 token，避免同一 token 并发写同一文件交错。
    cache_writing: HashSet<String>,
}

struct AudioProxy {
    port: u16,
    inner: Mutex<Inner>,
    counter: AtomicU64,
}

static PROXY: OnceLock<AudioProxy> = OnceLock::new();
/// seek 前缀缓存目录（位于 `app_cache_dir/audio`，与「播放音频缓存」清理项同目录）。
static CACHE_DIR: OnceLock<PathBuf> = OnceLock::new();

/// 启动仅监听 127.0.0.1 的流式音频代理，供 WebView 音频元素按 Range 请求边下边播。
pub fn start(cache_dir: Option<PathBuf>) -> Result<(), String> {
    if PROXY.get().is_some() {
        return Ok(());
    }
    if let Some(dir) = cache_dir {
        let _ = std::fs::create_dir_all(&dir);
        let _ = CACHE_DIR.set(dir);
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("绑定音频代理端口失败: {error:?}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("读取音频代理端口失败: {error:?}"))?
        .port();
    let proxy = AudioProxy {
        port,
        inner: Mutex::new(Inner {
            token_to_source: HashMap::new(),
            source_to_token: HashMap::new(),
            last_used: HashMap::new(),
            seek_cache: HashMap::new(),
            cache_writing: HashSet::new(),
        }),
        counter: AtomicU64::new(0),
    };
    if PROXY.set(proxy).is_err() {
        return Ok(());
    }
    std::thread::Builder::new()
        .name(String::from("biu-audio-proxy"))
        .spawn(move || {
            for stream in listener.incoming().flatten() {
                std::thread::spawn(move || handle_connection(stream));
            }
        })
        .map_err(|error| format!("启动音频代理线程失败: {error:?}"))?;
    Ok(())
}

/// 用户或本地路径登记流式音频地址，同一来源复用同一 token。
pub fn stream_url(source: &str) -> Result<String, String> {
    let proxy = PROXY
        .get()
        .ok_or_else(|| String::from("音频代理未启动"))?;
    let normalized = normalize_source(source)?;
    let token = {
        let mut guard = proxy
            .inner
            .lock()
            .map_err(|_| String::from("音频代理状态异常"))?;
        evict_half_least_recently_used(&mut guard);
        let stamp = proxy.counter.fetch_add(1, Ordering::Relaxed);
        if let Some(token) = guard.source_to_token.get(&normalized).cloned() {
            guard.last_used.insert(token.clone(), stamp);
            token
        } else {
            let sequence = proxy.counter.fetch_add(1, Ordering::SeqCst);
            let token = make_token(sequence, &normalized);
            guard
                .source_to_token
                .insert(normalized.clone(), token.clone());
            if let Some(dir) = CACHE_DIR.get() {
                let file = dir.join(format!("seek-{}.bin", source_digest(&normalized)));
                // 复用上次运行留下的同名缓存文件（仍是合法连续前缀），没有则从 0 开始
                let cached_size = std::fs::metadata(&file).map(|meta| meta.len()).unwrap_or(0);
                let total_size = read_cached_total_size(&file, cached_size);
                guard.seek_cache.insert(
                    token.clone(),
                    SeekCacheState {
                        file,
                        cached_size,
                        total_size,
                    },
                );
            }
            guard.token_to_source.insert(token.clone(), normalized);
            guard.last_used.insert(token.clone(), stamp);
            token
        }
    };
    Ok(format!("http://127.0.0.1:{}/stream/{}", proxy.port, token))
}

#[cfg(windows)]
pub fn video_preview_url(id: &str) -> Result<String, String> {
    let proxy = PROXY.get().ok_or("本地视频预览服务未启动")?;
    Ok(format!("http://127.0.0.1:{}/lyrics-preview/{id}", proxy.port))
}

impl AudioProxy {
    fn lookup(&self, token: &str) -> Option<String> {
        let mut guard = self.inner.lock().ok()?;
        let source = guard.token_to_source.get(token).cloned()?;
        // 每次 Range 请求都刷新使用时间，正在播放的流不会被容量淘汰踢掉
        let stamp = self.counter.fetch_add(1, Ordering::Relaxed);
        guard.last_used.insert(token.to_string(), stamp);
        Some(source)
    }
}

/// 删除 seek 缓存文件及其 `.total` sidecar。
fn remove_seek_cache_files(file: &Path) {
    let _ = std::fs::remove_file(file);
    let _ = std::fs::remove_file(total_size_file(file));
}

/// 登记数达到上限时按 last_used 从旧到新淘汰一半；`last_used` 由 `stream_url`/`lookup` 刷新。
fn evict_half_least_recently_used(inner: &mut Inner) {
    if inner.source_to_token.len() < MAX_REGISTERED_SOURCES {
        return;
    }
    let mut by_age: Vec<(String, u64)> = inner
        .last_used
        .iter()
        .map(|(token, stamp)| (token.clone(), *stamp))
        .collect();
    by_age.sort_by_key(|(_, stamp)| *stamp);
    let evict_count = by_age.len() / 2;
    let mut evicted_files: Vec<PathBuf> = Vec::new();
    for (token, _) in by_age.into_iter().take(evict_count) {
        if let Some(source) = inner.token_to_source.remove(&token) {
            inner.source_to_token.remove(&source);
        }
        inner.last_used.remove(&token);
        inner.cache_writing.remove(&token);
        if let Some(state) = inner.seek_cache.remove(&token) {
            evicted_files.push(state.file);
        }
    }
    for file in evicted_files {
        // 当前 source 与 token 一一映射，但仍确认没有剩余 token 引用同一缓存文件
        let still_referenced = inner.seek_cache.values().any(|state| state.file == file);
        if !still_referenced {
            remove_seek_cache_files(&file);
        }
    }
}

fn source_digest(source: &str) -> String {
    let digest = Md5::digest(source.as_bytes());
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// 解析客户端 Range 的起始偏移；无 Range 视为 0；后缀范围（bytes=-N）或不可解析返回 None（不参与缓存）。
fn requested_range_start(range: Option<&str>) -> Option<u64> {
    match range {
        None => Some(0),
        Some(value) => {
            let spec = value.trim().strip_prefix("bytes=")?;
            let first = spec.split(',').next()?.trim();
            let (start_text, _) = first.split_once('-')?;
            let start_text = start_text.trim();
            if start_text.is_empty() {
                return None;
            }
            start_text.parse::<u64>().ok()
        }
    }
}

/// 解析客户端 Range 的结束偏移；开区间与后缀范围返回 None。
fn requested_range_end(range: Option<&str>) -> Option<u64> {
    let spec = range?.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (_, end_text) = first.split_once('-')?;
    let end_text = end_text.trim();
    if end_text.is_empty() {
        return None;
    }
    end_text.parse::<u64>().ok()
}

/// 请求落在已缓存前缀内时给出本地切片区间；起点在缓存末尾及之外返回 None（交给上游，末尾走连续延伸）。
fn cached_slice_bounds(start: u64, requested_end: Option<u64>, cached_size: u64) -> Option<(u64, u64)> {
    if cached_size == 0 || start >= cached_size {
        return None;
    }
    let end = requested_end.unwrap_or(u64::MAX).min(cached_size - 1);
    (end >= start).then_some((start, end))
}

/// 从 `Content-Range: bytes start-end/total` 解析资源总长度；`total` 为 `*` 或格式不符返回 None。
fn content_range_total(value: &str) -> Option<u64> {
    let (unit, spec) = value.trim().split_once(' ')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (_, total) = spec.split_once('/')?;
    let total = total.trim();
    if total == "*" {
        return None;
    }
    total.parse().ok()
}

/// 解析 `Content-Range: bytes start-end/total` 的起始偏移；格式不符返回 None。
fn content_range_start(value: &str) -> Option<u64> {
    let (unit, spec) = value.trim().split_once(' ')?;
    if !unit.eq_ignore_ascii_case("bytes") {
        return None;
    }
    let (range, _) = spec.split_once('/')?;
    let (start, _) = range.trim().split_once('-')?;
    start.trim().parse().ok()
}

/// 上游响应是否为从 `offset` 开始的原始字节流，只有这样才能安全写透缓存。
/// 206 需要 Content-Range 起始等于 offset；200 全量响应只允许从 0 写起。
fn response_starts_at(status: u16, content_range_start: Option<u64>, offset: u64) -> bool {
    match status {
        206 => content_range_start == Some(offset),
        200 => offset == 0,
        _ => false,
    }
}

/// 命中已缓存前缀时给出本地切片区间与真实总长度。总长度未知（旧缓存没有记录）时不给切片，
/// 否则 `Content-Range: bytes X-Y/*` 会被 Chromium 媒体栈当成资源到此结束，播到切片末尾就停住。
fn cached_slice_range(
    start: u64,
    requested_end: Option<u64>,
    cached_size: u64,
    total: Option<u64>,
) -> Option<(u64, u64, u64)> {
    let total = total?;
    let (begin, end) = cached_slice_bounds(start, requested_end, cached_size.min(total))?;
    Some((begin, end, total))
}

fn total_size_file(cache_file: &Path) -> PathBuf {
    cache_file.with_extension("total")
}

/// 读取跨运行保存的资源总长度；没有缓存内容、记录缺失或小于已缓存前缀时视为未知。
fn read_cached_total_size(cache_file: &Path, cached_size: u64) -> Option<u64> {
    if cached_size == 0 {
        return None;
    }
    let text = std::fs::read_to_string(total_size_file(cache_file)).ok()?;
    text.trim()
        .parse::<u64>()
        .ok()
        .filter(|total| *total >= cached_size)
}

fn write_cached_total_size(cache_file: &Path, total: u64) {
    if let Some(parent) = cache_file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::write(total_size_file(cache_file), total.to_string());
}

/// 以磁盘实际状态校正内存中的连续前缀长度：缓存文件被清理时归零，文件长度变化时以实际为准。
fn sync_cache_state_with_disk(state: &mut SeekCacheState) {
    let actual_size = std::fs::metadata(&state.file)
        .map(|metadata| metadata.len())
        .unwrap_or(0);
    if state.cached_size != actual_size {
        state.cached_size = actual_size;
    }
    if let Some(total) = state.total_size {
        if total < actual_size {
            state.total_size = None;
        }
    }
}

/// 取 token 的 seek 缓存快照（文件路径、已连续缓存的字节数与资源总长度）。
fn seek_cache_snapshot(token: &str) -> Option<(PathBuf, u64, Option<u64>)> {
    let mut guard = PROXY.get()?.inner.lock().ok()?;
    let state = guard.seek_cache.get_mut(token)?;
    sync_cache_state_with_disk(state);
    Some((state.file.clone(), state.cached_size, state.total_size))
}

/// 播放音频缓存被清理后调用：丢弃内存中的 seek 前缀状态，后续请求按磁盘实际状态重新同步。
pub fn invalidate_seek_cache() {
    let Some(proxy) = PROXY.get() else {
        return;
    };
    let Ok(mut guard) = proxy.inner.lock() else {
        return;
    };
    for state in guard.seek_cache.values_mut() {
        state.cached_size = 0;
        state.total_size = None;
    }
}

/// 记录上游告知的资源总长度并写盘，后续命中前缀时可返回带真实总长度的 Content-Range。
fn remember_total_size(token: &str, total: u64) {
    let Some(proxy) = PROXY.get() else {
        return;
    };
    let Ok(mut guard) = proxy.inner.lock() else {
        return;
    };
    if let Some(state) = guard.seek_cache.get_mut(token) {
        if state.total_size == Some(total) {
            return;
        }
        state.total_size = Some(total);
        write_cached_total_size(&state.file, total);
    }
}

/// 校正磁盘状态后，若请求起点正好等于当前连续前缀末尾，则占位开始写透缓存并返回缓存文件路径。
fn begin_cache_extension(token: &str, start: u64) -> Option<PathBuf> {
    let proxy = PROXY.get()?;
    let mut guard = proxy.inner.lock().ok()?;
    let file = {
        let state = guard.seek_cache.get_mut(token)?;
        sync_cache_state_with_disk(state);
        if state.cached_size != start {
            return None;
        }
        state.file.clone()
    };
    if !guard.cache_writing.insert(token.to_owned()) {
        return None;
    }
    Some(file)
}

/// 打开写透缓存的句柄并定位到 `start`。`start > 0` 时不创建新文件，且要求现有文件长度正好等于
/// `start`，避免缓存文件被清理后凭空建出 `[0, start)` 全零前缀。父目录缺失时自动重建。
fn open_cache_file_for_append(file: &Path, start: u64) -> std::io::Result<File> {
    if let Some(parent) = file.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut handle = if start == 0 {
        std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(file)?
    } else {
        std::fs::OpenOptions::new().write(true).open(file)?
    };
    if handle.metadata()?.len() != start {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            String::from("缓存文件长度与起始偏移不一致"),
        ));
    }
    handle.seek(SeekFrom::Start(start))?;
    Ok(handle)
}

fn make_token(sequence: u64, source: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let mut hasher = Md5::new();
    hasher.update(format!("{}-{}-{}-{}", std::process::id(), nanos, sequence, source).as_bytes());
    let digest = hasher.finalize();
    let mut token = String::with_capacity(digest.len() * 2);
    for byte in digest {
        token.push_str(&format!("{byte:02x}"));
    }
    token
}

pub(crate) fn normalize_source(source: &str) -> Result<String, String> {
    let trimmed = source.trim();
    if trimmed.is_empty() {
        return Err(String::from("无效的音频地址"));
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Ok(String::from(trimmed));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(String::from("无效的音频地址"));
    }
    let mut path = if lower.starts_with("file://") {
        let rest = &trimmed["file://".len()..];
        let rest = rest.strip_prefix("localhost").unwrap_or(rest);
        percent_decode(rest)
    } else {
        String::from(trimmed)
    };
    let bytes = path.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        path.remove(0);
    }
    if !Path::new(&path).is_absolute() {
        return Err(String::from("不支持的音频地址"));
    }
    Ok(path)
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            if let Some(byte) = hex.and_then(|text| u8::from_str_radix(text, 16).ok()) {
                out.push(byte);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn handle_connection(mut stream: TcpStream) {
    let Ok(reader_stream) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::new(reader_stream);
    let Some((method, target, headers)) = read_request(&mut reader) else {
        let _ = write_simple(&mut stream, 400, "Bad Request", None);
        return;
    };
    let origin = allowed_origin(&headers);
    let origin = origin.as_deref();
    let method_upper = method.to_ascii_uppercase();
    if method_upper == "OPTIONS" {
        let _ = write_preflight(&mut stream, origin);
        return;
    }
    if method_upper != "GET" && method_upper != "HEAD" {
        let _ = write_simple(&mut stream, 405, "Method Not Allowed", origin);
        return;
    }
    let path = target.split('?').next().unwrap_or("");
    let range = headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("range"))
        .map(|(_, value)| value.as_str());
    let head_only = method_upper == "HEAD";
    // 视频预览仅在校对窗口打开期间有效，关闭后原 URL 不能再访问本地文件。
    #[cfg(windows)]
    if let Some(id) = path.strip_prefix("/lyrics-preview/") {
        if let Some(preview) = super::video_lyrics::preview_stream(id, &stream) {
            serve_local(&mut stream, Ok(preview.file), range, head_only, preview.mime, origin);
        } else {
            let _ = write_simple(&mut stream, 404, "Not Found", origin);
        }
        return;
    }
    let Some(token) = path.strip_prefix("/stream/") else {
        let _ = write_simple(&mut stream, 404, "Not Found", origin);
        return;
    };
    let Some(source) = PROXY.get().and_then(|proxy| proxy.lookup(token)) else {
        let _ = write_simple(&mut stream, 404, "Not Found", origin);
        return;
    };
    if source.starts_with("http://") || source.starts_with("https://") {
        serve_remote(&mut stream, token, &source, range, head_only, origin);
    } else {
        let file = Path::new(&source);
        serve_local(
            &mut stream,
            File::open(file),
            range,
            head_only,
            mime_for_path(file),
            origin,
        );
    }
}

type RequestHead = (String, String, Vec<(String, String)>);

fn read_request(reader: &mut BufReader<TcpStream>) -> Option<RequestHead> {
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let mut headers = Vec::new();
    let mut total = 0usize;
    loop {
        let mut header = String::new();
        let read = reader.read_line(&mut header).ok()?;
        if read == 0 {
            break;
        }
        total += read;
        if total > 32 * 1024 {
            return None;
        }
        let trimmed = header.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
    }
    Some((method, target, headers))
}

fn write_simple(
    stream: &mut TcpStream,
    status: u16,
    reason: &str,
    origin: Option<&str>,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Length: 0\r\n{}Connection: close\r\n\r\n",
        cors_headers(origin)
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()
}

fn write_preflight(stream: &mut TcpStream, origin: Option<&str>) -> std::io::Result<()> {
    let Some(origin) = origin else {
        let response = String::from(
            "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nVary: Origin\r\nConnection: close\r\n\r\n",
        );
        stream.write_all(response.as_bytes())?;
        return stream.flush();
    };
    let response = format!(
        "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: Range\r\nAccess-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 86400\r\nVary: Origin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(response.as_bytes())?;
    stream.flush()
}

fn parse_range(header: &str, total: u64) -> Result<(u64, u64), ()> {
    if total == 0 {
        return Err(());
    }
    let value = header.trim();
    let spec = value.strip_prefix("bytes=").ok_or(())?;
    let first = spec.split(',').next().ok_or(())?.trim();
    let (start_text, end_text) = first.split_once('-').ok_or(())?;
    let start_text = start_text.trim();
    let end_text = end_text.trim();
    if start_text.is_empty() {
        let suffix: u64 = end_text.parse().map_err(|_| ())?;
        if suffix == 0 {
            return Err(());
        }
        let length = suffix.min(total);
        return Ok((total - length, total - 1));
    }
    let start: u64 = start_text.parse().map_err(|_| ())?;
    if start >= total {
        return Err(());
    }
    let end = if end_text.is_empty() {
        total - 1
    } else {
        end_text.parse::<u64>().map_err(|_| ())?.min(total - 1)
    };
    if end < start {
        return Err(());
    }
    Ok((start, end))
}

fn serve_local(
    stream: &mut TcpStream,
    file: std::io::Result<File>,
    range: Option<&str>,
    head_only: bool,
    mime: &str,
    origin: Option<&str>,
) {
    let Ok(mut file) = file else {
        let _ = write_simple(stream, 404, "Not Found", origin);
        return;
    };
    let Ok(metadata) = file.metadata() else {
        let _ = write_simple(stream, 404, "Not Found", origin);
        return;
    };
    if !metadata.is_file() {
        let _ = write_simple(stream, 404, "Not Found", origin);
        return;
    }
    let cors = cors_headers(origin);
    let total = metadata.len();
    if let Some(range_header) = range {
        match parse_range(range_header, total) {
            Ok((start, end)) => {
                let length = end - start + 1;
                let header = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nContent-Length: {length}\r\nContent-Range: bytes {start}-{end}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n{cors}Connection: close\r\n\r\n"
                );
                if stream.write_all(header.as_bytes()).is_err() {
                    return;
                }
                if head_only {
                    let _ = stream.flush();
                    return;
                }
                if file.seek(SeekFrom::Start(start)).is_ok() {
                    let _ = std::io::copy(&mut file.take(length), stream);
                }
                let _ = stream.flush();
                return;
            }
            Err(()) => {
                let header = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n{cors}Connection: close\r\n\r\n"
                );
                let _ = stream.write_all(header.as_bytes());
                let _ = stream.flush();
                return;
            }
        }
    }
    let header = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n{cors}Connection: close\r\n\r\n"
    );
    if stream.write_all(header.as_bytes()).is_err() {
        return;
    }
    if head_only {
        let _ = stream.flush();
        return;
    }
    let _ = std::io::copy(&mut file.take(total), stream);
    let _ = stream.flush();
}

fn is_bilibili_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    ["bilibili.com", "bilivideo.com", "hdslb.com", "biliapi.net", "bilivideo.cn", "mountaintoys.cn"]
        .iter()
        .any(|host| lower.contains(host))
}

fn serve_remote(
    stream: &mut TcpStream,
    token: &str,
    source: &str,
    range: Option<&str>,
    head_only: bool,
    origin: Option<&str>,
) {
    let range_start = requested_range_start(range);
    let cache_state = seek_cache_snapshot(token);
    // 请求落在已缓存的连续前缀内：直接本地切片返回，响应必须带真实总长度。
    // 总长度写成 `*` 时浏览器会把切片当成资源到此结束，播到切片末尾就不再请求后续数据。
    // 仅响应显式 Range 请求，避免对普通 GET 返回 206。
    if !head_only && range.is_some() {
        if let (Some(start), Some((file, cached_size, total))) = (range_start, cache_state) {
            if let Some((begin, end, total)) =
                cached_slice_range(start, requested_range_end(range), cached_size, total)
            {
                if let Ok(mut cached) = File::open(&file) {
                    let mime = mime_for_url(source);
                    let length = end - begin + 1;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nContent-Length: {length}\r\nContent-Range: bytes {begin}-{end}/{total}\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n{}Connection: close\r\n\r\n",
                        cors_headers(origin)
                    );
                    if stream.write_all(header.as_bytes()).is_ok()
                        && cached.seek(SeekFrom::Start(begin)).is_ok()
                    {
                        let _ = std::io::copy(&mut cached.take(length), stream);
                    }
                    let _ = stream.flush();
                    return;
                }
                // 缓存文件已被清理：落到上游逻辑
            }
        }
    }
    let agent = crate::services::proxy::agent();
    let mut builder = if head_only {
        agent.head(source)
    } else {
        agent.get(source)
    };
    builder = builder.header("User-Agent", crate::services::bili::USER_AGENT);
    if is_bilibili_url(source) {
        builder = builder.header("Referer", "https://www.bilibili.com/");
        builder = builder.header("Origin", "https://www.bilibili.com");
    }
    if let Some(range_value) = range {
        builder = builder.header("Range", range_value);
    }
    let response = match builder.call() {
        Ok(response) => response,
        Err(ureq::Error::StatusCode(code)) => {
            let _ = write_simple(stream, code, "Upstream Error", origin);
            return;
        }
        Err(_) => {
            let _ = write_simple(stream, 502, "Bad Gateway", origin);
            return;
        }
    };
    let status = response.status();
    let mut header_block = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("OK")
    );
    let mut has_content_type = false;
    let mut total_size: Option<u64> = None;
    let mut content_length: Option<u64> = None;
    let mut response_range_start: Option<u64> = None;
    for (name, value) in response.headers() {
        let name_lower = name.as_str().to_ascii_lowercase();
        if !matches!(
            name_lower.as_str(),
            "content-type" | "content-length" | "content-range" | "accept-ranges" | "last-modified" | "etag"
        ) {
            continue;
        }
        let Ok(value_text) = value.to_str() else {
            continue;
        };
        if name_lower == "content-type" {
            has_content_type = true;
        } else if name_lower == "content-range" {
            total_size = content_range_total(value_text);
            response_range_start = content_range_start(value_text);
        } else if name_lower == "content-length" {
            content_length = value_text.trim().parse::<u64>().ok();
        }
        header_block.push_str(&format!("{}: {}\r\n", name.as_str(), value_text));
    }
    // 200 响应没有 Content-Range，Content-Length 就是资源总长度
    let total_size = total_size.or_else(|| {
        if status.as_u16() == 200 {
            content_length.filter(|length| *length > 0)
        } else {
            None
        }
    });
    if let Some(total) = total_size {
        remember_total_size(token, total);
    }
    if !has_content_type {
        header_block.push_str(&format!("Content-Type: {}\r\n", mime_for_url(source)));
    }
    header_block.push_str(&cors_headers(origin));
    header_block.push_str("Connection: close\r\n\r\n");
    if stream.write_all(header_block.as_bytes()).is_err() {
        return;
    }
    if head_only {
        let _ = stream.flush();
        return;
    }
    let body = response.into_body();
    // 连续延伸：上游确实返回从 start 开始的内容，且 start 正好等于校正后的缓存前缀末尾时，
    // 边转发边写透缓存文件。上游忽略 Range 返回 200 全量时只允许 start == 0 写透。
    if let Some(start) = range_start {
        let can_write =
            response_starts_at(status.as_u16(), response_range_start, start);
        if can_write {
            if let Some(file) = begin_cache_extension(token, start) {
                let mut cache_file = open_cache_file_for_append(&file, start).ok();
                let mut reader = body.into_with_config().limit(MAX_UPSTREAM_BYTES).reader();
                let mut buffer = [0u8; 64 * 1024];
                let mut written_to_cache: u64 = 0;
                loop {
                    let read = match reader.read(&mut buffer) {
                        Ok(0) => break,
                        Ok(count) => count,
                        Err(_) => break,
                    };
                    // 先落缓存再发给客户端：客户端中途断开时缓存里仍是合法连续前缀
                    if let Some(handle) = cache_file.as_mut() {
                        if handle.write_all(&buffer[..read]).is_ok() {
                            written_to_cache += read as u64;
                        } else {
                            cache_file = None;
                        }
                    }
                    if stream.write_all(&buffer[..read]).is_err() {
                        break;
                    }
                }
                let _ = stream.flush();
                if let Some(proxy) = PROXY.get() {
                    if let Ok(mut guard) = proxy.inner.lock() {
                        guard.cache_writing.remove(token);
                        if let Some(state) = guard.seek_cache.get_mut(token) {
                            state.cached_size = start + written_to_cache;
                        }
                    }
                }
                return;
            }
        }
    }
    let mut reader = body.into_with_config().limit(MAX_UPSTREAM_BYTES).reader();
    let _ = std::io::copy(&mut reader, stream);
    let _ = stream.flush();
}

fn mime_for_path(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_ascii_lowercase());
    mime_for_ext(ext.as_deref())
}

fn mime_for_url(url: &str) -> &'static str {
    let clean = url.split(['?', '#']).next().unwrap_or(url);
    let ext = clean
        .rsplit('.')
        .next()
        .map(|value| value.to_ascii_lowercase());
    mime_for_ext(ext.as_deref())
}

fn mime_for_ext(ext: Option<&str>) -> &'static str {
    match ext {
        Some("flac") => "audio/flac",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("ogg") | Some("oga") => "audio/ogg",
        Some("m4a") | Some("mp4") | Some("aac") => "audio/mp4",
        Some("wma") => "audio/x-ms-wma",
        Some("aiff") | Some("aif") => "audio/aiff",
        Some("jpg") | Some("jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        _ => "audio/mp4",
    }
}

#[cfg(test)]
mod tests {
    use super::{
        allowed_origin, cached_slice_bounds, cached_slice_range, content_range_start,
        content_range_total, cors_headers, evict_half_least_recently_used,
        open_cache_file_for_append, read_cached_total_size, requested_range_end,
        requested_range_start, response_starts_at, sync_cache_state_with_disk,
        write_cached_total_size, Inner, MAX_REGISTERED_SOURCES,
    };
    use std::collections::{HashMap, HashSet};
    use std::io::{Read, Write};

    #[test]
    fn eviction_keeps_most_recently_used_tokens() {
        let mut inner = Inner {
            token_to_source: HashMap::new(),
            source_to_token: HashMap::new(),
            last_used: HashMap::new(),
            seek_cache: HashMap::new(),
            cache_writing: HashSet::new(),
        };
        for index in 0..MAX_REGISTERED_SOURCES {
            let token = format!("token-{index}");
            let source = format!("source-{index}");
            inner.token_to_source.insert(token.clone(), source.clone());
            inner.source_to_token.insert(source, token.clone());
            inner.last_used.insert(token.clone(), index as u64);
        }
        // 最旧的 10 个 token 最近被使用过（如正在播放），不应被淘汰
        for index in 0..10 {
            inner.last_used.insert(
                format!("token-{index}"),
                MAX_REGISTERED_SOURCES as u64 + index as u64,
            );
        }

        evict_half_least_recently_used(&mut inner);

        assert_eq!(inner.source_to_token.len(), MAX_REGISTERED_SOURCES / 2);
        assert!(inner.source_to_token.contains_key("source-0"));
        assert!(inner
            .source_to_token
            .contains_key(&format!("source-{}", MAX_REGISTERED_SOURCES - 1)));
        assert!(!inner
            .source_to_token
            .contains_key(&format!("source-{}", MAX_REGISTERED_SOURCES / 2)));
        assert_eq!(inner.last_used.len(), inner.source_to_token.len());
        for (source, token) in &inner.source_to_token {
            assert_eq!(inner.token_to_source.get(token).map(String::as_str), Some(source.as_str()));
        }
    }

    #[test]
    fn range_helpers_parse_start_and_end() {
        assert_eq!(requested_range_start(None), Some(0));
        assert_eq!(requested_range_start(Some("bytes=100-")), Some(100));
        assert_eq!(requested_range_start(Some("bytes=100-199")), Some(100));
        // 后缀范围与非法值不参与缓存
        assert_eq!(requested_range_start(Some("bytes=-500")), None);
        assert_eq!(requested_range_start(Some("junk")), None);
        assert_eq!(requested_range_end(Some("bytes=0-199")), Some(199));
        assert_eq!(requested_range_end(Some("bytes=100-")), None);
    }

    #[test]
    fn cached_slice_bounds_serves_prefix_only() {
        // 起点在已缓存前缀内：区间截到前缀末尾，元素会接着请求前缀之后的位置
        assert_eq!(cached_slice_bounds(0, None, 1000), Some((0, 999)));
        assert_eq!(cached_slice_bounds(100, Some(500), 1000), Some((100, 500)));
        assert_eq!(cached_slice_bounds(900, Some(2000), 1000), Some((900, 999)));
        // 起点在缓存末尾或之外：返回 None，交给上游（末尾走连续延伸写透）
        assert_eq!(cached_slice_bounds(1000, None, 1000), None);
        assert_eq!(cached_slice_bounds(1500, None, 1000), None);
        assert_eq!(cached_slice_bounds(0, None, 0), None);
    }

    #[test]
    fn content_range_total_parses_only_known_length() {
        assert_eq!(content_range_total("bytes 0-199/1000"), Some(1000));
        assert_eq!(content_range_total("BYTES 0-199/1000"), Some(1000));
        // 总长度写成 * 时视为未知，不能拿来返回切片
        assert_eq!(content_range_total("bytes 0-199/*"), None);
        assert_eq!(content_range_total("bytes 0-199/"), None);
        assert_eq!(content_range_total("items 0-199/1000"), None);
        assert_eq!(content_range_total("bytes 0-199"), None);
    }

    #[test]
    fn cached_slice_requires_known_total_length() {
        // 带真实总长度才返回切片
        assert_eq!(
            cached_slice_range(0, None, 1000, Some(5000)),
            Some((0, 999, 5000))
        );
        assert_eq!(
            cached_slice_range(900, Some(2000), 1000, Some(5000)),
            Some((900, 999, 5000))
        );
        // 总长度未知（旧缓存没有 .total 记录）时不给切片，交给上游并补记总长度
        assert_eq!(cached_slice_range(0, None, 1000, None), None);
        // 缓存文件比总长度还长时按总长度截断
        assert_eq!(
            cached_slice_range(0, None, 5000, Some(3000)),
            Some((0, 2999, 3000))
        );
        assert_eq!(cached_slice_range(3000, None, 5000, Some(3000)), None);
    }

    #[test]
    fn cached_total_sidecar_roundtrip() {
        let dir = std::env::temp_dir().join(format!("biu-audio-proxy-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("seek-test.bin");
        let _ = std::fs::write(&file, b"1234");
        assert_eq!(read_cached_total_size(&file, 4), None);
        write_cached_total_size(&file, 100);
        assert_eq!(read_cached_total_size(&file, 4), Some(100));
        // 记录的总长度小于已缓存前缀时视为无效
        write_cached_total_size(&file, 3);
        assert_eq!(read_cached_total_size(&file, 4), None);
        // 没有缓存内容时不读取总长度
        assert_eq!(read_cached_total_size(&file, 0), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn request_proxy(port: u16, request: &str) -> Vec<u8> {
        use std::io::{Read, Write};
        let mut client = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        client
            .set_read_timeout(Some(std::time::Duration::from_secs(5)))
            .unwrap();
        client.write_all(request.as_bytes()).unwrap();
        let mut raw = Vec::new();
        let _ = client.read_to_end(&mut raw);
        raw
    }

    fn split_response(raw: &[u8]) -> (String, Vec<u8>) {
        let split = raw
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("response should contain header separator");
        (
            String::from_utf8_lossy(&raw[..split]).into_owned(),
            raw[split + 4..].to_vec(),
        )
    }

    fn unique_temp_path(label: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!(
            "biu-audio-proxy-{label}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ))
    }

    fn spawn_upstream(raw_headers: String, body: Vec<u8>) -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut chunk).unwrap_or(0);
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
            }
            let _ = stream.write_all(raw_headers.as_bytes());
            let _ = stream.write_all(&body);
        });
        port
    }

    fn ensure_proxy() -> &'static super::AudioProxy {
        let _ = super::start(None);
        super::PROXY.get().unwrap()
    }

    fn next_test_token(proxy: &super::AudioProxy) -> String {
        format!(
            "test-token-{}",
            proxy
                .counter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        )
    }

    fn register_test_token(token: &str, source: String, state: super::SeekCacheState) {
        let proxy = super::PROXY.get().unwrap();
        let mut guard = proxy.inner.lock().unwrap();
        guard.token_to_source.insert(token.to_owned(), source);
        guard.seek_cache.insert(token.to_owned(), state);
    }

    fn remove_test_token(token: &str) {
        let Some(proxy) = super::PROXY.get() else {
            return;
        };
        if let Ok(mut guard) = proxy.inner.lock() {
            if let Some(source) = guard.token_to_source.remove(token) {
                let same_token = guard.source_to_token.get(&source).map(String::as_str) == Some(token);
                if same_token {
                    guard.source_to_token.remove(&source);
                }
            }
            guard.last_used.remove(token);
            guard.seek_cache.remove(token);
            guard.cache_writing.remove(token);
        }
    }

    #[test]
    fn sync_cache_state_with_disk_uses_actual_file_length() {
        use super::SeekCacheState;

        let dir = unique_temp_path("sync");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("seek-sync.bin");

        // 文件被清理：cached_size 归零，已知总长度保留
        let mut state = SeekCacheState {
            file: file.clone(),
            cached_size: 1000,
            total_size: Some(5000),
        };
        sync_cache_state_with_disk(&mut state);
        assert_eq!(state.cached_size, 0);
        assert_eq!(state.total_size, Some(5000));

        // 实际文件比内存记录短时以磁盘为准
        std::fs::write(&file, vec![b'A'; 300]).unwrap();
        state.cached_size = 1000;
        sync_cache_state_with_disk(&mut state);
        assert_eq!(state.cached_size, 300);
        assert_eq!(state.total_size, Some(5000));

        // 实际文件比内存记录长时同样以磁盘为准
        std::fs::write(&file, vec![b'A'; 800]).unwrap();
        sync_cache_state_with_disk(&mut state);
        assert_eq!(state.cached_size, 800);

        // 记录的总长度小于实际缓存长度时视为无效
        state.total_size = Some(700);
        sync_cache_state_with_disk(&mut state);
        assert_eq!(state.total_size, None);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_through_requires_response_starting_at_requested_offset() {
        assert!(response_starts_at(206, Some(1000), 1000));
        assert!(!response_starts_at(206, Some(0), 1000));
        assert!(!response_starts_at(206, None, 1000));
        // 200 全量只在请求从 0 开始时才可写透
        assert!(response_starts_at(200, None, 0));
        assert!(!response_starts_at(200, Some(0), 1000));
        assert!(!response_starts_at(416, None, 0));
        assert!(!response_starts_at(500, None, 0));

        assert_eq!(content_range_start("bytes 200-999/5000"), Some(200));
        assert_eq!(content_range_start("BYTES 0-9/10"), Some(0));
        assert_eq!(content_range_start("bytes */1000"), None);
        assert_eq!(content_range_start("items 0-9/10"), None);
        assert_eq!(content_range_start("bytes 0-9"), None);
    }

    #[test]
    fn open_cache_file_recreates_directory_and_refuses_stale_offset() {
        let root = unique_temp_path("open");
        let file = root.join("audio").join("seek-open.bin");
        // 目录被清理后从 0 写透会自动重建目录
        let mut handle = open_cache_file_for_append(&file, 0).unwrap();
        handle.write_all(b"abc").unwrap();
        drop(handle);
        assert_eq!(std::fs::read(&file).unwrap(), b"abc");

        let removed_dir = root.join("removed");
        let removed_file = removed_dir.join("seek-missing.bin");
        std::fs::create_dir_all(&removed_dir).unwrap();
        std::fs::write(&removed_file, b"12345").unwrap();
        std::fs::remove_dir_all(&removed_dir).unwrap();
        // 非零起点不能凭空创建文件，否则会写出 [0,start) 全零前缀
        assert!(open_cache_file_for_append(&removed_file, 5).is_err());

        // 磁盘长度与起始偏移不一致时拒绝写透（现有文件长度 3）
        assert!(open_cache_file_for_append(&file, 5).is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn eviction_removes_cache_files_and_sidecar() {
        use super::SeekCacheState;

        let dir = unique_temp_path("evict");
        let _ = std::fs::create_dir_all(&dir);
        let old_file = dir.join("old.bin");
        let shared_file = dir.join("shared.bin");
        let keep_file = dir.join("keep.bin");
        for path in [&old_file, &shared_file, &keep_file] {
            std::fs::write(path, vec![b'A'; 16]).unwrap();
            write_cached_total_size(path, 100);
        }

        let mut inner = Inner {
            token_to_source: HashMap::new(),
            source_to_token: HashMap::new(),
            last_used: HashMap::new(),
            seek_cache: HashMap::new(),
            cache_writing: HashSet::new(),
        };
        for index in 0..MAX_REGISTERED_SOURCES {
            let token = format!("token-{index}");
            let source = format!("source-{index}");
            inner.token_to_source.insert(token.clone(), source.clone());
            inner.source_to_token.insert(source, token.clone());
            inner.last_used.insert(token, index as u64);
        }
        let keep_token = format!("token-{}", MAX_REGISTERED_SOURCES - 1);
        let keep_only_token = format!("token-{}", MAX_REGISTERED_SOURCES - 2);
        inner.seek_cache.insert(
            String::from("token-0"),
            SeekCacheState {
                file: old_file.clone(),
                cached_size: 16,
                total_size: Some(100),
            },
        );
        inner.seek_cache.insert(
            String::from("token-1"),
            SeekCacheState {
                file: shared_file.clone(),
                cached_size: 16,
                total_size: Some(100),
            },
        );
        inner.seek_cache.insert(
            keep_token.clone(),
            SeekCacheState {
                file: shared_file.clone(),
                cached_size: 16,
                total_size: Some(100),
            },
        );
        inner.seek_cache.insert(
            keep_only_token.clone(),
            SeekCacheState {
                file: keep_file.clone(),
                cached_size: 16,
                total_size: Some(100),
            },
        );

        evict_half_least_recently_used(&mut inner);

        assert!(!inner.seek_cache.contains_key("token-0"));
        assert!(!inner.seek_cache.contains_key("token-1"));
        assert!(inner.seek_cache.contains_key(&keep_token));
        assert!(inner.seek_cache.contains_key(&keep_only_token));
        assert_eq!(inner.source_to_token.len(), MAX_REGISTERED_SOURCES / 2);
        // 被淘汰 token 的缓存文件与 sidecar 一并删除
        assert!(!old_file.exists());
        assert!(!old_file.with_extension("total").exists());
        // 仍被其它 token 引用的文件保留
        assert!(shared_file.is_file());
        assert!(shared_file.with_extension("total").is_file());
        // 未淘汰 token 的文件保留
        assert!(keep_file.is_file());
        assert!(keep_file.with_extension("total").is_file());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_missing_cache_file_does_not_write_from_stale_offset() {
        use super::SeekCacheState;

        let proxy = ensure_proxy();
        let dir = unique_temp_path("missing");
        let _ = std::fs::create_dir_all(&dir);
        let file = dir.join("seek-stale.bin");
        let token = next_test_token(proxy);
        let body = vec![b'R'; 1000];
        let upstream_port = spawn_upstream(
            format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 1000-1999/2000\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            ),
            body.clone(),
        );
        register_test_token(
            &token,
            format!("http://127.0.0.1:{upstream_port}/stale.m4s"),
            SeekCacheState {
                file: file.clone(),
                cached_size: 1000,
                total_size: Some(2000),
            },
        );

        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=1000-\r\n\r\n"),
        );
        let (headers, response_body) = split_response(&raw);
        assert!(
            headers.starts_with("HTTP/1.1 206 Partial Content"),
            "{headers}"
        );
        assert_eq!(response_body, body);
        // 缓存文件已被清理且内存仍记着旧前缀：不能按旧 cached_size 在偏移 1000 凭空写入
        assert!(!file.exists());
        {
            let guard = proxy.inner.lock().unwrap();
            let state = guard.seek_cache.get(&token).unwrap();
            assert_eq!(state.cached_size, 0);
            assert_eq!(state.total_size, Some(2000));
        }

        remove_test_token(&token);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleared_cache_directory_is_rebuilt_and_written_through() {
        use super::SeekCacheState;

        let proxy = ensure_proxy();
        let root = unique_temp_path("rebuild");
        let file = root.join("audio").join("seek-rebuild.bin");
        let body = vec![b'B'; 4096];
        let upstream_port = spawn_upstream(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            ),
            body.clone(),
        );
        let token = next_test_token(proxy);
        register_test_token(
            &token,
            format!("http://127.0.0.1:{upstream_port}/rebuild.m4s"),
            SeekCacheState {
                file: file.clone(),
                cached_size: 0,
                total_size: None,
            },
        );

        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-\r\n\r\n"),
        );
        let (headers, response_body) = split_response(&raw);
        assert!(headers.starts_with("HTTP/1.1 200 OK"), "{headers}");
        assert_eq!(response_body, body);
        // 目录与缓存文件自动重建并写透
        assert_eq!(std::fs::read(&file).unwrap(), body);
        assert_eq!(
            std::fs::read_to_string(file.with_extension("total")).unwrap(),
            body.len().to_string()
        );
        {
            let guard = proxy.inner.lock().unwrap();
            let state = guard.seek_cache.get(&token).unwrap();
            assert_eq!(state.cached_size, body.len() as u64);
            assert_eq!(state.total_size, Some(body.len() as u64));
        }

        // 第二次请求命中刚写透的前缀，直接本地切片
        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-\r\n\r\n"),
        );
        let (headers, response_body) = split_response(&raw);
        assert!(
            headers.starts_with("HTTP/1.1 206 Partial Content"),
            "{headers}"
        );
        assert!(
            headers.contains(&format!("Content-Range: bytes 0-{}/{}", body.len() - 1, body.len())),
            "{headers}"
        );
        assert_eq!(response_body, body);

        remove_test_token(&token);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn write_through_disabled_when_upstream_range_does_not_match() {
        use super::SeekCacheState;

        let proxy = ensure_proxy();
        let root = unique_temp_path("mismatch");
        let _ = std::fs::create_dir_all(&root);

        // 200 全量响应 + 非零 start：只透传不写缓存
        let full_body = vec![b'C'; 1000];
        let upstream_port = spawn_upstream(
            format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                full_body.len()
            ),
            full_body.clone(),
        );
        let token = next_test_token(proxy);
        let file = root.join("seek-full.bin");
        register_test_token(
            &token,
            format!("http://127.0.0.1:{upstream_port}/full.m4s"),
            SeekCacheState {
                file: file.clone(),
                cached_size: 0,
                total_size: None,
            },
        );
        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=500-\r\n\r\n"),
        );
        let (headers, response_body) = split_response(&raw);
        assert!(headers.starts_with("HTTP/1.1 200 OK"), "{headers}");
        assert_eq!(response_body, full_body);
        assert!(!file.exists());
        assert_eq!(
            proxy.inner.lock().unwrap().seek_cache.get(&token).unwrap().cached_size,
            0
        );
        remove_test_token(&token);

        // 206 但 Content-Range 起始与请求 start 不一致：只透传不写缓存
        let partial_body = vec![b'D'; 100];
        let upstream_port = spawn_upstream(
            format!(
                "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Range: bytes 100-199/1000\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                partial_body.len()
            ),
            partial_body.clone(),
        );
        let token = next_test_token(proxy);
        let file = root.join("seek-partial.bin");
        register_test_token(
            &token,
            format!("http://127.0.0.1:{upstream_port}/partial.m4s"),
            SeekCacheState {
                file: file.clone(),
                cached_size: 0,
                total_size: None,
            },
        );
        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-\r\n\r\n"),
        );
        let (headers, response_body) = split_response(&raw);
        assert!(
            headers.starts_with("HTTP/1.1 206 Partial Content"),
            "{headers}"
        );
        assert_eq!(response_body, partial_body);
        assert!(!file.exists());
        {
            let guard = proxy.inner.lock().unwrap();
            let state = guard.seek_cache.get(&token).unwrap();
            assert_eq!(state.cached_size, 0);
            assert_eq!(state.total_size, Some(1000));
        }
        remove_test_token(&token);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn cached_slice_response_carries_real_total_length() {
        use super::{SeekCacheState, PROXY};
        use std::io::{Read, Write};

        super::start(None).unwrap();
        let proxy = PROXY.get().unwrap();
        let dir = std::env::temp_dir().join(format!(
            "biu-audio-proxy-slice-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = std::fs::create_dir_all(&dir);

        // 已知总长度：命中前缀的 Range 请求直接本地切片，Content-Range 带真实总长
        let token = format!(
            "slice-token-{}",
            proxy
                .counter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let file = dir.join("seek-known.bin");
        let cached: Vec<u8> = vec![b'X'; 1000];
        std::fs::write(&file, &cached).unwrap();
        {
            let mut guard = proxy.inner.lock().unwrap();
            guard
                .token_to_source
                .insert(token.clone(), String::from("http://127.0.0.1:9/never.m4s"));
            guard.seek_cache.insert(
                token.clone(),
                SeekCacheState {
                    file: file.clone(),
                    cached_size: 1000,
                    total_size: Some(5000),
                },
            );
        }
        let raw = request_proxy(
            proxy.port,
            &format!(
                "GET /stream/{token} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=200-\r\n\r\n"
            ),
        );
        let (headers, body) = split_response(&raw);
        assert!(
            headers.starts_with("HTTP/1.1 206 Partial Content"),
            "{headers}"
        );
        assert!(
            headers.contains("Content-Range: bytes 200-999/5000"),
            "{headers}"
        );
        assert!(headers.contains("Content-Length: 800"), "{headers}");
        assert_eq!(body, vec![b'X'; 800]);

        // 总长度未知（旧缓存没有 .total 记录）：先透传上游并记住总长度，再切本地切片
        let upstream = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let upstream_port = upstream.local_addr().unwrap().port();
        let upstream_body = vec![b'Y'; 1000];
        let server_body = upstream_body.clone();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = upstream.accept().unwrap();
            let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
            let mut request = Vec::new();
            let mut chunk = [0u8; 1024];
            while !request.windows(4).any(|window| window == b"\r\n\r\n") {
                let read = stream.read(&mut chunk).unwrap_or(0);
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..read]);
            }
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: audio/mp4\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                server_body.len()
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.write_all(&server_body);
        });

        let token2 = format!(
            "slice-token-{}",
            proxy
                .counter
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        );
        let file2 = dir.join("seek-unknown.bin");
        let cached2: Vec<u8> = vec![b'Z'; 1000];
        std::fs::write(&file2, &cached2).unwrap();
        {
            let mut guard = proxy.inner.lock().unwrap();
            guard.token_to_source.insert(
                token2.clone(),
                format!("http://127.0.0.1:{upstream_port}/fake.m4s"),
            );
            guard.seek_cache.insert(
                token2.clone(),
                SeekCacheState {
                    file: file2.clone(),
                    cached_size: 1000,
                    total_size: None,
                },
            );
        }
        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token2} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-\r\n\r\n"),
        );
        let (headers, body) = split_response(&raw);
        assert!(headers.starts_with("HTTP/1.1 200 OK"), "{headers}");
        assert_eq!(body, upstream_body);
        server.join().unwrap();
        assert_eq!(
            proxy
                .inner
                .lock()
                .unwrap()
                .seek_cache
                .get(&token2)
                .unwrap()
                .total_size,
            Some(1000)
        );
        assert_eq!(
            std::fs::read_to_string(file2.with_extension("total")).unwrap(),
            "1000"
        );

        let raw = request_proxy(
            proxy.port,
            &format!("GET /stream/{token2} HTTP/1.1\r\nHost: 127.0.0.1\r\nRange: bytes=0-\r\n\r\n"),
        );
        let (headers, body) = split_response(&raw);
        assert!(
            headers.starts_with("HTTP/1.1 206 Partial Content"),
            "{headers}"
        );
        assert!(
            headers.contains("Content-Range: bytes 0-999/1000"),
            "{headers}"
        );
        assert_eq!(body, cached2);

        {
            let mut guard = proxy.inner.lock().unwrap();
            for token in [&token, &token2] {
                guard.token_to_source.remove(token);
                guard.seek_cache.remove(token);
                guard.last_used.remove(token);
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cors_only_reflects_tauri_origins() {
        let allowed = vec![(String::from("Origin"), String::from("http://tauri.localhost"))];
        assert_eq!(
            allowed_origin(&allowed).as_deref(),
            Some("http://tauri.localhost")
        );
        let denied = vec![(String::from("origin"), String::from("https://evil.example"))];
        assert!(allowed_origin(&denied).is_none());
        assert!(allowed_origin(&[]).is_none());
        let headers = cors_headers(Some("tauri://localhost"));
        assert!(headers.contains("Access-Control-Allow-Origin: tauri://localhost"));
        let headers = cors_headers(None);
        assert!(!headers.contains("Access-Control-Allow-Origin"));
        assert!(!headers.contains("Access-Control-Allow-Private-Network"));
    }
}
