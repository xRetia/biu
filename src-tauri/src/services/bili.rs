#![allow(dead_code)]
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime};

use cookie::Cookie;
use hmac::{Hmac, Mac};
use md5::{Digest, Md5};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::Sha256;

pub const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MIXIN_KEY_ENC_TAB: [u8; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
    28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22,
    25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

#[derive(Clone)]
struct Session {
    cookie: String,
    img_key: String,
    sub_key: String,
}

#[derive(Clone, Debug)]
struct CookieEntry {
    name: String,
    value: String,
    /// 过期时间（Unix 秒），None 表示会话 Cookie（持久化保留）
    expires: Option<i64>,
}

impl CookieEntry {
    fn is_expired(&self, now: i64) -> bool {
        self.expires.map(|timestamp| timestamp <= now).unwrap_or(false)
    }
}

static SESSION: Mutex<Option<Session>> = Mutex::new(None);
static JAR: Mutex<Vec<CookieEntry>> = Mutex::new(Vec::new());
static COOKIE_STORE: Mutex<Option<std::path::PathBuf>> = Mutex::new(None);

fn parse_cookie_store(text: &str) -> Vec<CookieEntry> {
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Vec::new();
    };
    let mut list = Vec::new();
    let Some(items) = value.as_array() else {
        return list;
    };
    for item in items {
        let entry = if let Some(array) = item.as_array() {
            let Some(name) = array.first().and_then(Value::as_str) else {
                continue;
            };
            let Some(value) = array.get(1).and_then(Value::as_str) else {
                continue;
            };
            CookieEntry {
                name: name.to_string(),
                value: value.to_string(),
                expires: array.get(2).and_then(Value::as_i64),
            }
        } else if let Some(object) = item.as_object() {
            let Some(name) = object.get("name").and_then(Value::as_str) else {
                continue;
            };
            let Some(value) = object.get("value").and_then(Value::as_str) else {
                continue;
            };
            CookieEntry {
                name: name.to_string(),
                value: value.to_string(),
                expires: object.get("expires").and_then(Value::as_i64),
            }
        } else {
            continue;
        };
        if !entry.name.is_empty() {
            list.push(entry);
        }
    }
    list
}

fn serialize_cookie_store(entries: &[CookieEntry]) -> Option<String> {
    let list: Vec<Value> = entries
        .iter()
        .map(|entry| match entry.expires {
            Some(expires) => serde_json::json!([entry.name, entry.value, expires]),
            None => serde_json::json!([entry.name, entry.value]),
        })
        .collect();
    serde_json::to_string(&list).ok()
}

pub fn init_cookie_store(path: std::path::PathBuf) {
    let mut needs_reencrypt = false;
    if let Ok(data) = std::fs::read(&path) {
        if !data.is_empty() && crate::services::secrets::open(&data).is_none() {
            needs_reencrypt = true;
        }
        if let Some(text) = decode_cookie_store_bytes(&data) {
            let now = unix_secs() as i64;
            let list: Vec<CookieEntry> = parse_cookie_store(&text)
                .into_iter()
                .filter(|entry| !entry.is_expired(now))
                .collect();
            if let Ok(mut guard) = JAR.lock() {
                *guard = list;
            }
        }
    }
    if let Ok(mut guard) = COOKIE_STORE.lock() {
        *guard = Some(path);
    }
    if needs_reencrypt {
        save_cookie_store();
    }
    migrate_legacy_cookies();
}

fn decode_cookie_store_bytes(data: &[u8]) -> Option<String> {
    if let Ok(text) = std::str::from_utf8(data) {
        if serde_json::from_str::<Value>(text).is_ok() {
            return Some(text.to_string());
        }
    }
    let plain = crate::services::secrets::open(data)?;
    String::from_utf8(plain).ok()
}

/// 首次启动时从旧 Electron 的 Chromium Cookies 数据库导入 B 站登录 Cookie。
/// 只执行一次（以 `legacy-cookies-migrated` 标记文件为准），避免退出登录后再次被旧数据复活。
pub fn migrate_legacy_cookies() {
    let store_path = match COOKIE_STORE.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(path) => path.clone(),
            None => return,
        },
        Err(_) => return,
    };

    let marker = store_path.with_file_name("legacy-cookies-migrated");
    if marker.exists() {
        return;
    }

    {
        if let Ok(guard) = JAR.lock() {
            if guard
                .iter()
                .any(|entry| entry.name == "SESSDATA" && !entry.value.is_empty())
            {
                let _ = std::fs::write(&marker, "1");
                return;
            }
        }
    }

    let now_webkit = (unix_secs() as i128 + 11_644_473_600i128) * 1_000_000i128;
    let mut migrated: Vec<CookieEntry> = Vec::new();

    for root in crate::services::storage::legacy_roots() {
        let db_path = root.join("Network").join("Cookies");
        if !db_path.is_file() {
            continue;
        }
        let connection = match rusqlite::Connection::open_with_flags(
            &db_path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
        ) {
            Ok(connection) => connection,
            Err(_) => continue,
        };
        let mut statement = match connection.prepare(
            "SELECT name, value, expires_utc FROM cookies WHERE (host_key = 'bilibili.com' OR host_key LIKE '%.bilibili.com') AND length(value) > 0",
        ) {
            Ok(statement) => statement,
            Err(_) => continue,
        };
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)?,
            ))
        });
        let mut entries: Vec<CookieEntry> = Vec::new();
        let mut has_session = false;
        if let Ok(rows) = rows {
            for row in rows.flatten() {
                let (name, value, expires_utc) = row;
                if name.is_empty() || value.is_empty() {
                    continue;
                }
                if expires_utc > 0 && (expires_utc as i128) < now_webkit {
                    continue;
                }
                if name == "SESSDATA" {
                    has_session = true;
                }
                let expires = if expires_utc > 0 {
                    Some(expires_utc / 1_000_000 - 11_644_473_600)
                } else {
                    None
                };
                entries.push(CookieEntry {
                    name,
                    value,
                    expires,
                });
            }
        }
        if has_session {
            migrated = entries;
            break;
        }
    }

    if migrated.is_empty() {
        return;
    }

    {
        if let Ok(mut guard) = JAR.lock() {
            for entry in migrated {
                if guard.iter().any(|item| item.name == entry.name) {
                    continue;
                }
                guard.push(entry);
            }
        }
    }
    save_cookie_store();
    let _ = std::fs::write(&marker, "1");
}

