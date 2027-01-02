use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crate::services::proxy;

const MAX_HEAD_BYTES: usize = 64 * 1024;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
const ACCEPT_ERROR_DELAY: Duration = Duration::from_millis(50);
const MAX_CONCURRENT_CONNECTIONS: usize = 256;

static PORT: AtomicU16 = AtomicU16::new(0);

/// 启动仅监听 127.0.0.1 的本地 HTTP 代理。WebView 的代理参数固定指向它，
/// 由它对每个新连接读取当前代理设置并选择直连或转发到上游，改设置无需重启。
pub fn start() -> Result<(), String> {
    if PORT.load(Ordering::SeqCst) != 0 {
        return Ok(());
    }
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("绑定 WebView 代理端口失败: {error:?}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("读取 WebView 代理端口失败: {error:?}"))?
        .port();
    PORT.store(port, Ordering::SeqCst);

    let permits = Arc::new(Mutex::new(0usize));
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let permits = permits.clone();
                    std::thread::spawn(move || {
                        if let Ok(mut count) = permits.lock() {
                            if *count >= MAX_CONCURRENT_CONNECTIONS {
                                return;
                            }
                            *count += 1;
                        }
                        let _ = handle_client(stream);
                        if let Ok(mut count) = permits.lock() {
                            *count = count.saturating_sub(1);
                        }
                    });
                }
                Err(_) => {
                    std::thread::sleep(ACCEPT_ERROR_DELAY);
                }
            }
        }
    });
    Ok(())
}

/// 本地代理地址，如 `http://127.0.0.1:52341`。
pub fn url() -> Option<String> {
    let port = PORT.load(Ordering::SeqCst);
    if port == 0 {
        None
    } else {
        Some(format!("http://127.0.0.1:{port}"))
    }
}

fn local_port() -> u16 {
    PORT.load(Ordering::SeqCst)
}

fn set_timeout(stream: &TcpStream) {
    let _ = stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT));
    let _ = stream.set_write_timeout(Some(HANDSHAKE_TIMEOUT));
}

fn handle_client(mut client: TcpStream) -> Result<(), String> {
    set_timeout(&client);
    let (head, leftover) = match read_head(&mut client) {
        Ok(value) => value,
        Err(_) => return Ok(()),
    };
    let request = match RequestHead::parse(&head) {
        Ok(request) => request,
        Err(_) => {
            let _ = write_simple(&mut client, "400 Bad Request");
            return Ok(());
        }
    };
    if request.method.eq_ignore_ascii_case("CONNECT") {
        handle_connect(&mut client, &request, leftover)
    } else {
        handle_http(&mut client, &request, leftover)
    }
}

struct RequestHead {
    method: String,
    target: String,
    version: String,
    headers: Vec<(String, String)>,
}

