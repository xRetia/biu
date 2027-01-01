//! 看图模型的选择与 Key。Key 用当前 Windows 账户加密后单独存放，
//! 不进普通设置和设置导出，也不返回界面。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::remote::{self, Remote};
use crate::services::{proxy, webview_proxy::base64_encode};

const FILE: &str = "video-lyrics-api.json";
const MAX_FILE: u64 = 256 * 1024;
const MAX_KEY: usize = 1024;

static LOCK: Mutex<()> = Mutex::new(());

#[derive(Deserialize, Serialize, Clone, Default)]
#[serde(rename_all = "camelCase", default)]
struct Saved {
    enabled: bool,
    provider: String,
    /// 每家各自记住型号，切换时不用重填。
    models: BTreeMap<String, String>,
    base_url: String,
    /// 加密后的 Key，只有当前 Windows 账户能解开。
    keys: BTreeMap<String, String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderView {
    id: &'static str,
    name: &'static str,
    models: &'static [&'static str],
    site: &'static str,
    model: String,
    has_key: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct View {
    enabled: bool,
    provider: String,
    base_url: String,
    providers: Vec<ProviderView>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    enabled: bool,
    provider: String,
    model: String,
    #[serde(default)]
    base_url: String,
    /// 不传或留空表示沿用已保存的 Key。
    key: Option<String>,
}

fn load(dir: &Path) -> Saved {
    let path = dir.join(FILE);
    let small = std::fs::metadata(&path).is_ok_and(|m| m.is_file() && m.len() <= MAX_FILE);
    let mut saved: Saved = small
        .then(|| std::fs::read(&path).ok())
        .flatten()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default();
    // 不再支持的服务商视为没有设置，它的 Key 在下次保存时一并删除。
    if remote::find(&saved.provider).is_none() {
        saved.provider.clear();
        saved.enabled = false;
    }
    saved.keys.retain(|id, _| remote::find(id).is_some());
    saved.models.retain(|id, _| remote::find(id).is_some());
    saved
}

fn store(dir: &Path, saved: &Saved) -> Result<(), String> {
    let error = "无法保存看图模型设置";
    std::fs::create_dir_all(dir).map_err(|_| error)?;
    let text = serde_json::to_vec_pretty(saved).map_err(|_| error)?;
    // 先写完整的新文件再替换，断电或写满磁盘时不丢已有设置。
    let temporary: PathBuf = dir.join(format!("{FILE}.tmp"));
    std::fs::write(&temporary, text)
        .and_then(|_| std::fs::rename(&temporary, dir.join(FILE)))
        .map_err(|_| {
            let _ = std::fs::remove_file(&temporary);
            error.into()
        })
}

fn view_of(saved: &Saved) -> View {
    let provider = remote::find(&saved.provider).map_or(remote::PROVIDERS[0].id, |p| p.id);
    View {
        enabled: saved.enabled,
        provider: provider.into(),
        base_url: saved.base_url.clone(),
        providers: remote::PROVIDERS
            .iter()
            .map(|p| ProviderView {
                id: p.id,
                name: p.name,
                models: p.models,
                site: p.site,
                model: model_of(saved, p),
                has_key: saved.keys.contains_key(p.id),
            })
            .collect(),
    }
}

fn model_of(saved: &Saved, provider: &remote::Provider) -> String {
    let chosen = saved.models.get(provider.id).filter(|m| !m.is_empty());
    let first = provider.models.first().copied().unwrap_or_default();
    chosen.cloned().unwrap_or_else(|| first.into())
}

pub fn view(dir: &Path) -> View {
    view_of(&load(dir))
}

/// 两个自定义地址是否指向同一个接口，忽略末尾斜杠等写法上的差别。
fn same_address(a: &str, b: &str) -> bool {
    let full = |base: &str| remote::endpoint(base).map(|(url, _)| url);
    a == b || matches!((full(a), full(b)), (Ok(a), Ok(b)) if a == b)
}

/// 把界面上填写的内容合并到已有设置，还没有写入文件。
fn apply(saved: &mut Saved, update: &Update) -> Result<(), String> {
    let provider = remote::find(&update.provider).ok_or("请重新选择服务商")?;
    let model = update.model.trim();
    if model.len() > 200 || update.base_url.len() > 500 {
        return Err("型号或接口地址过长".into());
    }
    if provider.id == remote::CUSTOM {
        let base_url = update.base_url.trim();
        // 地址会原样写进设置文件，先拒绝把 Key 写在地址里的填法。
        remote::endpoint(base_url)?;
        if !same_address(&saved.base_url, base_url) {
            // Key 只属于填写它时的那个地址，换了地址要重新填，避免发给别的服务。
            saved.keys.remove(provider.id);
        }
        saved.base_url = base_url.into();
    }
    let key = update.key.as_deref().map(str::trim).unwrap_or_default();
    if key.len() > MAX_KEY {
        return Err("API Key 过长，请重新复制".into());
    }
    if !key.is_empty() {
        let sealed = base64_encode(&seal(key.as_bytes())?);
        saved.keys.insert(provider.id.into(), sealed);
    }
    saved.provider = provider.id.into();
    saved.models.insert(provider.id.into(), model.into());
    saved.enabled = update.enabled;
    Ok(())
}

/// 写入新设置。图片不再发往原来的服务商时，正在进行的提取也要停止发送。
fn replace(dir: &Path, old: &Saved, new: &Saved) -> Result<View, String> {
    store(dir, new)?;
    let key = |saved: &Saved| saved.keys.get(&saved.provider).cloned();
    let moved = old.provider != new.provider
        || old.provider == remote::CUSTOM && !same_address(&old.base_url, &new.base_url)
        || key(old) != key(new);
    if old.enabled && (!new.enabled || moved) {
        super::stop_remote();
    }
    Ok(view_of(new))
}

pub fn save(dir: &Path, update: Update) -> Result<View, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let old = load(dir);
    let mut saved = old.clone();
    apply(&mut saved, &update)?;
    if saved.enabled {
        // 填写不完整时不能显示为已开启，否则要等到提取时才发现。
        remote::Client::new(&resolve(&saved)?)?;
    }
    replace(dir, &old, &saved)
}