fn save_cookie_store() {
    let path = match COOKIE_STORE.lock() {
        Ok(guard) => match guard.as_ref() {
            Some(path) => path.clone(),
            None => return,
        },
        Err(_) => return,
    };
    let now = unix_secs() as i64;
    if let Ok(guard) = JAR.lock() {
        let list: Vec<CookieEntry> = guard
            .iter()
            .filter(|entry| !entry.is_expired(now))
            .cloned()
            .collect();
        if let Some(text) = serialize_cookie_store(&list) {
            let data = match crate::services::secrets::seal(text.as_bytes()) {
                Ok(sealed) => sealed,
                Err(error) => {
                    crate::backend_log!("WARN", "[cookie] 加密 Cookie 失败，回退明文保存: {error}");
                    text.into_bytes()
                }
            };
            let _ = crate::services::storage::write_atomic(&path, &data);
        }
    }
}

fn jar_get(name: &str) -> Option<String> {
    let now = unix_secs() as i64;
    if let Ok(guard) = JAR.lock() {
        for entry in guard.iter() {
            if entry.name == name && !entry.is_expired(now) {
                return Some(entry.value.clone());
            }
        }
    }
    None
}

fn jar_upsert(name: &str, value: &str, expires: Option<i64>) {
    let now = unix_secs() as i64;
    if let Ok(mut guard) = JAR.lock() {
        guard.retain(|entry| entry.name != name && !entry.is_expired(now));
        guard.push(CookieEntry {
            name: String::from(name),
            value: String::from(value),
            expires,
        });
    }
    save_cookie_store();
}

fn jar_set(name: &str, value: &str) {
    jar_upsert(name, value, None);
}

fn jar_remove(name: &str) {
    if let Ok(mut guard) = JAR.lock() {
        guard.retain(|entry| entry.name != name);
    }
    save_cookie_store();
}

fn jar_header() -> String {
    let now = unix_secs() as i64;
    if let Ok(guard) = JAR.lock() {
        let mut parts: Vec<String> = Vec::new();
        for entry in guard.iter() {
            if entry.is_expired(now) {
                continue;
            }
            parts.push(format!("{}={}", entry.name, entry.value));
        }
        return parts.join("; ");
    }
    String::new()
}

/// 只保留 buvid/b_nut 等匿名设备 Cookie，剔除登录态 Cookie（用于外部歌单匹配等匿名请求降低风控）。
fn jar_header_anonymous() -> String {
    const AUTH_COOKIE_NAMES: &[&str] = &[
        "SESSDATA",
        "bili_jct",
        "DedeUserID",
        "DedeUserID__ckMd5",
        "bili_ticket",
        "bili_ticket_expires",
        "sid",
        "x-bili-gaia-vtoken",
    ];
    let now = unix_secs() as i64;
    if let Ok(guard) = JAR.lock() {
        let mut parts: Vec<String> = Vec::new();
        for entry in guard.iter() {
            if entry.is_expired(now) || AUTH_COOKIE_NAMES.contains(&entry.name.as_str()) {
                continue;
            }
            parts.push(format!("{}={}", entry.name, entry.value));
        }
        return parts.join("; ");
    }
    String::new()
}

fn merge_cookie_header(cookie: &str) {
    for pair in cookie.split(';') {
        let trimmed = pair.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(eq) = trimmed.find('=') {
            let name = trimmed[..eq].trim();
            let value = trimmed[eq + 1..].trim();
            if !name.is_empty() {
                if value.is_empty() {
                    jar_remove(name);
                } else {
                    jar_set(name, value);
                }
            }
        }
    }
}

fn expires_from_cookie(cookie: &Cookie, now: i64) -> Option<i64> {
    if let Some(max_age) = cookie.max_age() {
        let seconds = max_age.whole_seconds();
        if seconds <= 0 {
            Some(now)
        } else {
            Some(now.saturating_add(seconds))
        }
    } else {
        cookie.expires_datetime().map(|time| time.unix_timestamp())
    }
}

fn absorb_set_cookie(value: &str) {
    let Ok(parsed) = Cookie::parse(value) else {
        let first = match value.split(';').next() {
            Some(first) => first,
            None => return,
        };
        if let Some(eq) = first.find('=') {
            let name = first[..eq].trim();
            let val = first[eq + 1..].trim();
            if name.is_empty() {
                return;
            }
            if val.is_empty() || value.to_lowercase().contains("max-age=0") {
                jar_remove(name);
            } else {
                jar_set(name, val);
            }
        }
        return;
    };
    let name = parsed.name().trim();
    if name.is_empty() {
        return;
    }
    let val = parsed.value().trim();
    let now = unix_secs() as i64;
    let expires = expires_from_cookie(&parsed, now);
    if val.is_empty() || expires.map(|time| time <= now).unwrap_or(false) {
        jar_remove(name);
    } else {
        jar_upsert(name, val, expires);
    }
}

#[derive(Clone, Default)]
pub struct CardItem {
    pub bvid: String,
    pub title: String,
    pub owner: String,
    pub duration: f64,
}

#[derive(Clone, Default)]
pub struct RowItem {
    pub bvid: String,
    pub title: String,
    pub owner: String,
    pub duration: f64,
    pub play: f64,
}

#[derive(Clone, Default)]
pub struct Track {
    pub id: String,
    pub bvid: String,
    pub cid: i64,
    pub title: String,
    pub page_title: String,
    pub owner: String,
    pub duration: f64,
}

#[derive(Clone, Default)]
pub struct VideoInfo {
    pub title: String,
    pub owner: String,
    pub pages: Vec<Track>,
}

#[derive(Clone, Default)]
pub struct SearchResult {
    pub items: Vec<RowItem>,
    pub page: usize,
    pub num_pages: usize,
    pub total: f64,
}

fn http_get(url: &str, cookie: Option<&str>) -> Result<String, String> {
    let cookie_value = match cookie {
        Some(value) => value,
        None => "",
    };

    let result = crate::services::proxy::agent().get(url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .header("Cookie", cookie_value)
        .call();

    let mut response = match result {
        Ok(response) => response,
        Err(error) => return Err(format!("网络请求失败: {:?}", error)),
    };

    match response.body_mut().read_to_string() {
        Ok(text) => Ok(text),
        Err(error) => Err(format!("读取响应失败: {:?}", error)),
    }
}

fn parse_json(text: &str) -> Result<Value, String> {
    let value: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(error) => return Err(format!("JSON 解析失败: {:?}", error)),
    };
    Ok(value)
}

fn dig<'a>(value: &'a Value, path: &[&str]) -> Option<&'a Value> {
    let mut node = value;
    for key in path {
        node = node.get(*key)?;
    }
    Some(node)
}