impl RequestHead {
    fn parse(head: &str) -> Result<Self, String> {
        let mut lines = head.split("\r\n");
        let first = lines.next().ok_or_else(|| String::from("缺少请求行"))?;
        let mut parts = first.split_whitespace();
        let method = parts
            .next()
            .ok_or_else(|| String::from("缺少请求方法"))?
            .to_string();
        let target = parts
            .next()
            .ok_or_else(|| String::from("缺少请求目标"))?
            .to_string();
        let version = parts.next().unwrap_or("HTTP/1.1").to_string();
        let mut headers = Vec::new();
        for line in lines {
            if line.is_empty() {
                continue;
            }
            let Some((name, value)) = line.split_once(':') else {
                continue;
            };
            headers.push((name.trim().to_string(), value.trim().to_string()));
        }
        Ok(Self {
            method,
            target,
            version,
            headers,
        })
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

fn read_head(stream: &mut TcpStream) -> Result<(String, Vec<u8>), String> {
    let mut buffer: Vec<u8> = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        if let Some(index) = buffer
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
        {
            let head = String::from_utf8_lossy(&buffer[..index]).to_string();
            let leftover = buffer[index + 4..].to_vec();
            return Ok((head, leftover));
        }
        if buffer.len() > MAX_HEAD_BYTES {
            return Err(String::from("请求头过长"));
        }
        let read = stream
            .read(&mut chunk)
            .map_err(|error| format!("读取请求头失败: {error:?}"))?;
        if read == 0 {
            return Err(String::from("连接已关闭"));
        }
        buffer.extend_from_slice(&chunk[..read]);
    }
}

fn write_simple(stream: &mut TcpStream, status: &str) -> Result<(), String> {
    let response = format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
    stream
        .write_all(response.as_bytes())
        .map_err(|error| format!("写入响应失败: {error:?}"))
}

struct Tunnel {
    stream: TcpStream,
    prefix: Vec<u8>,
}

enum Route {
    Direct,
    Http {
        host: String,
        port: u16,
        auth: Option<(String, String)>,
    },
    Socks4 {
        host: String,
        port: u16,
        user: String,
    },
    Socks5 {
        host: String,
        port: u16,
        auth: Option<(String, String)>,
    },
}

fn current_route() -> Route {
    let Some(settings) = proxy::current_settings() else {
        return Route::Direct;
    };
    let kind = settings.kind.as_deref().unwrap_or("none");
    let host = settings
        .host
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(String::from);
    let port = settings
        .port
        .filter(|value| *value > 0 && *value <= 65535)
        .map(|value| value as u16);
    let (Some(host), Some(port)) = (host, port) else {
        return Route::Direct;
    };
    let username = settings
        .username
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(String::from);
    let password = settings
        .password
        .as_deref()
        .filter(|value| !value.is_empty())
        .map(String::from);
    match kind {
        "http" => Route::Http {
            host,
            port,
            auth: username.map(|user| (user, password.unwrap_or_default())),
        },
        "socks4" => Route::Socks4 {
            host,
            port,
            user: username.unwrap_or_default(),
        },
        "socks5" => Route::Socks5 {
            host,
            port,
            auth: username.map(|user| (user, password.unwrap_or_default())),
        },
        _ => Route::Direct,
    }
}

fn handle_connect(
    client: &mut TcpStream,
    request: &RequestHead,
    leftover: Vec<u8>,
) -> Result<(), String> {
    let (host, port) = match parse_authority(&request.target) {
        Ok(value) => value,
        Err(_) => {
            let _ = write_simple(client, "400 Bad Request");
            return Ok(());
        }
    };
    let tunnel = match open_tunnel(current_route(), &host, port) {
        Ok(tunnel) => tunnel,
        Err(_) => {
            let _ = write_simple(client, "502 Bad Gateway");
            return Ok(());
        }
    };
    let mut target = tunnel.stream;
    client
        .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
        .map_err(|error| format!("写入 CONNECT 响应失败: {error:?}"))?;
    if !tunnel.prefix.is_empty() {
        client
            .write_all(&tunnel.prefix)
            .map_err(|error| format!("转发上游预读数据失败: {error:?}"))?;
    }
    if !leftover.is_empty() {
        target
            .write_all(&leftover)
            .map_err(|error| format!("转发客户端预读数据失败: {error:?}"))?;
    }
    let _ = copy_bidirectional(client, &mut target);
    Ok(())
}

fn handle_http(
    client: &mut TcpStream,
    request: &RequestHead,
    leftover: Vec<u8>,
) -> Result<(), String> {
    let Ok(url) = tauri::Url::parse(&request.target) else {
        let _ = write_simple(client, "400 Bad Request");
        return Ok(());
    };
    if url.scheme() != "http" {
        let _ = write_simple(client, "400 Bad Request");
        return Ok(());
    }
    let Some(host) = url.host_str().map(String::from) else {
        let _ = write_simple(client, "400 Bad Request");
        return Ok(());
    };
    let port = url.port_or_known_default().unwrap_or(80);
    if request.header("transfer-encoding").is_some() {
        let _ = write_simple(client, "501 Not Implemented");
        return Ok(());
    }
    let content_length = request
        .header("content-length")
        .and_then(|value| value.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let route = current_route();
    let (mut target, prefix) = match route {
        Route::Http {
            host: proxy_host,
            port: proxy_port,
            auth,
        } => {
            let mut stream = match connect_tcp(&proxy_host, proxy_port) {
                Ok(stream) => stream,
                Err(_) => {
                    let _ = write_simple(client, "502 Bad Gateway");
                    return Ok(());
                }
            };
            let forwarded = build_forward_request(request, &request.target, auth.as_ref());
            stream
                .write_all(forwarded.as_bytes())
                .map_err(|error| format!("转发请求头失败: {error:?}"))?;
            (stream, Vec::new())
        }
        route => {
            let tunnel = match open_tunnel(route, &host, port) {
                Ok(tunnel) => tunnel,
                Err(_) => {
                    let _ = write_simple(client, "502 Bad Gateway");
                    return Ok(());
                }
            };
            let mut path = url.path().to_string();
            if path.is_empty() {
                path.push('/');
            }
            if let Some(query) = url.query() {
                path.push('?');
                path.push_str(query);
            }
            let forwarded = build_forward_request(request, &path, None);
            let mut stream = tunnel.stream;
            stream
                .write_all(forwarded.as_bytes())
                .map_err(|error| format!("转发请求头失败: {error:?}"))?;
            (stream, tunnel.prefix)
        }
    };
    if !leftover.is_empty() {
        target
            .write_all(&leftover)
            .map_err(|error| format!("转发请求体失败: {error:?}"))?;
    }
    let mut remaining = content_length.saturating_sub(leftover.len());
    let mut buffer = [0u8; 8192];
    while remaining > 0 {
        let limit = buffer.len().min(remaining);
        let read = client
            .read(&mut buffer[..limit])
            .map_err(|error| format!("读取请求体失败: {error:?}"))?;
        if read == 0 {
            break;
        }
        target
            .write_all(&buffer[..read])
            .map_err(|error| format!("转发请求体失败: {error:?}"))?;
        remaining -= read;
    }
    if !prefix.is_empty() {
        client
            .write_all(&prefix)
            .map_err(|error| format!("转发上游预读数据失败: {error:?}"))?;
    }
    let _ = std::io::copy(&mut target, client);
    let _ = client.shutdown(Shutdown::Write);
    Ok(())
}

fn build_forward_request(
    request: &RequestHead,
    target: &str,
    proxy_auth: Option<&(String, String)>,
) -> String {
    let mut forwarded = format!("{} {} {}\r\n", request.method, target, request.version);
    for (name, value) in &request.headers {
        let lower = name.to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "proxy-connection" | "proxy-authorization" | "connection" | "keep-alive"
        ) {
            continue;
        }
        forwarded.push_str(&format!("{name}: {value}\r\n"));
    }
    if let Some((username, password)) = proxy_auth {
        forwarded.push_str(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            base64_encode(format!("{username}:{password}").as_bytes())
        ));
    }
    forwarded.push_str("Connection: close\r\n\r\n");
    forwarded
}