/// 删除一家服务商的 Key。正在使用的就是这一家时，同时改回本机识别。
pub fn forget(dir: &Path, provider: &str) -> Result<View, String> {
    let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let old = load(dir);
    let mut saved = old.clone();
    saved.keys.remove(provider);
    saved.enabled &= saved.provider != provider;
    replace(dir, &old, &saved)
}

fn resolve(saved: &Saved) -> Result<Remote, String> {
    let provider = remote::find(&saved.provider).ok_or("请重新选择服务商")?;
    let key = match saved.keys.get(provider.id) {
        Some(sealed) => String::from_utf8(open(&base64_decode(sealed).ok_or(UNREADABLE)?)?)
            .map_err(|_| UNREADABLE)?,
        None => String::new(),
    };
    Ok(Remote {
        provider: provider.id.into(),
        model: model_of(saved, provider),
        base_url: saved.base_url.clone(),
        key,
        proxy: proxy::current_settings(),
    })
}

pub fn enabled(dir: &Path) -> bool {
    load(dir).enabled
}

/// 只在用户已开启时返回。未开启或没有设置时始终使用本机识别。
pub fn active(dir: &Path) -> Option<Result<Remote, String>> {
    let saved = load(dir);
    saved.enabled.then(|| resolve(&saved))
}

/// 按界面上填写的内容测试连接，不改动已保存的设置。
pub fn check(dir: &Path, update: &Update) -> Result<(), String> {
    remote::Client::new(&draft(dir, update)?)?.check()
}

fn draft(dir: &Path, update: &Update) -> Result<Remote, String> {
    let mut saved = load(dir);
    apply(&mut saved, update)?;
    resolve(&saved)
}

const UNREADABLE: &str = "已保存的 API Key 无法读取，请重新填写";

fn base64_decode(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() / 4 * 3);
    let (mut bits, mut count) = (0u32, 0);
    for byte in text.trim_end_matches('=').bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        };
        bits = bits << 6 | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
            bits &= (1 << count) - 1;
        }
    }
    Some(out)
}

fn seal(plain: &[u8]) -> Result<Vec<u8>, String> {
    crypt(plain, true).ok_or_else(|| "Windows 无法加密 API Key，未保存".into())
}

fn open(sealed: &[u8]) -> Result<Vec<u8>, String> {
    crypt(sealed, false).ok_or_else(|| UNREADABLE.into())
}

