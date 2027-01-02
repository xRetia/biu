use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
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

struct Inner {
    token_to_source: HashMap<String, String>,
    source_to_token: HashMap<String, String>,
    /// token 最近使用序号（单调递增），淘汰时优先清最久未用的，避免踢掉正在播放的流。
    last_used: HashMap<String, u64>,
}

struct AudioProxy {
    port: u16,
    inner: Mutex<Inner>,
    counter: AtomicU64,
}

static PROXY: OnceLock<AudioProxy> = OnceLock::new();

/// 启动仅监听 127.0.0.1 的流式音频代理，供 WebView 音频元素按 Range 请求边下边播。
pub fn start() -> Result<(), String> {
    if PROXY.get().is_some() {
        return Ok(());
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
    }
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
        serve_remote(&mut stream, &source, range, head_only, origin);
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
    source: &str,
    range: Option<&str>,
    head_only: bool,
    origin: Option<&str>,
) {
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
    use super::{allowed_origin, cors_headers, evict_half_least_recently_used, Inner, MAX_REGISTERED_SOURCES};
    use std::collections::HashMap;

    #[test]
    fn eviction_keeps_most_recently_used_tokens() {
        let mut inner = Inner {
            token_to_source: HashMap::new(),
            source_to_token: HashMap::new(),
            last_used: HashMap::new(),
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