fn open_tunnel(route: Route, host: &str, port: u16) -> Result<Tunnel, String> {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if is_loopback_host(host) {
        if port == local_port() {
            return Err(String::from("拒绝代理到自身"));
        }
        return direct_connect(host, port);
    }
    match route {
        Route::Direct => direct_connect(host, port),
        Route::Http {
            host: proxy_host,
            port: proxy_port,
            auth,
        } => {
            let mut stream = connect_tcp(&proxy_host, proxy_port)?;
            let prefix = http_proxy_connect(&mut stream, host, port, auth.as_ref())?;
            Ok(Tunnel { stream, prefix })
        }
        Route::Socks4 {
            host: proxy_host,
            port: proxy_port,
            user,
        } => {
            let mut stream = connect_tcp(&proxy_host, proxy_port)?;
            socks4_connect(&mut stream, host, port, &user)?;
            Ok(Tunnel {
                stream,
                prefix: Vec::new(),
            })
        }
        Route::Socks5 {
            host: proxy_host,
            port: proxy_port,
            auth,
        } => {
            let mut stream = connect_tcp(&proxy_host, proxy_port)?;
            socks5_connect(&mut stream, host, port, auth.as_ref())?;
            Ok(Tunnel {
                stream,
                prefix: Vec::new(),
            })
        }
    }
}