fn crypt(input: &[u8], protect: bool) -> Option<Vec<u8>> {
    use windows::Win32::{
        Foundation::{LocalFree, HLOCAL},
        Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        },
    };
    let source = CRYPT_INTEGER_BLOB {
        cbData: u32::try_from(input.len()).ok()?,
        pbData: input.as_ptr().cast_mut(),
    };
    let mut output = CRYPT_INTEGER_BLOB::default();
    let quiet = CRYPTPROTECT_UI_FORBIDDEN;
    // SAFETY: 输入只读且在调用期间有效。输出由系统分配，复制后清零并释放。
    unsafe {
        if protect {
            CryptProtectData(&source, None, None, None, None, quiet, &mut output)
        } else {
            CryptUnprotectData(&source, None, None, None, None, quiet, &mut output)
        }
        .ok()?;
        if output.pbData.is_null() {
            return None;
        }
        let bytes = std::slice::from_raw_parts_mut(output.pbData, output.cbData as usize);
        let result = bytes.to_vec();
        bytes.fill(0);
        let _ = LocalFree(Some(HLOCAL(output.pbData.cast())));
        Some(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> PathBuf {
        std::env::temp_dir().join(format!("biu-api-{:032x}", rand::random::<u128>()))
    }

    fn update(provider: &str, model: &str, key: Option<&str>, enabled: bool) -> Update {
        Update {
            enabled,
            provider: provider.into(),
            model: model.into(),
            base_url: String::new(),
            key: key.map(Into::into),
        }
    }

    #[test]
    fn keys_are_encrypted_on_disk_and_never_returned() {
        let dir = folder();
        let secret = "test-key-0123456789";
        let view = save(&dir, update("qwen", "", Some(secret), true)).unwrap();
        let shown = serde_json::to_string(&view).unwrap();
        let disk = std::fs::read_to_string(dir.join(FILE)).unwrap();
        for text in [&shown, &disk] {
            assert!(!text.contains(secret));
            assert!(!text.contains(&base64_encode(secret.as_bytes())));
        }
        assert!(shown.contains(r#""hasKey":true"#));
        let ready = active(&dir).unwrap().unwrap();
        assert_eq!(
            (ready.key.as_str(), ready.model.as_str()),
            (secret, "qwen3.8-flash")
        );
        // 换型号不需要重填 Key，换服务商不会误用别家的 Key。
        save(&dir, update("qwen", "qwen4-max", None, true)).unwrap();
        assert_eq!(active(&dir).unwrap().unwrap().key, secret);
        assert!(save(&dir, update("kimi", "", None, true)).is_err());
        assert_eq!(active(&dir).unwrap().unwrap().provider, "qwen");
        forget(&dir, "qwen").unwrap();
        assert!(active(&dir).is_none() && load(&dir).keys.is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn testing_or_deleting_another_provider_leaves_the_active_one_alone() {
        let dir = folder();
        save(&dir, update("kimi", "", Some("old"), false)).unwrap();
        save(&dir, update("qwen", "", Some("k"), true)).unwrap();
        let before = std::fs::read(dir.join(FILE)).unwrap();
        // 测试时用填写的内容，留空的 Key 沿用已保存的，都不写入文件。
        let tested = draft(&dir, &update("zhipu", "glm", Some("new"), true)).unwrap();
        assert_eq!((tested.key.as_str(), tested.model.as_str()), ("new", "glm"));
        assert_eq!(
            draft(&dir, &update("kimi", "", None, true)).unwrap().key,
            "old"
        );
        assert_eq!(std::fs::read(dir.join(FILE)).unwrap(), before);
        let view = forget(&dir, "kimi").unwrap();
        assert!(view.enabled && view.provider == "qwen");
        assert_eq!(load(&dir).keys.keys().collect::<Vec<_>>(), ["qwen"]);
        assert!(!forget(&dir, "qwen").unwrap().enabled);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_provider_that_is_no_longer_offered_counts_as_not_set() {
        let dir = folder();
        std::fs::create_dir_all(&dir).unwrap();
        let text =
            r#"{"enabled":true,"provider":"gone","keys":{"gone":"AAAA"},"models":{"gone":"m"}}"#;
        std::fs::write(dir.join(FILE), text).unwrap();
        assert!(!enabled(&dir) && active(&dir).is_none() && !view(&dir).enabled);
        save(&dir, update("qwen", "", Some("k"), true)).unwrap();
        let disk = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(!disk.contains("gone"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_custom_key_is_not_sent_to_another_address() {
        let dir = folder();
        let custom = |base: &str, key: Option<&str>| {
            let mut update = update(remote::CUSTOM, "vl", key, true);
            update.base_url = base.into();
            save(&dir, update)
        };
        custom("https://one.example.com", Some("k1")).unwrap();
        // 只多一个斜杠或写全路径，仍是同一个接口。
        custom("https://one.example.com/v1/", None).unwrap();
        assert_eq!(active(&dir).unwrap().unwrap().key, "k1");
        custom("https://two.example.com", None).unwrap();
        assert_eq!(active(&dir).unwrap().unwrap().key, "");
        assert!(custom("http://two.example.com", None).is_err());
        custom("http://localhost:11434", None).unwrap();
        // 没有开启时也不保存带 Key 的地址。
        let mut off = update(remote::CUSTOM, "vl", None, false);
        off.base_url = "https://one.example.com/v1?key=secret".into();
        assert!(save(&dir, off).is_err());
        let disk = std::fs::read_to_string(dir.join(FILE)).unwrap();
        assert!(!disk.contains("secret"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn missing_or_damaged_settings_mean_local_recognition() {
        let dir = folder();
        assert!(active(&dir).is_none());
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(FILE), b"{broken").unwrap();
        assert!(active(&dir).is_none());
        let text = r#"{"enabled":true,"provider":"kimi","keys":{"kimi":"AAAA"}}"#;
        std::fs::write(dir.join(FILE), text).unwrap();
        assert!(active(&dir).unwrap().is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
