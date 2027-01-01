use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
#[cfg(not(target_os = "windows"))]
use tauri::Url;
use tauri::AppHandle;
use ureq::{Agent, Proxy, ProxyProtocol};

use crate::services::storage;

#[derive(Deserialize, Serialize, Clone, Default, Debug)]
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
static SETTINGS: OnceLock<RwLock<Option<ProxySettings>>> = OnceLock::new();

fn remember_settings(settings: Option<ProxySettings>) {
    let lock = SETTINGS.get_or_init(|| RwLock::new(None));
    if let Ok(mut guard) = lock.write() {
        *guard = settings;
    }
}

pub fn build_proxy(settings: &ProxySettings) -> Option<Proxy> {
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

pub fn tls_config() -> ureq::tls::TlsConfig {
    ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build()
}

fn build_agent(proxy: Option<Proxy>) -> Agent {
    let mut builder = ureq::Agent::config_builder()
        .tls_config(tls_config())
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(30)));
    if let Some(proxy) = proxy {
        builder = builder.proxy(Some(proxy));
    }
    builder.build().into()
}

pub fn set(settings: &ProxySettings) {
    remember_settings(Some(settings.clone()));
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
            remember_settings(None);
            let _ = AGENT.get_or_init(|| RwLock::new(build_agent(None)));
        }
    }
}

pub fn current_settings() -> Option<ProxySettings> {
    let lock = SETTINGS.get()?;
    let guard = lock.read().ok()?;
    guard.clone()
}

/// 当前 WebView 使用的本地代理地址，供非 Windows 平台创建 WebView 时通过 `proxy_url` 传入。
#[cfg(not(target_os = "windows"))]
pub fn webview_proxy_url_current() -> Option<Url> {
    let raw = crate::services::webview_proxy::url()?;
    Url::parse(&raw).ok()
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