fn direct_connect(host: &str, port: u16) -> Result<Tunnel, String> {
    let stream = connect_tcp(host, port)?;
    Ok(Tunnel {
        stream,
        prefix: Vec::new(),
    })
}

fn connect_tcp(host: &str, port: u16) -> Result<TcpStream, String> {
    let target_host = host.trim_start_matches('[').trim_end_matches(']');
    TcpStream::connect((target_host, port))
        .map_err(|error| format!("连接 {host}:{port} 失败: {error:?}"))
}

fn is_loopback_host(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
        || host
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
}

fn parse_authority(target: &str) -> Result<(String, u16), String> {
    if let Some(rest) = target.strip_prefix('[') {
        let Some((host, rest)) = rest.split_once(']') else {
            return Err(String::from("IPv6 地址无效"));
        };
        let port = rest.strip_prefix(':').unwrap_or("443");
        let port: u16 = port.parse().map_err(|_| String::from("端口无效"))?;
        return Ok((host.to_string(), port));
    }
    let Some((host, port)) = target.rsplit_once(':') else {
        return Err(String::from("缺少端口"));
    };
    if host.is_empty() {
        return Err(String::from("缺少主机"));
    }
    let port: u16 = port.parse().map_err(|_| String::from("端口无效"))?;
    Ok((host.to_string(), port))
}

fn format_authority(host: &str, port: u16) -> String {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn http_proxy_connect(
    stream: &mut TcpStream,
    host: &str,
    port: u16,
    auth: Option<&(String, String)>,
) -> Result<Vec<u8>, String> {
    set_timeout(stream);
    let authority = format_authority(host, port);
    let mut request = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if let Some((username, password)) = auth {
        request.push_str(&format!(
            "Proxy-Authorization: Basic {}\r\n",
            base64_encode(format!("{username}:{password}").as_bytes())
        ));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("写入上游 CONNECT 请求失败: {error:?}"))?;
    let (head, leftover) = read_head(stream)?;
    let status_line = head.split("\r\n").next().unwrap_or("");
    let code = status_line.split_whitespace().nth(1).unwrap_or("");
    if !code.starts_with('2') {
        return Err(format!("上游 HTTP 代理返回 {status_line}"));
    }
    Ok(leftover)
}

fn socks4_connect(
    stream: &mut TcpStream,
    host: &str,
    port: u16,
    user: &str,
) -> Result<(), String> {
    set_timeout(stream);
    let host = host.trim_start_matches('[').trim_end_matches(']');
    if host.parse::<std::net::Ipv6Addr>().is_ok() {
        return Err(String::from("SOCKS4 不支持 IPv6"));
    }
    let mut packet = vec![0x04u8, 0x01];
    packet.extend_from_slice(&port.to_be_bytes());
    let domain = match host.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => {
            packet.extend_from_slice(&ip.octets());
            false
        }
        Err(_) => {
            packet.extend_from_slice(&[0, 0, 0, 1]);
            true
        }
    };
    packet.extend_from_slice(user.as_bytes());
    packet.push(0x00);
    if domain {
        packet.extend_from_slice(host.as_bytes());
        packet.push(0x00);
    }
    stream
        .write_all(&packet)
        .map_err(|error| format!("写入 SOCKS4 请求失败: {error:?}"))?;
    let mut reply = [0u8; 8];
    stream
        .read_exact(&mut reply)
        .map_err(|error| format!("读取 SOCKS4 响应失败: {error:?}"))?;
    if reply[1] != 0x5A {
        return Err(format!("上游 SOCKS4 连接失败: {:#04x}", reply[1]));
    }
    Ok(())
}

