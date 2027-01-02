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
    PROXY
        .set(proxy)
        .map_err(|_| String::from("音频代理已启动"))?;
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
                guard.seek_cache.insert(token.clone(), SeekCacheState { file, cached_size });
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
    for (token, _) in by_age.into_iter().take(evict_count) {
        if let Some(source) = inner.token_to_source.remove(&token) {
            inner.source_to_token.remove(&source);
        }
        inner.last_used.remove(&token);
        inner.seek_cache.remove(&token);
        inner.cache_writing.remove(&token);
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

/// 取 token 的 seek 缓存快照（文件路径与已连续缓存的字节数）。
fn seek_cache_snapshot(token: &str) -> Option<(PathBuf, u64)> {
    let guard = PROXY.get()?.inner.lock().ok()?;
    let state = guard.seek_cache.get(token)?;
    Some((state.file.clone(), state.cached_size))
}

/// 标记 token 开始写透缓存；返回 false 表示已有并发写入，本次不写。
fn begin_cache_write(token: &str) -> bool {
    let Some(proxy) = PROXY.get() else {
        return false;
    };
    let Ok(mut guard) = proxy.inner.lock() else {
        return false;
    };
    guard.cache_writing.insert(token.to_owned())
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
    // 请求落在已缓存的连续前缀内：直接本地切片返回（Content-Range 总长未知用 *），
    // 仅响应显式 Range 请求，避免对普通 GET 返回 206。
    if !head_only && range.is_some() {
        if let (Some(start), Some((file, cached_size))) = (range_start, cache_state.clone()) {
            if let Some((begin, end)) = cached_slice_bounds(start, requested_range_end(range), cached_size) {
                if let Ok(mut cached) = File::open(&file) {
                    let mime = mime_for_url(source);
                    let length = end - begin + 1;
                    let header = format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Type: {mime}\r\nContent-Length: {length}\r\nContent-Range: bytes {begin}-{end}/*\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\n{}Connection: close\r\n\r\n",
                        cors_headers(origin)
                    );
                    if stream.write_all(header.as_bytes()).is_ok() && cached.seek(SeekFrom::Start(begin)).is_ok() {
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
        }
        header_block.push_str(&format!("{}: {}\r\n", name.as_str(), value_text));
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
    // 连续延伸：请求起点正好等于已缓存前缀末尾时，边转发边写透缓存文件
    if let (Some(start), Some((file, cached_size))) = (range_start, cache_state) {
        if start == cached_size && begin_cache_write(token) {
            let mut cache_file = std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .open(&file)
                .ok()
                .and_then(|mut handle| handle.seek(SeekFrom::Start(start)).ok().map(|_| handle));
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
        allowed_origin, cached_slice_bounds, cors_headers, evict_half_least_recently_used,
        requested_range_end, requested_range_start, Inner, MAX_REGISTERED_SOURCES,
    };
    use std::collections::{HashMap, HashSet};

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
