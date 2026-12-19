use std::path::PathBuf;
use std::sync::{OnceLock, RwLock};

use serde::Deserialize;
use tauri::AppHandle;
use ureq::{Agent, Proxy, ProxyProtocol};

use crate::services::storage;

#[derive(Deserialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct ProxySettings {
    #[serde(rename = "type")]
    pub kind: Option<String>,
    pub host: Option<String>,
    pub port: Option<u64>,
    pub username: Option<String>,
    pub password: Option<String>,
}

static AGENT: OnceLock<RwLock<Agent>> = OnceLock::new();
static PROXY: RwLock<Option<Proxy>> = RwLock::new(None);

fn build_proxy(settings: &ProxySettings) -> Option<Proxy> {
    let kind = settings.kind.as_deref().unwrap_or("none");
    let host = settings
        .host
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let port = settings.port.filter(|value| *value > 0 && *value <= 65535)? as u16;
    let protocol = match kind {
        "http" => ProxyProtocol::Http,
        "socks4" => ProxyProtocol::Socks4,
        "socks5" => ProxyProtocol::Socks5h,
        _ => return None,
    };

    let mut builder = Proxy::builder(protocol).host(host).port(port);
    if let Some(username) = settings
        .username
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        builder = builder.username(username);
    }
    if let Some(password) = settings
        .password
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        builder = builder.password(password);
    }
    builder.build().ok()
}

fn build_agent(proxy: Option<Proxy>) -> Agent {
    let mut builder = ureq::Agent::config_builder();
    if let Some(proxy) = proxy {
        builder = builder.proxy(Some(proxy));
    }
    builder.build().into()
}

pub fn set(settings: &ProxySettings) {
    let proxy = build_proxy(settings);
    if let Ok(mut guard) = PROXY.write() {
        *guard = proxy.clone();
    }
    let agent = build_agent(proxy);
    if let Some(lock) = AGENT.get() {
        if let Ok(mut guard) = lock.write() {
            *guard = agent;
        }
    } else {
        let _ = AGENT.set(RwLock::new(agent));
    }
}

pub fn init_from_settings(app: &AppHandle) {
    let settings = storage::get(app, "app-settings")
        .ok()
        .flatten()
        .and_then(|value| value.pointer("/appSettings/proxySettings").cloned())
        .and_then(|value| serde_json::from_value::<ProxySettings>(value).ok());
    match settings {
        Some(settings) => set(&settings),
        None => {
            let _ = AGENT.get_or_init(|| RwLock::new(build_agent(None)));
        }
    }
}

fn settings_file() -> Option<PathBuf> {
    let dir = if cfg!(windows) {
        PathBuf::from(std::env::var_os("APPDATA")?).join("com.biu.music")
    } else if cfg!(target_os = "macos") {
        PathBuf::from(std::env::var_os("HOME")?)
            .join("Library/Application Support")
            .join("com.biu.music")
    } else {
        match std::env::var_os("XDG_DATA_HOME") {
            Some(xdg) if !xdg.is_empty() => PathBuf::from(xdg).join("com.biu.music"),
            _ => PathBuf::from(std::env::var_os("HOME")?)
                .join(".local/share")
                .join("com.biu.music"),
        }
    };
    Some(dir.join("store").join("app-settings.json"))
}

fn settings_from_disk() -> Option<ProxySettings> {
    let text = std::fs::read_to_string(settings_file()?).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let proxy = value.get("appSettings")?.get("proxySettings")?.clone();
    serde_json::from_value::<ProxySettings>(proxy).ok()
}

fn encode_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let keep = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'~' | b'!' | b'\'' | b'(' | b')' | b'*'
            );
        if keep {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

/// 生成 WebView2 `--proxy-server` 参数值，格式与旧 Electron 版 `proxyRules` 一致。
fn webview_proxy_url(settings: &ProxySettings) -> Option<String> {
    let kind = settings.kind.as_deref().unwrap_or("none");
    let host = settings
        .host
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())?;
    let port = settings.port.filter(|value| *value > 0 && *value <= 65535)?;
    let scheme = match kind {
        "http" => "http",
        "socks4" => "socks4",
        "socks5" => "socks5",
        _ => return None,
    };
    let username = settings
        .username
        .as_deref()
        .filter(|value| !value.is_empty());
    let password = settings
        .password
        .as_deref()
        .filter(|value| !value.is_empty());
    let auth = match (username, password) {
        (Some(username), Some(password)) => format!(
            "{}:{}@",
            encode_component(username),
            encode_component(password)
        ),
        (Some(username), None) => format!("{}@", encode_component(username)),
        _ => String::new(),
    };
    Some(format!("{scheme}://{auth}{host}:{port}"))
}

/// 启动时把代理写入 WebView2 附加参数（WebView2 仅在浏览器进程创建时读取代理）。
/// 运行中修改代理只对 Rust 侧请求立即生效，网页资源需重启后生效。
pub fn apply_webview_proxy_env() {
    if !cfg!(windows) {
        return;
    }
    let Some(settings) = settings_from_disk() else {
        return;
    };
    let Some(url) = webview_proxy_url(&settings) else {
        return;
    };
    let key = "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS";
    let current = std::env::var(key).unwrap_or_default();
    if current.contains("--proxy-server") {
        return;
    }
    let base = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --autoplay-policy=no-user-gesture-required";
    let mut next = if current.trim().is_empty() {
        String::from(base)
    } else if current.contains("--disable-features") {
        current.trim_end().to_string()
    } else {
        format!("{base} {}", current.trim_end())
    };
    next.push_str(&format!(" --proxy-server={url}"));
    std::env::set_var(key, next);
}

pub fn current() -> Option<Proxy> {
    PROXY.read().ok().and_then(|guard| guard.clone())
}

pub fn agent() -> Agent {
    let lock = AGENT.get_or_init(|| RwLock::new(build_agent(None)));
    lock.read()
        .map(|guard| guard.clone())
        .unwrap_or_else(|_| build_agent(None))
}