fn socks5_connect(
    stream: &mut TcpStream,
    host: &str,
    port: u16,
    auth: Option<&(String, String)>,
) -> Result<(), String> {
    set_timeout(stream);
    let mut greeting = vec![0x05u8];
    if auth.is_some() {
        greeting.push(0x02);
        greeting.push(0x00);
        greeting.push(0x02);
    } else {
        greeting.push(0x01);
        greeting.push(0x00);
    }
    stream
        .write_all(&greeting)
        .map_err(|error| format!("写入 SOCKS5 握手失败: {error:?}"))?;
    let mut reply = [0u8; 2];
    stream
        .read_exact(&mut reply)
        .map_err(|error| format!("读取 SOCKS5 握手响应失败: {error:?}"))?;
    if reply[0] != 0x05 {
        return Err(String::from("上游 SOCKS5 协议版本不匹配"));
    }
    match reply[1] {
        0x00 => {}
        0x02 => {
            let Some((username, password)) = auth else {
                return Err(String::from("上游 SOCKS5 要求认证"));
            };
            let user = username.as_bytes();
            let pass = password.as_bytes();
            if user.len() > 255 || pass.len() > 255 {
                return Err(String::from("SOCKS5 用户名或密码过长"));
            }
            let mut packet = Vec::with_capacity(3 + user.len() + pass.len());
            packet.push(0x01);
            packet.push(user.len() as u8);
            packet.extend_from_slice(user);
            packet.push(pass.len() as u8);
            packet.extend_from_slice(pass);
            stream
                .write_all(&packet)
                .map_err(|error| format!("写入 SOCKS5 认证失败: {error:?}"))?;
            let mut auth_reply = [0u8; 2];
            stream
                .read_exact(&mut auth_reply)
                .map_err(|error| format!("读取 SOCKS5 认证响应失败: {error:?}"))?;
            if auth_reply[1] != 0x00 {
                return Err(String::from("上游 SOCKS5 认证失败"));
            }
        }
        _ => return Err(String::from("上游 SOCKS5 不支持所选认证方式")),
    }

    let host = host.trim_start_matches('[').trim_end_matches(']');
    let mut request = vec![0x05u8, 0x01, 0x00];
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        request.push(0x01);
        request.extend_from_slice(&ip.octets());
    } else if let Ok(ip) = host.parse::<std::net::Ipv6Addr>() {
        request.push(0x04);
        request.extend_from_slice(&ip.octets());
    } else {
        let bytes = host.as_bytes();
        if bytes.len() > 255 {
            return Err(String::from("SOCKS5 域名过长"));
        }
        request.push(0x03);
        request.push(bytes.len() as u8);
        request.extend_from_slice(bytes);
    }
    request.extend_from_slice(&port.to_be_bytes());
    stream
        .write_all(&request)
        .map_err(|error| format!("写入 SOCKS5 连接请求失败: {error:?}"))?;
    let mut header = [0u8; 4];
    stream
        .read_exact(&mut header)
        .map_err(|error| format!("读取 SOCKS5 连接响应失败: {error:?}"))?;
    if header[0] != 0x05 {
        return Err(String::from("上游 SOCKS5 协议版本不匹配"));
    }
    if header[1] != 0x00 {
        return Err(format!("上游 SOCKS5 连接失败: {:#04x}", header[1]));
    }
    match header[3] {
        0x01 => {
            let mut skip = [0u8; 6];
            stream
                .read_exact(&mut skip)
                .map_err(|error| format!("读取 SOCKS5 响应地址失败: {error:?}"))?;
        }
        0x04 => {
            let mut skip = [0u8; 18];
            stream
                .read_exact(&mut skip)
                .map_err(|error| format!("读取 SOCKS5 响应地址失败: {error:?}"))?;
        }
        0x03 => {
            let mut length = [0u8; 1];
            stream
                .read_exact(&mut length)
                .map_err(|error| format!("读取 SOCKS5 响应域名失败: {error:?}"))?;
            let mut skip = vec![0u8; length[0] as usize + 2];
            stream
                .read_exact(&mut skip)
                .map_err(|error| format!("读取 SOCKS5 响应域名失败: {error:?}"))?;
        }
        _ => return Err(String::from("SOCKS5 响应地址类型无效")),
    }
    Ok(())
}