fn dig_str(value: &Value, path: &[&str]) -> String {
    match dig(value, path) {
        Some(node) => match node.as_str() {
            Some(text) => String::from(text),
            None => String::new(),
        },
        None => String::new(),
    }
}

fn dig_i64(value: &Value, path: &[&str]) -> i64 {
    match dig(value, path) {
        Some(node) => match node.as_i64() {
            Some(number) => number,
            None => 0,
        },
        None => 0,
    }
}

fn dig_f64(value: &Value, path: &[&str]) -> f64 {
    match dig(value, path) {
        Some(node) => match node.as_f64() {
            Some(number) => number,
            None => 0.0,
        },
        None => 0.0,
    }
}

fn strip_html(text: &str) -> String {
    let mut out = String::new();
    let mut inside = false;
    for ch in text.chars() {
        if ch == '<' {
            inside = true;
        } else if ch == '>' {
            inside = false;
        } else if !inside {
            out.push(ch);
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

fn is_unreserved(byte: u8) -> bool {
    (byte >= b'0' && byte <= b'9')
        || (byte >= b'a' && byte <= b'z')
        || (byte >= b'A' && byte <= b'Z')
        || byte == b'-'
        || byte == b'_'
        || byte == b'.'
        || byte == b'~'
}

fn urlencode(text: &str) -> String {
    let mut out = String::new();
    for byte in text.as_bytes() {
        let byte = *byte;
        if is_unreserved(byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn md5_hex(text: &str) -> String {
    let mut hasher = Md5::new();
    hasher.update(text.as_bytes());
    let hash = hasher.finalize();
    let mut out = String::new();
    for byte in hash.iter() {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

fn unix_secs() -> u64 {
    match SystemTime::now().duration_since(SystemTime::UNIX_EPOCH) {
        Ok(duration) => duration.as_secs(),
        Err(_) => 0,
    }
}

fn extract_key(url: &str) -> String {
    let mut filename = url;
    for part in url.split('/') {
        filename = part;
    }
    let mut key = filename;
    for part in filename.split('.') {
        key = part;
        break;
    }
    String::from(key)
}

fn build_mixin_key(session: &Session) -> String {
    let combined = format!("{}{}", session.img_key, session.sub_key);
    let bytes = combined.as_bytes();
    let mut out = String::new();
    let mut index = 0;
    while index < 32 {
        let table_index = MIXIN_KEY_ENC_TAB[index] as usize;
        if table_index < bytes.len() {
            out.push(bytes[table_index] as char);
        }
        index += 1;
    }
    out
}

fn sign_wbi(params: Vec<(&str, String)>, session: &Session) -> Vec<(String, String)> {
    let mut entries: Vec<(String, String)> = Vec::new();
    for (key, value) in params {
        entries.push((String::from(key), value));
    }
    entries.push((String::from("wts"), format!("{}", unix_secs())));
    entries.sort_by_key(|entry| entry.0.clone());

    let mut query = String::new();
    for (key, value) in &entries {
        if value.is_empty() {
            continue;
        }
        let cleaned = value
            .replace("!", "")
            .replace("'", "")
            .replace("(", "")
            .replace(")", "")
            .replace("*", "");
        if !query.is_empty() {
            query.push('&');
        }
        query.push_str(&urlencode(key));
        query.push('=');
        query.push_str(&urlencode(&cleaned));
    }

    let mixin_key = build_mixin_key(session);
    let signature = md5_hex(&format!("{}{}", query, mixin_key));
    entries.push((String::from("w_rid"), signature));
    entries
}

fn api_call(
    session: &Session,
    path: &str,
    params: Vec<(&str, String)>,
    use_wbi: bool,
) -> Result<Value, String> {
    let entries: Vec<(String, String)> = if use_wbi {
        sign_wbi(params, session)
    } else {
        let mut out: Vec<(String, String)> = Vec::new();
        for (key, value) in params {
            out.push((String::from(key), value));
        }
        out
    };

    let mut query = String::new();
    for (key, value) in &entries {
        if value.is_empty() {
            continue;
        }
        if !query.is_empty() {
            query.push('&');
        }
        query.push_str(&urlencode(key));
        query.push('=');
        query.push_str(&urlencode(value));
    }

    let separator = if query.is_empty() { "" } else { "?" };
    let url = format!("https://api.bilibili.com{}{}{}", path, separator, query);
    let jar = jar_header();
    let cookie = if jar.is_empty() {
        session.cookie.clone()
    } else {
        jar
    };
    let text = http_get(&url, Some(&cookie))?;
    parse_json(&text)
}

fn init_buvid() -> Result<String, String> {
    let text = http_get("https://api.bilibili.com/x/frontend/finger/spi_v2", None)?;
    let value = parse_json(&text)?;
    let b3 = dig_str(&value, &["data", "b_3"]);
    let b4 = dig_str(&value, &["data", "b_4"]);
    Ok(format!("buvid3={}; buvid4={}", b3, b4))
}

fn hmac_sha256_hex(key: &str, message: &str) -> String {
    let mut mac = match Hmac::<Sha256>::new_from_slice(key.as_bytes()) {
        Ok(mac) => mac,
        Err(_) => return String::new(),
    };
    mac.update(message.as_bytes());
    let bytes = mac.finalize().into_bytes();
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes.iter() {
        out.push_str(&format!("{:02x}", byte));
    }
    out
}

/// 生成 bili_ticket（与旧 Electron 版 web-bili-ticket 一致）：
/// hexsign = HMAC-SHA256(key: "XgwSnGZ1p", message: "ts" + timestamp)
fn fetch_bili_ticket() -> Option<String> {
    let timestamp = unix_secs();
    let hexsign = hmac_sha256_hex("XgwSnGZ1p", &format!("ts{}", timestamp));
    if hexsign.is_empty() {
        return None;
    }
    let url = format!(
        "https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?key_id=ec02&hexsign={}&context%5Bts%5D={}&csrf=",
        hexsign, timestamp
    );
    let result = crate::services::proxy::agent()
        .post(&url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .send_empty();
    let mut response = match result {
        Ok(response) => response,
        Err(error) => {
            crate::backend_log!("WARN", "[bili_ticket] request failed: {:?}", error);
            return None;
        }
    };
    let text = match response
        .body_mut()
        .with_config()
        .limit(1024 * 1024)
        .read_to_string()
    {
        Ok(text) => text,
        Err(_) => return None,
    };
    let value = match parse_json(&text) {
        Ok(value) => value,
        Err(_) => return None,
    };
    let ticket = dig_str(&value, &["data", "ticket"]);
    if ticket.is_empty() {
        return None;
    }
    let ttl = dig_i64(&value, &["data", "ttl"]);
    if ttl > 0 {
        jar_set(
            "bili_ticket_expires",
            &(timestamp as i64 + ttl).to_string(),
        );
    }
    Some(ticket)
}

/// 每个进程最多尝试一次，避免离线/接口异常时每次请求都阻塞。
fn ensure_bili_ticket() {
    static ATTEMPTED: AtomicBool = AtomicBool::new(false);
    if ATTEMPTED.swap(true, Ordering::SeqCst) {
        return;
    }
    if jar_get("bili_ticket").is_some() && !bili_ticket_expired() {
        return;
    }
    if let Some(ticket) = fetch_bili_ticket() {
        jar_set("bili_ticket", &ticket);
    }
}

/// bili_ticket 是否已过期（无过期时间视为过期，提前 5 分钟刷新）。
fn bili_ticket_expired() -> bool {
    let expires = jar_get("bili_ticket_expires").and_then(|value| value.parse::<i64>().ok());
    match expires {
        Some(timestamp) => timestamp <= unix_secs() as i64 + 300,
        None => true,
    }
}

/// 过期或缺失时自动刷新；失败后 60 秒内不重复尝试，避免阻塞请求。
fn ensure_bili_ticket_fresh() {
    static LAST_ATTEMPT: Mutex<Option<Instant>> = Mutex::new(None);
    if jar_get("bili_ticket").is_some() && !bili_ticket_expired() {
        return;
    }
    {
        let mut guard = match LAST_ATTEMPT.lock() {
            Ok(guard) => guard,
            Err(_) => return,
        };
        if let Some(at) = *guard {
            if at.elapsed() < Duration::from_secs(60) {
                return;
            }
        }
        *guard = Some(Instant::now());
    }
    if let Some(ticket) = fetch_bili_ticket() {
        jar_set("bili_ticket", &ticket);
    }
}

fn init_wbi_keys(cookie: &str) -> Result<(String, String), String> {
    let text = http_get("https://api.bilibili.com/x/web-interface/nav", Some(cookie))?;
    let value = parse_json(&text)?;
    let img_url = dig_str(&value, &["data", "wbi_img", "img_url"]);
    let sub_url = dig_str(&value, &["data", "wbi_img", "sub_url"]);
    Ok((extract_key(&img_url), extract_key(&sub_url)))
}

fn ensure_session() -> Result<Session, String> {
    ensure_bili_ticket_fresh();
    {
        let guard = match SESSION.lock() {
            Ok(guard) => guard,
            Err(_) => return Err(String::from("会话锁异常")),
        };
        if let Some(session) = &*guard {
            return Ok(session.clone());
        }
    }

    let cookie = init_buvid()?;
    let (img_key, sub_key) = init_wbi_keys(&cookie)?;
    merge_cookie_header(&cookie);
    ensure_bili_ticket();
    let session = Session {
        cookie,
        img_key,
        sub_key,
    };
    {
        let mut guard = match SESSION.lock() {
            Ok(guard) => guard,
            Err(_) => return Err(String::from("会话锁异常")),
        };
        *guard = Some(session.clone());
    }
    Ok(session)
}

pub fn fetch_rcmd(page: usize, count: usize) -> Result<Vec<CardItem>, String> {
    let session = ensure_session()?;
    let value = api_call(
        &session,
        "/x/web-interface/region/feed/rcmd",
        vec![
            ("display_id", format!("{}", page)),
            ("request_cnt", format!("{}", count)),
            ("from_region", String::from("1003")),
            ("device", String::from("web")),
            ("plat", String::from("30")),
            ("web_location", String::from("333.40138")),
        ],
        true,
    )?;

    let mut items: Vec<CardItem> = Vec::new();
    let data = dig(&value, &["data", "archives"]);
    if let Some(node) = data {
        if let Some(list) = node.as_array() {
            for raw in list {
                let bvid = dig_str(raw, &["bvid"]);
                if bvid.is_empty() {
                    continue;
                }
                let title = strip_html(&dig_str(raw, &["title"]));
                let owner = match dig(raw, &["author"]) {
                    Some(author) => match author.as_str() {
                        Some(name) => String::from(name),
                        None => dig_str(author, &["name"]),
                    },
                    None => String::new(),
                };
                items.push(CardItem {
                    bvid,
                    title,
                    owner,
                    duration: dig_f64(raw, &["duration"]),
                });
            }
        }
    }
    Ok(items)
}

fn parse_duration(text: &str) -> f64 {
    let mut total = 0.0;
    for part in text.split(':') {
        let number = match part.trim().parse::<f64>() {
            Ok(number) => number,
            Err(_) => 0.0,
        };
        total = total * 60.0 + number;
    }
    total
}

pub fn fetch_search(keyword: &str, page: usize) -> Result<SearchResult, String> {
    let session = ensure_session()?;
    let value = api_call(
        &session,
        "/x/web-interface/wbi/search/type",
        vec![
            ("search_type", String::from("video")),
            ("keyword", String::from(keyword)),
            ("page", format!("{}", page)),
            ("page_size", String::from("20")),
        ],
        true,
    )?;

    let mut result = SearchResult::default();
    result.page = page;
    result.total = dig_f64(&value, &["data", "numResults"]);
    result.num_pages = dig_i64(&value, &["data", "numPages"]) as usize;
    if result.num_pages == 0 {
        result.num_pages = 1;
    }

    let data = dig(&value, &["data", "result"]);
    if let Some(node) = data {
        if let Some(list) = node.as_array() {
            for raw in list {
                let bvid = dig_str(raw, &["bvid"]);
                if bvid.is_empty() {
                    continue;
                }
                result.items.push(RowItem {
                    bvid,
                    title: strip_html(&dig_str(raw, &["title"])),
                    owner: dig_str(raw, &["author"]),
                    duration: parse_duration(&dig_str(raw, &["duration"])),
                    play: dig_f64(raw, &["play"]),
                });
            }
        }
    }
    Ok(result)
}

pub fn fetch_video(bvid: &str) -> Result<VideoInfo, String> {
    let session = ensure_session()?;
    let value = api_call(
        &session,
        "/x/web-interface/view",
        vec![("bvid", String::from(bvid))],
        false,
    )?;
    let code = dig_i64(&value, &["code"]);
    if code != 0 {
        let message = dig_str(&value, &["message"]);
        if message.is_empty() {
            return Err(format!("获取视频信息失败 ({})", code));
        }
        return Err(message);
    }

    let node = match dig(&value, &["data"]) {
        Some(node) => node,
        None => return Err(String::from("视频数据为空")),
    };

    let title = strip_html(&dig_str(node, &["title"]));
    let owner = dig_str(node, &["owner", "name"]);
    let duration = dig_f64(node, &["duration"]);
    let cid = dig_i64(node, &["cid"]);

    let mut pages: Vec<Track> = Vec::new();
    let pages_node = dig(node, &["pages"]);
    if let Some(pages_value) = pages_node {
        if let Some(list) = pages_value.as_array() {
            for raw in list {
                let page_cid = dig_i64(raw, &["cid"]);
                let page_title = strip_html(&dig_str(raw, &["part"]));
                pages.push(Track {
                    id: format!("{}:{}", bvid, page_cid),
                    bvid: String::from(bvid),
                    cid: page_cid,
                    title: title.clone(),
                    page_title,
                    owner: owner.clone(),
                    duration: dig_f64(raw, &["duration"]),
                });
            }
        }
    }

    if pages.is_empty() {
        pages.push(Track {
            id: format!("{}:{}", bvid, cid),
            bvid: String::from(bvid),
            cid,
            title: title.clone(),
            page_title: String::new(),
            owner: owner.clone(),
            duration,
        });
    }

    Ok(VideoInfo {
        title,
        owner,
        pages,
    })
}

fn push_url(urls: &mut Vec<String>, url: &str) {
    if url.is_empty() {
        return;
    }
    let mut normalized = String::from(url);
    if normalized.starts_with("//") {
        normalized = format!("https:{}", normalized);
    } else if normalized.starts_with("http://") {
        normalized = format!("https://{}", &normalized[7..]);
    }
    if !normalized.starts_with("https://") {
        return;
    }
    for existing in urls.iter() {
        if existing.as_str() == normalized.as_str() {
            return;
        }
    }
    urls.push(normalized);
}

fn collect_urls(audio: &Value, urls: &mut Vec<String>) {
    let base = dig_str(audio, &["baseUrl"]);
    let base_alt = dig_str(audio, &["base_url"]);
    push_url(urls, &base);
    push_url(urls, &base_alt);
    for field in ["backupUrl", "backup_url"] {
        if let Some(node) = dig(audio, &[field]) {
            if let Some(list) = node.as_array() {
                for item in list {
                    if let Some(text) = item.as_str() {
                        push_url(urls, text);
                    }
                }
            }
        }
    }
}

fn fetch_audio_urls(bvid: &str, cid: i64) -> Result<Vec<String>, String> {
    let session = ensure_session()?;
    let value = api_call(
        &session,
        "/x/player/wbi/playurl",
        vec![
            ("bvid", String::from(bvid)),
            ("cid", format!("{}", cid)),
            ("fnval", String::from("4048")),
            ("fnver", String::from("0")),
            ("fourk", String::from("1")),
            ("qn", String::from("127")),
        ],
        true,
    )?;

    let code = dig_i64(&value, &["code"]);
    if code != 0 {
        let message = dig_str(&value, &["message"]);
        if message.is_empty() {
            return Err(format!("获取播放地址失败 ({})", code));
        }
        return Err(message);
    }

    let mut urls: Vec<String> = Vec::new();
    let mut best_bandwidth = -1.0;
    let mut best_audio: Option<Value> = None;

    if let Some(node) = dig(&value, &["data", "dash"]) {
        if let Some(flac) = dig(node, &["flac", "audio"]) {
            if !flac.is_null() {
                collect_urls(flac, &mut urls);
            }
        }
        if let Some(list_node) = dig(node, &["audio"]) {
            if let Some(list) = list_node.as_array() {
                for audio in list {
                    let bandwidth = dig_f64(audio, &["bandwidth"]);
                    if bandwidth > best_bandwidth {
                        best_bandwidth = bandwidth;
                        best_audio = Some(audio.clone());
                    }
                }
            }
        }
    }

    if let Some(audio) = &best_audio {
        collect_urls(audio, &mut urls);
    }

    Ok(urls)
}

fn download_to(url: &str, path: &str) -> Result<(), String> {
    let result = crate::services::proxy::agent().get(url)
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .call();

    let mut response = match result {
        Ok(response) => response,
        Err(error) => return Err(format!("{:?}", error)),
    };
    let bytes = match response.body_mut().with_config().limit(300 * 1024 * 1024).read_to_vec() {
        Ok(bytes) => bytes,
        Err(error) => return Err(format!("{:?}", error)),
    };
    if bytes.is_empty() {
        return Err(String::from("音频内容为空"));
    }
    match std::fs::write(path, &bytes) {
        Ok(()) => Ok(()),
        Err(error) => Err(format!("{:?}", error)),
    }
}

pub fn cached_audio_path(bvid: &str, cid: i64, cache_dir: &str) -> String {
    format!("{}/{}-{}.m4s", cache_dir.trim_end_matches('/'), bvid, cid)
}

pub fn prepare_audio(bvid: &str, cid: i64, cache_dir: &str) -> Result<String, String> {
    let _ = std::fs::create_dir_all(cache_dir);
    let path = cached_audio_path(bvid, cid, cache_dir);
    if let Ok(metadata) = std::fs::metadata(&path) {
        if metadata.len() > 1024 {
            return Ok(path);
        }
    }

    let urls = fetch_audio_urls(bvid, cid)?;
    if urls.is_empty() {
        return Err(String::from("该视频没有可用的音频流"));
    }

    let mut last_error = String::from("未知错误");
    for url in urls {
        match download_to(&url, &path) {
            Ok(()) => return Ok(path),
            Err(error) => {
                last_error = error;
            }
        }
    }
    Err(format!("音频下载失败: {}", last_error))
}


pub fn rcmd_raw(display_id: usize, request_count: usize) -> Result<Value, String> {
    let session = ensure_session()?;
    api_call(
        &session,
        "/x/web-interface/region/feed/rcmd",
        vec![
            ("display_id", format!("{}", display_id)),
            ("request_cnt", format!("{}", request_count)),
            ("from_region", String::from("1003")),
            ("device", String::from("web")),
            ("plat", String::from("30")),
            ("web_location", String::from("333.40138")),
        ],
        true,
    )
}

pub fn search_raw(keyword: &str, page: usize, page_size: usize) -> Result<Value, String> {
    let session = ensure_session()?;
    api_call(
        &session,
        "/x/web-interface/wbi/search/type",
        vec![
            ("search_type", String::from("video")),
            ("keyword", String::from(keyword)),
            ("page", format!("{}", page)),
            ("page_size", format!("{}", page_size)),
        ],
        true,
    )
}

pub fn video_view_raw(bvid: &str) -> Result<Value, String> {
    let session = ensure_session()?;
    api_call(
        &session,
        "/x/web-interface/view",
        vec![("bvid", String::from(bvid))],
        false,
    )
}

pub fn playurl_raw(bvid: &str, cid: i64) -> Result<Value, String> {
    let session = ensure_session()?;
    api_call(
        &session,
        "/x/player/wbi/playurl",
        vec![
            ("bvid", String::from(bvid)),
            ("cid", format!("{}", cid)),
            ("fnval", String::from("4048")),
            ("fnver", String::from("0")),
            ("fourk", String::from("1")),
            ("qn", String::from("127")),
        ],
        true,
    )
}


pub fn cookie_get(name: &str) -> Option<String> {
    if let Ok(session) = ensure_session() {
        merge_cookie_header(&session.cookie);
    }
    jar_get(name)
}

/// 清空内存中的 Cookie 会话；磁盘上的 cookies.json 由存储清理删除。
pub fn clear_cookie_jar() {
    if let Ok(mut guard) = JAR.lock() {
        guard.clear();
    }
}

pub fn cookie_set(name: &str, value: &str, expiration_date: Option<i64>) {
    let now = unix_secs() as i64;
    if value.is_empty() || expiration_date.map(|time| time <= now).unwrap_or(false) {
        jar_remove(name);
    } else {
        jar_upsert(name, value, expiration_date);
    }
}

#[derive(Deserialize)]
pub struct HttpRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    /// 不发送 Cookie，也不将响应 Cookie 写入共享 Cookie jar。
    #[serde(default)]
    pub skip_cookies: bool,
}

#[derive(Serialize)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: String,
}

fn host_matches_domain(host: &str, domain: &str) -> bool {
    host == domain || host.ends_with(&format!(".{domain}"))
}

fn request_host(url: &str) -> Option<String> {
    let parsed = tauri::Url::parse(url).ok()?;
    Some(parsed.host_str()?.trim_end_matches('.').to_ascii_lowercase())
}

pub(crate) fn is_bilibili_url(url: &str) -> bool {
    let Ok(parsed) = tauri::Url::parse(url) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    [
        "bilibili.com",
        "bilivideo.com",
        "hdslb.com",
        "biliapi.net",
        "bilivideo.cn",
        "mountaintoys.cn",
    ]
    .iter()
    .any(|domain| host_matches_domain(&host, domain))
}

fn is_blocked_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let octets = v4.octets();
            v4.is_unspecified()
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || v4.is_documentation()
                || octets[0] == 0
                || (octets[0] == 100 && (octets[1] & 0xC0) == 64)
        }
        IpAddr::V6(v6) => {
            v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_unique_local()
                || v6.is_unicast_link_local()
                || v6.is_multicast()
                || v6
                    .to_ipv4_mapped()
                    .map(|v4| is_blocked_ip(IpAddr::V4(v4)))
                    .unwrap_or(false)
        }
    }
}

/// 拒绝非 http(s) 与本地/内网地址，避免通用 http_request 被当作 SSRF 原语。
fn validate_request_url(url: &str) -> Result<(), String> {
    let parsed = tauri::Url::parse(url).map_err(|_| String::from("无效的请求地址"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(String::from("只允许 http/https 请求"));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| String::from("无效的请求地址"))?
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if is_bilibili_url(url) {
        return Ok(());
    }
    if let Ok(ip) = host.trim_matches(['[', ']']).parse::<IpAddr>() {
        if is_blocked_ip(ip) {
            return Err(String::from("拒绝访问本地或内网地址"));
        }
        return Ok(());
    }
    let port = parsed
        .port_or_known_default()
        .ok_or_else(|| String::from("无效的请求端口"))?;
    let resolved: Vec<IpAddr> = (host.as_str(), port)
        .to_socket_addrs()
        .map_err(|_| String::from("无法解析目标域名"))?
        .map(|addr| addr.ip())
        .collect();
    if resolved.is_empty() {
        return Err(String::from("无法解析目标域名"));
    }
    if resolved.iter().any(|ip| is_blocked_ip(*ip)) {
        return Err(String::from("拒绝访问本地或内网地址"));
    }
    Ok(())
}

fn can_use_bilibili_cookies(url: &str, skip_cookies: bool) -> bool {
    if skip_cookies {
        return false;
    }
    let Some(host) = request_host(url) else {
        return false;
    };
    ["bilibili.com", "biliapi.net", "hdslb.com"]
        .iter()
        .any(|domain| host_matches_domain(&host, domain))
}

fn build_request_headers(
    request_headers: Vec<(String, String)>,
    is_bilibili: bool,
    allow_cookies: bool,
    skip_cookies: bool,
    jar_cookie: &str,
) -> Vec<(String, String)> {
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut has_ua = false;
    let mut has_referer = false;
    let mut has_origin = false;
    let mut has_cookie = false;

    for (name, value) in request_headers {
        let lower = name.to_ascii_lowercase();
        if lower == "host"
            || lower == "content-length"
            || lower == "connection"
            || lower == "accept-encoding"
        {
            continue;
        }
        if lower == "user-agent" {
            has_ua = true;
        } else if lower == "referer" {
            has_referer = true;
        } else if lower == "origin" {
            has_origin = true;
        } else if lower == "cookie" {
            // skip_cookies 模式下调用方不得通过显式 Cookie 头注入登录态，只允许匿名 jar_cookie
            if !allow_cookies || skip_cookies {
                continue;
            }
            has_cookie = true;
        }
        headers.push((name, value));
    }

    if !has_ua {
        headers.push((String::from("User-Agent"), String::from(USER_AGENT)));
    }
    if is_bilibili && !has_referer {
        headers.push((String::from("Referer"), String::from("https://www.bilibili.com/")));
    }
    if is_bilibili && !has_origin {
        headers.push((String::from("Origin"), String::from("https://www.bilibili.com")));
    }
    if allow_cookies && !has_cookie && !jar_cookie.is_empty() {
        headers.push((String::from("Cookie"), String::from(jar_cookie)));
    }
    headers
}

fn collect_response_headers(
    headers: &ureq::http::HeaderMap,
    allow_cookies: bool,
) -> Vec<(String, String)> {
    let mut response_headers = Vec::new();
    for (name, value) in headers.iter() {
        let text = value.to_str().unwrap_or("").to_string();
        if allow_cookies && name.as_str().eq_ignore_ascii_case("set-cookie") {
            absorb_set_cookie(&text);
        }
        response_headers.push((name.as_str().to_string(), text));
    }
    response_headers
}

fn decode_response_body(bytes: &[u8]) -> String {
    // 部分接口（酷狗歌词搜索）响应头写 charset=utf-8，正文实际是 GBK；
    // 先按 UTF-8 校验，失败再按 GBK 解码，避免中文歌名变成乱码或直接读失败。
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let (text, _, _) = encoding_rs::GBK.decode(bytes);
    text.into_owned()
}

pub fn http_request(request: HttpRequest) -> Result<HttpResponse, String> {
    validate_request_url(&request.url)?;
    http_request_inner(request)
}

fn http_request_inner(request: HttpRequest) -> Result<HttpResponse, String> {
    let is_bilibili = is_bilibili_url(&request.url);
    let domain_allows_cookies = can_use_bilibili_cookies(&request.url, false);
    let allow_cookies = domain_allows_cookies && !request.skip_cookies;
    let jar_cookie = if allow_cookies {
        if let Ok(session) = ensure_session() {
            merge_cookie_header(&session.cookie);
        }
        jar_header()
    } else if domain_allows_cookies {
        // skip_cookies：不带登录态 Cookie，但保留匿名 buvid 设备 Cookie 以降低 v_voucher 风控；
        // 响应 Set-Cookie 仍不写入 JAR（allow_cookies=false），不污染登录会话。
        jar_header_anonymous()
    } else {
        String::new()
    };
    let headers = build_request_headers(
        request.headers,
        is_bilibili,
        allow_cookies || domain_allows_cookies,
        request.skip_cookies,
        &jar_cookie,
    );

    let mut agent_builder = ureq::Agent::config_builder()
        .http_status_as_error(false)
        // 不自动跟随重定向，防止公网 URL 302 到内网地址绕过 SSRF 校验
        .max_redirects(0)
        .tls_config(crate::services::proxy::tls_config())
        .timeout_global(Some(std::time::Duration::from_secs(30)));
    if let Some(proxy) = crate::services::proxy::current() {
        agent_builder = agent_builder.proxy(Some(proxy));
    }
    let agent: ureq::Agent = agent_builder.build().into();

    let method = request.method.to_uppercase();
    let url = request.url;
    let body = request.body.unwrap_or_default();

    let result = match method.as_str() {
        "POST" => {
            let mut builder = agent.post(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.send(body.as_str())
        }
        "PUT" => {
            let mut builder = agent.put(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.send(body.as_str())
        }
        "PATCH" => {
            let mut builder = agent.patch(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.send(body.as_str())
        }
        "DELETE" => {
            let mut builder = agent.delete(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.call()
        }
        "HEAD" => {
            let mut builder = agent.head(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.call()
        }
        _ => {
            let mut builder = agent.get(&url);
            for (key, value) in headers.iter() {
                builder = builder.header(key, value);
            }
            builder.call()
        }
    };

    let mut response = match result {
        Ok(response) => response,
        Err(error) => return Err(format!("网络请求失败: {:?}", error)),
    };

    let status = response.status().as_u16();
    let response_headers = collect_response_headers(response.headers(), allow_cookies);

    let body = match response
        .body_mut()
        .with_config()
        .limit(64 * 1024 * 1024)
        .read_to_vec()
    {
        Ok(bytes) => decode_response_body(&bytes),
        Err(error) => return Err(format!("读取响应失败: {:?}", error)),
    };

    Ok(HttpResponse {
        status,
        headers: response_headers,
        body,
    })
}



#[cfg(test)]
mod tests {
    use super::*;

    static COOKIE_JAR_TEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn absorb_set_cookie_updates_cookie_jar() {
        let _guard = COOKIE_JAR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        jar_remove("bili_jct");
        absorb_set_cookie("bili_jct=new-csrf; Path=/; Max-Age=3600");
        assert_eq!(jar_get("bili_jct").as_deref(), Some("new-csrf"));
        jar_remove("bili_jct");
    }

    #[test]
    fn http_request_does_not_leak_or_absorb_cookies_for_third_party() {
        let _guard = COOKIE_JAR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        jar_remove("SESSDATA");
        jar_upsert("SESSDATA", "real-session-secret", None);

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut request_head = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                    break;
                }
                request_head.push_str(&line);
            }
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nSet-Cookie: SESSDATA=hijacked; Path=/\r\nConnection: close\r\n\r\n{}",
                )
                .unwrap();
            request_head
        });

        let response = http_request_inner(HttpRequest {
            method: String::from("GET"),
            url: format!("http://127.0.0.1:{}/api", port),
            headers: Vec::new(),
            body: None,
            skip_cookies: false,
        })
        .unwrap();
        let request_head = server.join().unwrap();

        assert!(!request_head.to_ascii_lowercase().contains("cookie:"));
        assert_eq!(jar_get("SESSDATA").as_deref(), Some("real-session-secret"));
        assert_eq!(response.status, 200);

        jar_remove("SESSDATA");
    }

    #[test]
    fn third_party_headers_do_not_receive_bilibili_cookies() {
        let headers = build_request_headers(
            vec![(String::from("Cookie"), String::from("caller=value"))],
            false,
            false,
            false,
            "SESSDATA=secret",
        );
        assert!(!headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("cookie")));
    }

    #[test]
    fn anonymous_bilibili_headers_keep_device_cookie_and_drop_auth() {
        let _guard = COOKIE_JAR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let url = "https://api.bilibili.com/";
        jar_set("SESSDATA", "login-secret");
        jar_set("bili_jct", "csrf-secret");
        jar_set("buvid3", "anon-device-uuid");
        let device_cookie = jar_header_anonymous();
        let headers = build_request_headers(
            vec![
                (String::from("cOoKiE"), String::from("SESSDATA=caller")),
                (String::from("COOKIE"), String::from("buvid3=caller-buvid")),
                (String::from("Accept"), String::from("application/json")),
            ],
            is_bilibili_url(url),
            can_use_bilibili_cookies(url, false),
            true,
            &device_cookie,
        );
        let cookie_values: Vec<_> = headers
            .iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("cookie"))
            .map(|(_, value)| value.as_str())
            .collect();
        assert_eq!(cookie_values.len(), 1);
        assert!(cookie_values[0].contains("buvid3=anon-device-uuid"));
        assert!(!cookie_values[0].contains("SESSDATA"));
        assert!(!cookie_values[0].contains("bili_jct"));
        assert!(!cookie_values[0].contains("caller"));
        jar_remove("SESSDATA");
        jar_remove("bili_jct");
        jar_remove("buvid3");
        assert!(headers
            .iter()
            .any(|(name, value)| name == "Accept" && value == "application/json"));
    }

    #[test]
    fn ordinary_bilibili_headers_preserve_explicit_cookie() {
        let url = "https://api.bilibili.com/";
        let explicit = (String::from("cOoKiE"), String::from("SESSDATA=caller"));
        let headers = build_request_headers(
            vec![explicit.clone()],
            is_bilibili_url(url),
            can_use_bilibili_cookies(url, false),
            false,
            "SESSDATA=jar",
        );
        let cookies: Vec<_> = headers
            .into_iter()
            .filter(|(name, _)| name.eq_ignore_ascii_case("cookie"))
            .collect();
        assert_eq!(cookies, vec![explicit]);
    }

    #[test]
    fn anonymous_bilibili_responses_do_not_update_cookie_jar() {
        let _guard = COOKIE_JAR_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let url = "https://api.bilibili.com/";
        let mut headers = ureq::http::HeaderMap::new();
        headers.append(
            ureq::http::header::SET_COOKIE,
            ureq::http::HeaderValue::from_static("DedeUserID=overwritten; Path=/"),
        );
        headers.append(
            ureq::http::header::SET_COOKIE,
            ureq::http::HeaderValue::from_static("sid=; Max-Age=0; Path=/"),
        );
        jar_set("DedeUserID", "logged-in");
        jar_set("sid", "logged-in");

        let response_headers =
            collect_response_headers(&headers, can_use_bilibili_cookies(url, true));
        assert_eq!(response_headers.len(), 2);
        assert_eq!(jar_get("DedeUserID").as_deref(), Some("logged-in"));
        assert_eq!(jar_get("sid").as_deref(), Some("logged-in"));

        collect_response_headers(&headers, can_use_bilibili_cookies(url, false));
        assert_eq!(jar_get("DedeUserID").as_deref(), Some("overwritten"));
        assert_eq!(jar_get("sid"), None);
        jar_remove("DedeUserID");
    }

    #[test]
    fn bilibili_headers_receive_cookie_jar_only_when_allowed() {
        let url = "https://api.bilibili.com/x/web-interface/nav";
        let headers = build_request_headers(
            Vec::new(),
            is_bilibili_url(url),
            can_use_bilibili_cookies(url, false),
            false,
            "SESSDATA=secret; bili_jct=csrf",
        );
        assert_eq!(
            headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("cookie"))
                .map(|(_, value)| value.as_str()),
            Some("SESSDATA=secret; bili_jct=csrf")
        );
        assert!(is_bilibili_url(url));
        assert!(can_use_bilibili_cookies(
            "https://aisubtitle.hdslb.com/bfs/ai_subtitle/1",
            false,
        ));
        assert!(!can_use_bilibili_cookies(
            "https://be.bbplayer.roitium.com/auth/me",
            false,
        ));
        assert!(!can_use_bilibili_cookies(
            "https://interface.music.163.com/api/search/get",
            false,
        ));
        assert!(!is_bilibili_url("https://evilbilibili.com/"));
        assert!(!can_use_bilibili_cookies("https://evilhdslb.com/", false));
    }

    #[test]
    fn cookie_store_parses_legacy_and_new_formats() {
        let legacy = r#"[["SESSDATA","abc"],["bili_jct","def"]]"#;
        let parsed = parse_cookie_store(legacy);
        assert_eq!(parsed.len(), 2);
        assert_eq!(parsed[0].name, "SESSDATA");
        assert_eq!(parsed[0].expires, None);
        let text = serialize_cookie_store(&[
            parsed[0].clone(),
            CookieEntry {
                name: String::from("x"),
                value: String::from("y"),
                expires: Some(1234),
            },
        ])
        .unwrap();
        let roundtrip = parse_cookie_store(&text);
        assert_eq!(roundtrip.len(), 2);
        assert_eq!(roundtrip[1].expires, Some(1234));
        let object = r#"[{"name":"a","value":"b","expires":99}]"#;
        assert_eq!(parse_cookie_store(object)[0].expires, Some(99));
    }

    #[test]
    fn set_cookie_expiry_attributes() {
        let now = 1_000_000;
        let max_age = Cookie::parse("a=b; Max-Age=60; Path=/").unwrap();
        assert_eq!(expires_from_cookie(&max_age, now), Some(now + 60));
        let expired = Cookie::parse("a=b; Max-Age=0").unwrap();
        assert_eq!(expires_from_cookie(&expired, now), Some(now));
        let date = Cookie::parse("a=b; Expires=Thu, 01 Jan 1970 00:00:00 GMT").unwrap();
        assert_eq!(expires_from_cookie(&date, now), Some(0));
        let session = Cookie::parse("a=b").unwrap();
        assert_eq!(expires_from_cookie(&session, now), None);
        let entry = CookieEntry {
            name: String::from("a"),
            value: String::from("b"),
            expires: Some(now),
        };
        assert!(entry.is_expired(now));
    }

    #[test]
    fn cookie_store_bytes_support_sealed_and_legacy_plaintext() {
        let plain = r#"[["SESSDATA","abc"]]"#;
        assert_eq!(decode_cookie_store_bytes(plain.as_bytes()).as_deref(), Some(plain));
        let sealed = crate::services::secrets::seal(plain.as_bytes()).unwrap();
        assert_eq!(decode_cookie_store_bytes(&sealed).as_deref(), Some(plain));
        assert!(decode_cookie_store_bytes(b"not-json").is_none());
    }

    #[test]
    fn request_url_rejects_local_and_private_targets() {
        assert!(validate_request_url("https://api.bilibili.com/x/web-interface/nav").is_ok());
        assert!(validate_request_url("https://aisubtitle.hdslb.com/bfs/ai_subtitle/1").is_ok());
        assert!(validate_request_url("http://127.0.0.1:8799/health").is_err());
        assert!(validate_request_url("http://localhost:8080/").is_err());
        assert!(validate_request_url("http://10.0.0.1/").is_err());
        assert!(validate_request_url("http://192.168.1.1/").is_err());
        assert!(validate_request_url("http://172.16.0.1/").is_err());
        assert!(validate_request_url("http://169.254.169.254/latest/meta-data/").is_err());
        assert!(validate_request_url("http://[::1]/").is_err());
        assert!(validate_request_url("http://[::ffff:127.0.0.1]/").is_err());
        assert!(validate_request_url("file:///C:/Windows/win.ini").is_err());
        assert!(validate_request_url("ftp://example.com/").is_err());
        assert!(validate_request_url("http://100.64.0.1/").is_err());
        assert!(validate_request_url("http://8.8.8.8/").is_ok());
    }
}