/// 双向复制：客户端与目标端各起一个线程，任一方向结束即关闭写端，避免卡死。
fn copy_bidirectional(a: &mut TcpStream, b: &mut TcpStream) -> std::io::Result<()> {
    let mut a_read = match a.try_clone() {
        Ok(stream) => stream,
        Err(_) => return Ok(()),
    };
    let mut b_read = match b.try_clone() {
        Ok(stream) => stream,
        Err(_) => return Ok(()),
    };
    let mut a_write = match a.try_clone() {
        Ok(stream) => stream,
        Err(_) => return Ok(()),
    };
    let mut b_write = match b.try_clone() {
        Ok(stream) => stream,
        Err(_) => return Ok(()),
    };
    let handle_a = std::thread::spawn(move || {
        let _ = std::io::copy(&mut a_read, &mut b_write);
        let _ = b_write.shutdown(Shutdown::Write);
    });
    let handle_b = std::thread::spawn(move || {
        let _ = std::io::copy(&mut b_read, &mut a_write);
        let _ = a_write.shutdown(Shutdown::Write);
    });
    let _ = handle_a.join();
    let _ = handle_b.join();
    Ok(())
}

pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let combined = (b0 << 16) | (b1 << 8) | b2;
        output.push(TABLE[((combined >> 18) & 0x3F) as usize] as char);
        output.push(TABLE[((combined >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[((combined >> 6) & 0x3F) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(combined & 0x3F) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::{base64_encode, format_authority, is_loopback_host, parse_authority, RequestHead};

    #[test]
    fn request_head_parses_request_line_and_headers() {
        let head = "CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Connection: Keep-Alive\r\n\r\n";
        let parsed = RequestHead::parse(head).unwrap();
        assert_eq!(parsed.method, "CONNECT");
        assert_eq!(parsed.target, "example.com:443");
        assert_eq!(parsed.version, "HTTP/1.1");
        // 请求头按大小写不敏感匹配
        assert_eq!(parsed.header("host"), Some("example.com:443"));
        assert_eq!(parsed.header("PROXY-CONNECTION"), Some("Keep-Alive"));
        assert_eq!(parsed.header("missing"), None);
        // 缺少请求行或请求目标时拒绝
        assert!(RequestHead::parse("").is_err());
        assert!(RequestHead::parse("GET").is_err());
    }

    #[test]
    fn authority_parsing_handles_ipv6_and_rejects_bad_input() {
        assert_eq!(
            parse_authority("example.com:443").unwrap(),
            (String::from("example.com"), 443)
        );
        assert_eq!(parse_authority("[::1]:8080").unwrap(), (String::from("::1"), 8080));
        assert_eq!(parse_authority("[::1]").unwrap(), (String::from("::1"), 443));
        // 缺少端口 / 缺少主机 / 端口非法 / 括号不闭合
        assert!(parse_authority("example.com").is_err());
        assert!(parse_authority(":443").is_err());
        assert!(parse_authority("host:notaport").is_err());
        assert!(parse_authority("[::1").is_err());
    }

    #[test]
    fn format_authority_brackets_ipv6_hosts() {
        assert_eq!(format_authority("example.com", 443), "example.com:443");
        assert_eq!(format_authority("::1", 8080), "[::1]:8080");
        assert_eq!(format_authority("[::1]", 8080), "[::1]:8080");
    }

    #[test]
    fn loopback_detection_covers_hostnames_and_addresses() {
        assert!(is_loopback_host("localhost"));
        assert!(is_loopback_host("LOCALHOST"));
        assert!(is_loopback_host("127.0.0.1"));
        assert!(is_loopback_host("127.1.2.3"));
        assert!(is_loopback_host("[::1]"));
        assert!(is_loopback_host("::1"));
        assert!(!is_loopback_host("example.com"));
        assert!(!is_loopback_host("10.0.0.1"));
        assert!(!is_loopback_host("::2"));
    }

    #[test]
    fn base64_encodes_proxy_credentials_with_padding() {
        assert_eq!(base64_encode(b"user:pass"), "dXNlcjpwYXNz");
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"a"), "YQ==");
        assert_eq!(base64_encode(b"ab"), "YWI=");
        assert_eq!(base64_encode(b"abc"), "YWJj");
    }
}
