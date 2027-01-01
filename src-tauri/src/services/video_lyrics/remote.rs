//! 用户自己配置的看图模型。只发送裁好的字幕小图和固定的抄写说明，不发送视频、音频、歌名或账号信息。
//! 在识别子进程内调用，取消提取时进程结束，连接随之断开。

use std::ops::Range;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use image::{GrayImage, ImageEncoder};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::services::proxy::{self, ProxySettings};

const MAX_RESPONSE: u64 = 4 * 1024 * 1024;
const MAX_TEXT: usize = 200;
const TOO_SLOW: &str = "等待回复超时";
const BAD_KEY: &str = "API Key 无效或没有权限";
const STOPPED: &str = "看图模型的设置已更改";
/// 服务商说调用太频繁时最多再试几次。
const BUSY_RETRIES: u32 = 5;
/// 无法辨认的字用它占位，出现时保留本机读数。
const UNSURE: char = '□';
const PROMPT: &str = "下面是从同一段视频里截出的字幕小图，每张图前面有编号。请逐张照抄图里的字。\n\
要求：图上写什么就抄什么，不翻译、不解释、不改错别字、不补全、不按你记得的歌词改写；\
繁体、简体、日文假名、韩文、英文大小写、标点和字间空格都照图保留；\
看不清的单个字写 □；图里没有文字时返回空字符串。\n\
只输出 JSON，格式为 {\"lines\":[{\"id\":1,\"text\":\"图里的字\"}]}，每个编号都要有一项。";
/// 看图模型自己的读数和本机不同时，再请它对着放大的局部选一次。
const CHOICE_PROMPT: &str = "下面是从同一段视频里截出的字幕局部，每张图后面有两种抄写，只差一两个字。请看清图里的笔画，选出和图里写法一致的一种。\n\
要求：只看图，不管哪种读起来更通顺；图的左右边缘可能露出半个字，不用管；\
两种都和图不一致，或者看不清时填 0。\n\
只输出 JSON，格式为 {\"lines\":[{\"id\":1,\"pick\":1}]}，pick 是所选抄写的序号，每个编号都要有一项。";

/// 一处读法不同的字幕局部。
pub struct Question {
    pub image: GrayImage,
    pub options: [String; 2],
}

#[derive(Clone, Copy, PartialEq)]
enum Auth {
    Bearer,
    /// Claude 的 Messages 接口。
    Anthropic,
}

pub struct Provider {
    pub id: &'static str,
    pub name: &'static str,
    /// 首个是默认型号，选便宜、快的。都能看图。
    pub models: &'static [&'static str],
    /// 用户到这里创建自己的 Key。
    pub site: &'static str,
    url: &'static str,
    auth: Auth,
    limit: &'static str,
}

pub const CUSTOM: &str = "custom";

const fn provider(
    id: &'static str,
    name: &'static str,
    models: &'static [&'static str],
    site: &'static str,
    url: &'static str,
    limit: &'static str,
) -> Provider {
    Provider {
        id,
        name,
        models,
        site,
        url,
        auth: Auth::Bearer,
        limit,
    }
}

const NEW_LIMIT: &str = "max_completion_tokens";
const OLD_LIMIT: &str = "max_tokens";

pub const PROVIDERS: [Provider; 8] = [
    provider(
        "deepseek",
        "DeepSeek",
        &["deepseek-flash"],
        "https://platform.deepseek.com/api_keys",
        "https://api.deepseek.com/chat/completions",
        OLD_LIMIT,
    ),
    provider(
        "qwen",
        "千问（阿里云百炼）",
        &["qwen3.8-flash", "qwen3.7-plus", "qwen4-max"],
        "https://bailian.console.aliyun.com/",
        "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
        NEW_LIMIT,
    ),
    provider(
        "kimi",
        "Kimi",
        &["kimi-k3.2-flash", "kimi-k3.1-pro"],
        "https://platform.moonshot.cn/console/api-keys",
        "https://api.moonshot.cn/v1/chat/completions",
        NEW_LIMIT,
    ),
    provider(
        "zhipu",
        "智谱",
        &["glm-5.3-flash", "glm-5.3-flashx", "glm-5.4"],
        "https://open.bigmodel.cn/usercenter/apikeys",
        "https://open.bigmodel.cn/api/paas/v4/chat/completions",
        OLD_LIMIT,
    ),
    Provider {
        id: "claude",
        name: "Claude",
        models: &["claude-haiku-5-5", "claude-sonnet-5-6", "claude-opus-5-6"],
        site: "https://platform.claude.com/settings/keys",
        url: "https://api.anthropic.com/v1/messages",
        auth: Auth::Anthropic,
        limit: OLD_LIMIT,
    },
    provider(
        "openai",
        "OpenAI",
        &["gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-sol"],
        "https://platform.openai.com/api-keys",
        "https://api.openai.com/v1/chat/completions",
        NEW_LIMIT,
    ),
    provider(
        "gemini",
        "Gemini",
        &["gemini-3.8-flash", "gemini-3.5-flash-lite"],
        "https://aistudio.google.com/apikey",
        "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        OLD_LIMIT,
    ),
    provider(
        CUSTOM,
        "自定义接口（含 Ollama、LM Studio）",
        &[],
        "",
        "",
        OLD_LIMIT,
    ),
];

pub fn find(id: &str) -> Option<&'static Provider> {
    PROVIDERS.iter().find(|p| p.id == id)
}

/// 发给识别子进程的完整配置。经匿名管道传递，不出现在命令行、日志和返回结果里。
#[derive(Clone, Deserialize, Serialize)]
pub struct Remote {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub key: String,
    pub proxy: Option<ProxySettings>,
}

/// 识别结束后告诉界面这次用了谁、有没有失败。
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub name: String,
    /// 由看图模型读完的字幕张数。
    pub read: u32,
    pub total: u32,
    /// 服务商回报的输入和输出 token 数，包括没有采用的回复。没有回报时为 0。
    #[serde(default)]
    pub tokens: [u64; 2],
    /// 发出去的每张图都得到了答复。这时的 error 只说明有几处没能再核对，或者超出数量的没有发送。
    #[serde(default)]
    pub finished: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl Report {
    pub fn failed(error: String) -> Self {
        Self {
            name: "看图模型".into(),
            read: 0,
            total: 0,
            tokens: [0; 2],
            finished: false,
            error: Some(error),
        }
    }
}

fn is_loopback(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// 补全自定义地址。图片和 Key 只能经加密连接离开本机，明文 http 仅用于本机服务。
pub fn endpoint(base: &str) -> Result<(String, bool), String> {
    let base = base.trim();
    let url =
        tauri::Url::parse(base).map_err(|_| "接口地址不完整，应以 http:// 或 https:// 开头")?;
    let host = url.host_str().ok_or("接口地址缺少主机名")?;
    let local = is_loopback(host);
    match url.scheme() {
        "https" => {}
        "http" if local => {}
        "http" => return Err("非本机的接口必须使用 https:// 地址".into()),
        _ => return Err("接口地址应以 http:// 或 https:// 开头".into()),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("请把 Key 填在 Key 一栏，不要写进接口地址".into());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("接口地址不要带 ? 或 # 后面的内容".into());
    }
    let path = url.path().trim_end_matches('/');
    let path = if path.ends_with("/chat/completions") {
        path.to_owned()
    } else if path.is_empty() {
        "/v1/chat/completions".to_owned()
    } else {
        format!("{path}/chat/completions")
    };
    let mut url = url.clone();
    url.set_path(&path);
    Ok((url.to_string(), local))
}

enum Failure {
    /// 换一批或稍后重试也不会成功。
    Fatal(String),
    Retry(String, Option<Duration>),
    /// 调用太频繁。要等得久一些，并且不再同时发送几批。
    Busy(String, Option<Duration>),
    /// 型号不认识可选参数，去掉后再试。
    Rejected(String),
}

impl Failure {
    fn message(self) -> String {
        match self {
            Failure::Fatal(m)
            | Failure::Retry(m, _)
            | Failure::Busy(m, _)
            | Failure::Rejected(m) => m,
        }
    }
}

pub struct Client {
    agent: ureq::Agent,
    provider: &'static Provider,
    url: String,
    local: bool,
    /// 单次请求最多等待的时间。
    patience: Duration,
    model: String,
    key: String,
    spent: [AtomicU64; 2],
    /// 用户中途关闭或更换了看图模型，不再发送新的图片。
    stopped: Arc<AtomicBool>,
    /// 这个型号不认识可选参数。
    plain: AtomicBool,
    /// 服务商嫌调用太频繁之后，各批排队发送。
    busy: AtomicBool,
    turn: Mutex<()>,
}

impl Client {
    pub fn new(remote: &Remote) -> Result<Self, String> {
        let provider = find(&remote.provider).ok_or("请重新选择服务商")?;
        let (url, local) = if provider.id == CUSTOM {
            endpoint(&remote.base_url)?
        } else {
            (provider.url.to_owned(), false)
        };
        let model = remote.model.trim();
        if model.is_empty() || model.len() > 200 {
            return Err("请填写型号名称".into());
        }
        let key = remote.key.trim();
        if key.is_empty() && provider.id != CUSTOM {
            return Err("请先填写 API Key".into());
        }
        if !key.bytes().all(|b| (0x21..0x7f).contains(&b)) {
            return Err("API Key 里有空格或其他无效字符，请重新复制".into());
        }
        // 本机模型第一次调用要先载入，可能需要几分钟。
        let patience = Duration::from_secs(if local { 300 } else { 60 });
        let route = remote.proxy.as_ref().and_then(proxy::build_proxy);
        let mut config = ureq::Agent::config_builder()
            .tls_config(proxy::tls_config())
            // 不跟随跳转，避免把 Key 和图片带到别的地址。
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(10)));
        // 应用内没有设置代理时，和其他请求一样沿用系统环境变量里的代理。本机服务始终直连。
        if local || route.is_some() {
            config = config.proxy(route.filter(|_| !local));
        }
        let agent = config.build().into();
        Ok(Self {
            agent,
            provider,
            url,
            local,
            patience,
            model: model.to_owned(),
            key: key.to_owned(),
            spent: Default::default(),
            stopped: Default::default(),
            plain: Default::default(),
            busy: Default::default(),
            turn: Default::default(),
        })
    }

    /// 设为 true 后不再发送新的图片，已经读到的照常使用。
    pub fn stopper(&self) -> Arc<AtomicBool> {
        self.stopped.clone()
    }

    /// 到目前为止的输入和输出 token 数。
    pub fn tokens(&self) -> [u64; 2] {
        [0, 1].map(|i| self.spent[i].load(Ordering::Relaxed))
    }

    fn count(&self, reply: &Value) {
        let names = [
            ["prompt_tokens", "input_tokens"],
            ["completion_tokens", "output_tokens"],
        ];
        for (total, names) in self.spent.iter().zip(names) {
            let used = names
                .iter()
                .find_map(|name| reply.get("usage")?.get(name)?.as_u64());
            total.fetch_add(used.unwrap_or(0), Ordering::Relaxed);
        }
    }

    pub fn name(&self) -> &'static str {
        if self.provider.id == CUSTOM {
            "自定义接口"
        } else {
            self.provider.name
        }
    }

    /// 一张编号的图片，后面可以跟一段说明。
    fn exhibit(&self, n: usize, image: &str, note: Option<String>) -> Vec<Value> {
        let text = |text: String| json!({ "type": "text", "text": text });
        let image = if self.provider.auth == Auth::Anthropic {
            json!({ "type": "image", "source": { "type": "base64", "media_type": "image/png", "data": image } })
        } else {
            json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{image}") } })
        };
        let mut parts = vec![text(format!("编号 {n}")), image];
        parts.extend(note.map(text));
        parts
    }

    fn body(&self, prompt: &str, exhibits: &[Value], extras: bool) -> Value {
        let mut content = vec![json!({ "type": "text", "text": prompt })];
        content.extend_from_slice(exhibits);
        let mut body = Map::new();
        body.insert("model".into(), json!(self.model));
        body.insert(
            "messages".into(),
            json!([{ "role": "user", "content": content }]),
        );
        body.insert(self.provider.limit.into(), json!(8000));
        if self.provider.auth != Auth::Anthropic {
            body.insert("stream".into(), json!(false));
        }
        if extras {
            body.extend(self.quick());
        }
        Value::Object(body)
    }

    /// 照抄不需要长时间思考。各家关闭或调低思考的参数不同，不认识时服务商会返回 400，随后去掉重试。
    fn quick(&self) -> Map<String, Value> {
        let off = json!({ "thinking": { "type": "disabled" } });
        let low = json!({ "reasoning_effort": "low" });
        let value = match self.provider.id {
            // 默认的随机度会让同一张图每次读出不同的字，照抄时要关掉。
            "deepseek" => json!({ "thinking": { "type": "disabled" }, "temperature": 0 }),
            "qwen" => json!({ "enable_thinking": false }),
            "kimi" | "zhipu" | "gemini" => low,
            "openai" if self.model.contains("luna") || self.model.contains("terra") => {
                json!({ "reasoning_effort": "none" })
            }
            "openai" => low,
            "claude" if self.model.contains("haiku") => off,
            "claude" => json!({ "output_config": { "effort": "low" } }),
            _ => json!({}),
        };
        match value {
            Value::Object(map) => map,
            _ => Map::new(),
        }
    }

    fn send(&self, body: &Value, deadline: Instant) -> Result<Value, Failure> {
        if self.stopped.load(Ordering::Acquire) {
            return Err(Failure::Fatal(STOPPED.into()));
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(Failure::Fatal(TOO_SLOW.into()));
        }
        let mut request = self
            .agent
            .post(&self.url)
            .config()
            .timeout_global(Some(left.min(self.patience)))
            .build()
            .header("accept", "application/json");
        if !self.key.is_empty() {
            request = match self.provider.auth {
                Auth::Bearer => request.header("authorization", format!("Bearer {}", self.key)),
                Auth::Anthropic => request
                    .header("x-api-key", &self.key)
                    .header("anthropic-version", "2026-10-21"),
            };
        }
        let mut response = request.send_json(body).map_err(|error| {
            // 不带出底层错误，其中可能含有地址和代理信息。
            match error {
                ureq::Error::Timeout(_) => Failure::Retry(TOO_SLOW.into(), None),
                // 本机服务没有启动，重试也不会好。
                _ if self.local => Failure::Fatal("连接不上本机服务，请确认它已经启动".into()),
                _ => Failure::Retry("网络连接失败".into(), None),
            }
        })?;
        let status = response.status().as_u16();
        let wait = response
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok())
            .map(|s| Duration::from_secs(s.min(3600)));
        // 有的服务商先返回响应头，排队等到答案后才发送正文，超时多半发生在读取正文时。
        let value = response
            .body_mut()
            .with_config()
            .limit(MAX_RESPONSE)
            .read_to_vec()
            .map_err(|error| match error {
                ureq::Error::Timeout(_) => TOO_SLOW,
                _ => "回复内容不完整",
            })
            .and_then(|body| serde_json::from_slice::<Value>(&body).map_err(|_| "回复内容不完整"));
        if (200..300).contains(&status) {
            let reply = value.map_err(|error| Failure::Retry(error.into(), None))?;
            self.count(&reply);
            return Ok(reply);
        }
        let value = value.unwrap_or_default();
        let detail = self.explain(&value);
        let said = detail.as_deref().unwrap_or_default().to_lowercase();
        let says = |words: &[&str]| words.iter().any(|word| said.contains(word));
        let coded = |codes: &[&str]| {
            let places = [
                "/error/code",
                "/error/type",
                "/code",
                "/error/details/error_code",
            ];
            let mut found = places.iter().filter_map(|p| value.pointer(p)?.as_str());
            found.any(|code| codes.contains(&code))
        };
        // 余额用完时，OpenAI 和 Kimi 只在错误码里写明，说明文字和 Gemini 每分钟的限制一样。
        // 千问用 insufficient_quota 表示每分钟的用量超限，稍等就会恢复，欠费时另有错误码。
        let spent = coded(&["Arrearage"])
            || ["openai", "kimi"].contains(&self.provider.id)
                && coded(&["insufficient_quota", "exceeded_current_quota_error"]);
        let with = |text: &str| match &detail {
            Some(detail) => format!("{text}：{detail}"),
            None => text.to_owned(),
        };
        Err(match status {
            401 => Failure::Fatal(BAD_KEY.into()),
            // Key 没有填错时也会返回 403，例如所在地区不支持、免费额度用完或没有开通这个型号。
            403 => Failure::Fatal(with("服务商拒绝访问，请检查地区、额度和型号权限")),
            // Gemini 的 Key 填错时返回 400。
            400 if says(&["api key not valid", "invalid api key"]) => {
                Failure::Fatal(BAD_KEY.into())
            }
            402 => Failure::Fatal("账户余额不足".into()),
            404 => Failure::Fatal(with("找不到接口或型号")),
            400 if spent => Failure::Fatal("账户余额不足".into()),
            400 | 422 => Failure::Rejected(with("服务商拒绝了请求")),
            413 => Failure::Fatal("图片超过服务商的大小限制".into()),
            // 有的服务商余额不足时也返回 429，等多久都不会好。
            429 if spent || says(&["insufficient", "余额", "欠费"]) => {
                Failure::Fatal("账户余额不足".into())
            }
            429 if coded(&["enforced_spend_limit_reached"]) => {
                Failure::Fatal("已达到账户的每月消费上限".into())
            }
            429 => Failure::Busy("调用太频繁或额度已用完".into(), wait),
            300..=399 => Failure::Fatal("接口地址发生跳转，请填写最终地址".into()),
            500..=599 => {
                let wait = wait.map(|w| w.min(Duration::from_secs(10)));
                Failure::Retry("服务商暂时不可用".into(), wait)
            }
            _ => Failure::Fatal(format!("服务商返回错误 {status}")),
        })
    }

    /// 服务商的说明有助于排查型号填错等问题。有的会回显部分 Key，因此先遮掉。
    fn explain(&self, value: &Value) -> Option<String> {
        // 多数服务商返回一个对象，Gemini 外面多一层数组，LM Studio 的 error 直接是文字。
        let value = value.get(0).unwrap_or(value);
        let text = value
            .pointer("/error/message")
            .or_else(|| value.get("error").filter(|e| e.is_string()))
            .or_else(|| value.get("message"))?
            .as_str()?;
        let secret = |word: &&str| {
            word.contains("sk-")
                || word.contains("***")
                || (!self.key.is_empty() && word.contains(&self.key))
        };
        let words: Vec<_> = text.split_whitespace().filter(|w| !secret(w)).collect();
        let text = words.join(" ");
        let text: String = text.chars().filter(|c| !c.is_control()).take(120).collect();
        (!text.is_empty()).then_some(text)
    }

    fn ask<T>(
        &self,
        prompt: &str,
        exhibits: &[Value],
        parse: impl Fn(&str) -> Option<T>,
        deadline: Instant,
    ) -> Result<T, Failure> {
        let extras = !self.plain.load(Ordering::Acquire) && !self.quick().is_empty();
        let reply = match self.send(&self.body(prompt, exhibits, extras), deadline) {
            Err(Failure::Rejected(_)) if extras => {
                let reply = self.send(&self.body(prompt, exhibits, false), deadline)?;
                // 确实是可选参数的问题，后面各批不必再试。
                self.plain.store(true, Ordering::Release);
                reply
            }
            other => other?,
        };
        let text =
            reply_text(&reply).ok_or_else(|| Failure::Retry("服务商没有返回文字".into(), None))?;
        parse(&text).ok_or_else(|| Failure::Retry("回复不是约定的格式".into(), None))
    }

    fn ask_patiently<T>(
        &self,
        prompt: &str,
        exhibits: &[Value],
        parse: impl Fn(&str) -> Option<T>,
        deadline: Instant,
        attempts: u32,
    ) -> Result<T, Failure> {
        let (mut attempt, mut refused) = (0, 0);
        let mut turn = None;
        loop {
            if turn.is_none() && self.busy.load(Ordering::Acquire) {
                turn = Some(self.turn.lock().unwrap_or_else(|e| e.into_inner()));
            }
            let failure = match self.ask(prompt, exhibits, &parse, deadline) {
                Ok(answer) => return Ok(answer),
                Err(failure) => failure,
            };
            let wait = match &failure {
                Failure::Retry(_, wait) if attempt < attempts => {
                    attempt += 1;
                    wait.unwrap_or(Duration::from_millis(800) * attempt)
                }
                Failure::Busy(_, wait) if attempts > 0 && refused < BUSY_RETRIES => {
                    refused += 1;
                    self.busy.store(true, Ordering::Release);
                    // 每分钟的限额要等到下一分钟才恢复，几次加起来略多于一分钟。
                    wait.unwrap_or(Duration::from_secs(1 << refused))
                }
                _ => return Err(failure),
            };
            // 剩下的时间不够再等一次，直接说明原因。
            let until = Instant::now() + wait;
            if until >= deadline {
                return Err(failure);
            }
            // 等待期间用户可能关掉看图模型，不必等满。
            while let Some(left) = until.checked_duration_since(Instant::now()) {
                if self.stopped.load(Ordering::Acquire) {
                    return Err(Failure::Fatal(STOPPED.into()));
                }
                std::thread::sleep(left.min(Duration::from_millis(200)));
            }
        }
    }

    /// 分批提问。prepare 准备一张图和它的说明，parse 从回复里取出每张图的答案。失败的部分返回 None。
    /// 编号在 apart 两侧的图不放进同一批。
    fn batches<T: Clone + Send>(
        &self,
        prompt: &str,
        (total, apart): (usize, usize),
        patience: Duration,
        prepare: impl Fn(usize) -> Result<(String, Option<String>), String> + Sync,
        parse: impl Fn(&str, usize) -> Option<Items<T>> + Sync,
        progress: impl Fn(usize, usize) + Sync,
    ) -> (Vec<Option<T>>, Option<String>) {
        // 本机服务通常一次只处理一个请求，图片太多还会超出上下文。
        let (size, workers) = if self.local { (4, 1) } else { (10, 3) };
        let deadline = Instant::now() + patience;
        let batch = |range: Range<usize>| {
            range
                .clone()
                .step_by(size)
                .map(move |i| i..(i + size).min(range.end))
        };
        let queue: Vec<Range<usize>> = batch(0..apart).chain(batch(apart..total)).collect();
        let results = Mutex::new((vec![None; total], None::<String>));
        let next = AtomicUsize::new(0);
        let done = AtomicUsize::new(0);
        let misses = AtomicUsize::new(0);
        std::thread::scope(|scope| {
            for _ in 0..workers.min(queue.len()) {
                scope.spawn(|| loop {
                    let Some(range) = queue.get(next.fetch_add(1, Ordering::Relaxed)) else {
                        return;
                    };
                    if Instant::now() >= deadline {
                        return;
                    }
                    let answer = range
                        .clone()
                        .enumerate()
                        .map(|(n, i)| {
                            let (image, note) = prepare(i)?;
                            Ok(self.exhibit(n + 1, &image, note))
                        })
                        .collect::<Result<Vec<_>, String>>()
                        .map_err(Failure::Fatal)
                        .and_then(|exhibits| {
                            let parse = |text: &str| parse(text, range.len());
                            self.ask_patiently(prompt, &exhibits.concat(), parse, deadline, 2)
                        });
                    let mut state = results.lock().unwrap_or_else(|e| e.into_inner());
                    match answer {
                        Ok((lines, whole)) => {
                            if !whole {
                                state.1.get_or_insert("回复里漏了几张图".into());
                            }
                            for (slot, line) in state.0[range.clone()].iter_mut().zip(lines) {
                                *slot = line;
                            }
                        }
                        Err(failure) => {
                            // Key 错误、余额不足时其余批次也不会成功。单批被拒可能只是个别画面的问题，
                            // 继续发送其余批次，但反复失败时不再拖延。
                            let hopeless = matches!(failure, Failure::Fatal(_));
                            if hopeless || misses.fetch_add(1, Ordering::Relaxed) > 0 {
                                next.store(queue.len(), Ordering::Relaxed);
                            }
                            state.1.get_or_insert(failure.message());
                        }
                    }
                    drop(state);
                    let count = done.fetch_add(range.len(), Ordering::Relaxed) + range.len();
                    progress(count, total);
                });
            }
        });
        let (lines, mut error) = results.into_inner().unwrap_or_else(|e| e.into_inner());
        if error.is_none() && Instant::now() >= deadline && lines.iter().any(Option::is_none) {
            error = Some(TOO_SLOW.into());
        }
        (lines, error)
    }

    /// 逐张照抄。失败的部分返回 None，由调用方保留本机读数。
    pub fn read(
        &self,
        images: &[GrayImage],
        progress: impl Fn(usize, usize) + Sync,
    ) -> (Vec<Option<String>>, Option<String>) {
        let patience = Duration::from_secs(if self.local { 900 } else { 90 });
        let prepare = |i: usize| Ok((encode(&images[i], LEAST_HEIGHT)?, None));
        let total = images.len();
        self.batches(
            PROMPT,
            (total, total),
            patience,
            prepare,
            parse_lines,
            progress,
        )
    }

    /// 在两种抄写里选出和图一致的一种，返回它的序号。每处问两次，第二次交换先后，
    /// 两次选中同一种才算数，避免模型总是偏向排在前面的一种。有没问成的，一并返回原因。
    pub fn choose(&self, questions: &[Question]) -> (Vec<Option<usize>>, Option<String>) {
        let n = questions.len();
        let patience = Duration::from_secs(if self.local { 300 } else { 40 });
        let prepare = |i: usize| {
            let Question { image, options } = &questions[i % n];
            let order = if i < n { [0, 1] } else { [1, 0] };
            let [first, second] = order.map(|k| options[k].as_str());
            Ok((
                encode(image, CHOICE_HEIGHT)?,
                Some(format!("抄写 1：{first}\n抄写 2：{second}")),
            ))
        };
        let quiet = |_: usize, _: usize| {};
        let (picks, error) = self.batches(
            CHOICE_PROMPT,
            (n * 2, n),
            patience,
            prepare,
            parse_picks,
            quiet,
        );
        let settle = |i: usize| {
            let first = picks[i]?.checked_sub(1)?;
            let second = 2usize.checked_sub(picks[i + n]?)?;
            (first < 2 && first == second).then_some(first)
        };
        ((0..n).map(settle).collect(), error)
    }

    /// 用一张内置的数字图片确认 Key、型号和看图能力，不涉及用户的视频。
    pub fn check(&self) -> Result<(), String> {
        let exhibit = self.exhibit(1, &encode(&sample(), LEAST_HEIGHT)?, None);
        let parse = |text: &str| parse_lines(text, 1);
        let deadline = Instant::now() + self.patience;
        let lines = self
            .ask_patiently(PROMPT, &exhibit, parse, deadline, 0)
            .map_err(Failure::message)?;
        let text = lines.0.into_iter().next().flatten().unwrap_or_default();
        let digits: String = text.chars().filter(char::is_ascii_digit).collect();
        if digits == "742" {
            Ok(())
        } else {
            Err("已连接，但这个型号没有正确读出测试图片，请换一个能看图的型号".into())
        }
    }
}

/// 送去照抄的图至少这么高。
const LEAST_HEIGHT: u32 = 64;
/// 核对个别笔画时放得更大。
const CHOICE_HEIGHT: u32 = 160;

fn encode(image: &GrayImage, least: u32) -> Result<String, String> {
    // 部分服务商不接受宽或高不足 10 像素的图片，字太小也影响识别。
    let (w, h) = image.dimensions();
    let scaled;
    let image = if h < least && w > 0 && h > 0 {
        let k = least.div_ceil(h).min(4);
        scaled =
            image::imageops::resize(image, w * k, h * k, image::imageops::FilterType::Triangle);
        &scaled
    } else {
        image
    };
    let (w, h) = (image.width() + 24, image.height().max(16) + 24);
    let edge = image.as_raw().first().copied().unwrap_or(0);
    let mut canvas = GrayImage::from_pixel(w, h, image::Luma([edge]));
    image::imageops::replace(&mut canvas, image, 12, 12);
    let mut png = Vec::new();
    image::codecs::png::PngEncoder::new(&mut png)
        .write_image(canvas.as_raw(), w, h, image::ExtendedColorType::L8)
        .map_err(|_| "无法生成字幕图片")?;
    Ok(crate::services::webview_proxy::base64_encode(&png))
}

fn sample() -> GrayImage {
    const DIGITS: [[u8; 7]; 3] = [
        [
            0b11111, 0b00001, 0b00010, 0b00100, 0b01000, 0b01000, 0b01000,
        ],
        [
            0b00010, 0b00110, 0b01010, 0b10010, 0b11111, 0b00010, 0b00010,
        ],
        [
            0b01110, 0b10001, 0b00001, 0b00010, 0b00100, 0b01000, 0b11111,
        ],
    ];
    const K: u32 = 12;
    // 四周留一格黑边。补边时取左上角的颜色，笔画贴边会和补出来的边框连在一起。
    GrayImage::from_fn(19 * K, 9 * K, |x, y| {
        let (Some(col), Some(row)) = ((x / K).checked_sub(1), (y / K).checked_sub(1)) else {
            return image::Luma([0]);
        };
        let bit = col % 6;
        let digit = &DIGITS[(col / 6).min(2) as usize];
        let on = bit < 5 && digit.get(row as usize).copied().unwrap_or(0) >> (4 - bit) & 1 == 1;
        image::Luma([if on { 255 } else { 0 }])
    })
}

fn reply_text(reply: &Value) -> Option<String> {
    let content = reply
        .pointer("/choices/0/message/content")
        .or_else(|| reply.get("content"))?;
    let text = match content {
        Value::String(text) => text.clone(),
        Value::Array(parts) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) != Some("thinking"))
            .filter_map(|part| part.get("text")?.as_str())
            .collect(),
        _ => return None,
    };
    (!text.trim().is_empty()).then_some(text)
}

fn tidy(text: &str) -> Option<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    (text.chars().count() <= MAX_TEXT && !text.contains(UNSURE)).then_some(text)
}

/// 每张图的答案，看不清的为 None。后一项表示每张图是否都有答复。
type Items<T> = (Vec<Option<T>>, bool);

/// 模型常在 JSON 外面加说明或代码块标记。编号对不上的项一律丢弃，不按顺序猜。
fn parse_items<T: Clone>(
    text: &str,
    count: usize,
    read: impl Fn(&Value) -> Option<T>,
) -> Option<Items<T>> {
    // 有的自建服务把思考过程也放在正文里。
    let text = text.rsplit("</think>").next()?;
    let from = text.find('{')?;
    let to = text.rfind('}')?;
    let value: Value = serde_json::from_str(text.get(from..=to)?).ok()?;
    let mut items = vec![None; count];
    let mut seen = vec![false; count];
    for item in value.get("lines")?.as_array()? {
        let id = item.get("id").and_then(number);
        let Some(i) = id.and_then(|id| id.checked_sub(1)).filter(|&i| i < count) else {
            continue;
        };
        seen[i] = true;
        if let Some(answer) = read(item) {
            items[i] = Some(answer);
        }
    }
    Some((items, seen.iter().all(|&s| s)))
}

/// 有的模型把数字写成字符串。
fn number(value: &Value) -> Option<usize> {
    value
        .as_u64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .and_then(|n| usize::try_from(n).ok())
}

fn parse_lines(text: &str, count: usize) -> Option<Items<String>> {
    parse_items(text, count, |item| tidy(item.get("text")?.as_str()?))
}

fn parse_picks(text: &str, count: usize) -> Option<Items<usize>> {
    parse_items(text, count, |item| number(item.get("pick")?))
}

/// 看图模型的读数是否可以采用。模型偶尔会按记忆改写或把说明写进结果。
pub fn accepts(copy: &str, local: &str, weakest: f32) -> bool {
    let copy: Vec<char> = copy.chars().filter(|c| c.is_alphanumeric()).collect();
    let local: Vec<char> = local.chars().filter(|c| c.is_alphanumeric()).collect();
    // 本机没有读出字时无从比较，只按一行字幕的合理长度把关。
    let most = if local.is_empty() {
        40
    } else {
        local.len() * 2 + 6
    };
    if copy.is_empty() || copy.len() > most {
        return false;
    }
    // 本机每个字都很有把握时，两边至少应有一半相同。
    weakest < 0.8 || common(&copy, &local) * 2 >= copy.len().max(local.len())
}

fn common(a: &[char], b: &[char]) -> usize {
    let mut row = vec![0; b.len() + 1];
    for x in a {
        let mut corner = 0;
        for (j, y) in b.iter().enumerate() {
            let above = row[j + 1];
            row[j + 1] = if x == y {
                corner + 1
            } else {
                above.max(row[j])
            };
            corner = above;
        }
    }
    row[b.len()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc;

    struct Seen {
        head: String,
        body: Value,
    }

    /// 只在本机应答的模拟接口，按收到的先后顺序返回 answer 的结果。
    fn serve(
        answer: impl Fn(usize, &Value) -> (u16, &'static str, String) + Send + 'static,
    ) -> (String, mpsc::Receiver<Seen>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            for (n, stream) in listener.incoming().enumerate() {
                let mut stream = stream.unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let (mut head, mut length, mut chunked) = (String::new(), 0, false);
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) < 3 {
                        break;
                    }
                    let lower = line.to_lowercase();
                    if let Some(n) = lower.strip_prefix("content-length:") {
                        length = n.trim().parse().unwrap();
                    }
                    chunked |= lower.starts_with("transfer-encoding: chunked");
                    head.push_str(&line);
                }
                let mut body = Vec::new();
                if chunked {
                    loop {
                        let mut size = String::new();
                        reader.read_line(&mut size).unwrap();
                        let size = usize::from_str_radix(size.trim(), 16).unwrap();
                        let mut part = vec![0; size + 2];
                        reader.read_exact(&mut part).unwrap();
                        if size == 0 {
                            break;
                        }
                        body.extend_from_slice(&part[..size]);
                    }
                } else {
                    body.resize(length, 0);
                    reader.read_exact(&mut body).unwrap();
                }
                let body: Value = serde_json::from_slice(&body).unwrap();
                let (status, headers, text) = answer(n, &body);
                let _ = tx.send(Seen { head, body });
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\n{headers}content-length: {}\r\nconnection: close\r\n\r\n{text}",
                    text.len()
                );
            }
        });
        (base, rx)
    }

    fn remote(provider: &str, base: &str, key: &str) -> Remote {
        Remote {
            provider: provider.into(),
            model: "test-model".into(),
            base_url: base.into(),
            key: key.into(),
            proxy: None,
        }
    }

    /// 云端服务商的真实请求格式，只把地址换成模拟接口。
    fn cloud(provider: &str, base: &str, key: &str) -> Client {
        let mut client = Client::new(&remote(provider, "", key)).unwrap();
        client.url = base.to_owned();
        client
    }

    fn chat(text: &str) -> String {
        json!({ "choices": [{ "message": { "content": text } }] }).to_string()
    }

    fn count(body: &Value) -> usize {
        let parts = body.pointer("/messages/0/content").unwrap();
        let is_image = |p: &&Value| p["type"] == "image_url" || p["type"] == "image";
        parts.as_array().unwrap().iter().filter(is_image).count()
    }

    fn echo(body: &Value, text: &str) -> String {
        let lines: Vec<_> = (1..=count(body))
            .map(|id| json!({ "id": id, "text": text }))
            .collect();
        json!({ "lines": lines }).to_string()
    }

    fn pictures(n: usize) -> Vec<GrayImage> {
        vec![GrayImage::from_pixel(80, 30, image::Luma([9])); n]
    }

    #[test]
    fn images_and_keys_leave_the_machine_only_over_https() {
        let local = |base: &str| endpoint(base).unwrap();
        assert_eq!(
            local("http://localhost:11434"),
            ("http://localhost:11434/v1/chat/completions".into(), true)
        );
        assert_eq!(
            local(" http://127.0.0.1:1234/v1/ ").0,
            "http://127.0.0.1:1234/v1/chat/completions"
        );
        assert!(local("http://[::1]:8000/v1").1);
        assert_eq!(
            local("https://example.com/api/chat/completions"),
            ("https://example.com/api/chat/completions".into(), false)
        );
        for bad in [
            "http://example.com/v1",
            "http://192.168.1.8:11434",
            "http://localhost.example.com",
            "https://user:pass@example.com",
            "https://example.com/v1?key=1",
            "file:///C:/a",
            "localhost:11434",
            "",
        ] {
            assert!(endpoint(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn a_local_service_needs_no_key_and_receives_only_pictures_and_the_fixed_prompt() {
        let (base, seen) = serve(|_, body| (200, "", chat(&echo(body, "今天 有雨"))));
        let client = Client::new(&remote(CUSTOM, &base, "")).unwrap();
        let (lines, error) = client.read(&pictures(5), |_, _| {});
        assert_eq!(error, None);
        assert_eq!(lines, vec![Some("今天 有雨".to_owned()); 5]);
        let sent: Vec<_> = seen.try_iter().collect();
        // 本机模型每次少发几张，且不并行。
        assert_eq!(
            sent.iter().map(|s| count(&s.body)).collect::<Vec<_>>(),
            [4, 1]
        );
        assert!(!sent[0].head.to_lowercase().contains("authorization"));
        for part in sent[0].body["messages"][0]["content"].as_array().unwrap() {
            let text = part["text"].as_str().unwrap_or(PROMPT);
            assert!(text == PROMPT || text.starts_with("编号 "), "{text}");
        }
    }

    #[test]
    fn each_provider_gets_its_own_header_and_quick_reply_options() {
        for provider in PROVIDERS.iter().filter(|p| p.id != CUSTOM) {
            let (base, seen) = serve(|_, body| (200, "", chat(&echo(body, "字"))));
            let client = cloud(provider.id, &base, "test-key");
            assert_eq!(
                client.read(&pictures(1), |_, _| {}).1,
                None,
                "{}",
                provider.id
            );
            let Seen { head, body } = seen.recv().unwrap();
            let head = head.to_lowercase();
            let expected = match provider.id {
                "claude" => "x-api-key: test-key",
                _ => "authorization: bearer test-key",
            };
            assert!(head.contains(expected), "{}", provider.id);
            assert_eq!(head.contains("anthropic-version"), provider.id == "claude");
            assert_eq!(body[provider.limit], 8000);
            assert!(!client.quick().is_empty(), "{}", provider.id);
            assert!(provider.url.starts_with("https://") && provider.site.starts_with("https://"));
        }
    }

    #[test]
    fn a_disputed_letter_is_settled_only_when_both_orders_give_the_same_answer() {
        // 模拟一个认得「も」的模型；第二张图它总选排在前面的一种，第三张图它看不清。
        let (base, seen) = serve(|_, body| {
            let parts = body["messages"][0]["content"].as_array().unwrap();
            let notes = parts.iter().filter_map(|p| p["text"].as_str());
            let notes = notes.filter(|t| t.starts_with("抄写"));
            let lines: Vec<_> = notes
                .enumerate()
                .map(|(i, note)| {
                    let right = 1 + usize::from(!note.lines().next().unwrap().ends_with("も"));
                    let picks = [right.to_string(), "1".into(), "0".into()];
                    json!({ "id": i + 1, "pick": picks[i] })
                })
                .collect();
            (200, "", chat(&json!({ "lines": lines }).to_string()))
        });
        let client = cloud("deepseek", &base, "test-key");
        let question = || Question {
            image: GrayImage::from_pixel(80, 30, image::Luma([9])),
            options: ["空毛".into(), "空も".into()],
        };
        let questions = [question(), question(), question()];
        let picks = [Some(1), None, None];
        assert_eq!(client.choose(&questions), (picks.to_vec(), None));
        // 两种先后次序分在两次请求里，避免模型照着前一次回答。
        let sent: Vec<_> = seen.try_iter().collect();
        assert_eq!(
            sent.iter().map(|s| count(&s.body)).collect::<Vec<_>>(),
            [3, 3]
        );
        assert_eq!(client.choose(&[]), (Vec::new(), None));
        let (base, _seen) = serve(|_, _| (500, "retry-after: 0\r\n", String::new()));
        let broken = cloud("deepseek", &base, "test-key");
        let reason = Some("服务商暂时不可用".to_owned());
        assert_eq!(broken.choose(&questions), (vec![None; 3], reason));
    }

    #[test]
    fn claude_replies_are_read_without_the_thinking_part() {
        let reply = json!({ "content": [
            { "type": "thinking", "thinking": "", "text": "不要" },
            { "type": "text", "text": "```json\n{\"lines\":[{\"id\":\"1\",\"text\":\" 月\\n亮 \"}]}\n```" },
        ] });
        let text = reply_text(&reply).unwrap();
        assert_eq!(parse_lines(&text, 1).unwrap().0, [Some("月 亮".to_owned())]);
    }

    #[test]
    fn tokens_are_added_up_over_all_replies_including_unusable_ones() {
        let (base, _seen) = serve(|n, body| {
            let text = if n == 0 {
                "不是约定的格式".into()
            } else {
                echo(body, "字")
            };
            let mut reply: Value = serde_json::from_str(&chat(&text)).unwrap();
            reply["usage"] = json!({ "prompt_tokens": 300, "completion_tokens": 20 });
            (200, "", reply.to_string())
        });
        let client = cloud("deepseek", &base, "test-key");
        assert_eq!(client.read(&pictures(1), |_, _| {}).1, None);
        assert_eq!(client.tokens(), [600, 40]);
        client.count(&json!({ "usage": { "input_tokens": 5, "output_tokens": 1 } }));
        client.count(&json!({ "choices": [] }));
        assert_eq!(client.tokens(), [605, 41]);
    }

    #[test]
    fn bad_keys_and_empty_balances_stop_at_once_without_leaking_the_key() {
        for (status, expected) in [
            (401, "API Key 无效或没有权限"),
            (402, "账户余额不足"),
            (302, "接口地址发生跳转，请填写最终地址"),
        ] {
            let (base, seen) = serve(move |_, _| {
                let text = json!({ "error": { "message": "bad key secret-1234" } });
                (
                    status,
                    "location: http://127.0.0.1:9/\r\n",
                    text.to_string(),
                )
            });
            let client = cloud("deepseek", &base, "secret-1234");
            let (lines, error) = client.read(&pictures(60), |_, _| {});
            assert_eq!(error.as_deref(), Some(expected));
            assert!(lines.iter().all(Option::is_none));
            assert!(seen.try_iter().count() <= 3, "六批只应发出首轮并行的三批");
        }
        let (base, _seen) = serve(|_, _| {
            let text = json!({ "error": { "message": "no model for secret-1234 or sk-ab***yz" } });
            (404, "", text.to_string())
        });
        let error = cloud("openai", &base, "secret-1234").check().unwrap_err();
        assert_eq!(error, "找不到接口或型号：no model for or");
    }

    #[test]
    fn reasons_are_understood_in_the_shapes_providers_use() {
        let gemini = r#"[{"error":{"code":400,"message":"API key not valid. Please pass a valid API key."}}]"#;
        let openai = r#"{"error":{"message":"You exceeded your current quota","code":"insufficient_quota"}}"#;
        let region = r#"{"error":{"message":"Country not supported, test-key"}}"#;
        let studio = r#"{"error":"model has no vision support"}"#;
        let overdue =
            r#"{"error":{"code":"Arrearage","type":"Arrearage","message":"Access denied."}}"#;
        let capped = r#"{"type":"error","error":{"type":"rate_limit_error","message":"Limit reached",
            "details":{"error_code":"enforced_spend_limit_reached"}}}"#;
        for (provider, status, text, expected) in [
            ("qwen", 400, overdue, "账户余额不足"),
            ("claude", 429, capped, "已达到账户的每月消费上限"),
            ("gemini", 400, gemini, BAD_KEY),
            ("openai", 429, openai, "账户余额不足"),
            ("qwen", 429, openai, "调用太频繁或额度已用完"),
            (
                "gemini",
                403,
                region,
                "服务商拒绝访问，请检查地区、额度和型号权限：Country not supported,",
            ),
            (
                "gemini",
                404,
                studio,
                "找不到接口或型号：model has no vision support",
            ),
        ] {
            let (base, seen) = serve(move |_, _| (status, "", text.to_owned()));
            let error = cloud(provider, &base, "test-key").check().unwrap_err();
            assert_eq!(error, expected);
            assert_eq!(seen.try_iter().count(), 1);
        }
    }

    #[test]
    fn a_service_that_allows_one_request_at_a_time_still_reads_everything() {
        // 同时到达的第二、第三个请求都被拒绝，之后只要一次一个就能成功。
        let (base, seen) = serve(|n, body| match n {
            1 | 2 => (429, "retry-after: 0\r\n", "{}".into()),
            _ => (200, "", chat(&echo(body, "字"))),
        });
        let client = cloud("kimi", &base, "k");
        let (lines, error) = client.read(&pictures(60), |_, _| {});
        assert_eq!((lines.iter().flatten().count(), error), (60, None));
        assert_eq!(seen.try_iter().count(), 8);
        assert!(client.busy.load(Ordering::Relaxed));
    }

    #[test]
    fn waiting_past_the_time_limit_keeps_the_real_reason() {
        let (base, _seen) = serve(|_, _| (429, "retry-after: 9\r\n", "{}".into()));
        let client = cloud("kimi", &base, "k");
        let started = Instant::now();
        let deadline = started + Duration::from_secs(2);
        let result = client.ask_patiently(PROMPT, &[], |_| Some(()), deadline, 2);
        assert_eq!(result.unwrap_err().message(), "调用太频繁或额度已用完");
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn nothing_more_is_sent_after_the_settings_change() {
        let (base, seen) = serve(|_, body| (200, "", chat(&echo(body, "字"))));
        let client = Client::new(&remote(CUSTOM, &base, "")).unwrap();
        let stop = client.stopper();
        let (lines, error) = client.read(&pictures(20), |_, _| stop.store(true, Ordering::Release));
        assert_eq!(lines.iter().flatten().count(), 4);
        assert_eq!(error.as_deref(), Some(STOPPED));
        assert_eq!(seen.try_iter().count(), 1);
    }

    #[test]
    fn options_a_model_rejects_are_dropped_once() {
        let (base, seen) = serve(|_, body| {
            if body.get("enable_thinking").is_some() {
                (400, "", json!({ "message": "unknown field" }).to_string())
            } else {
                (200, "", chat(&echo(body, "字")))
            }
        });
        let client = cloud("qwen", &base, "k");
        assert_eq!(
            client.read(&pictures(1), |_, _| {}).0,
            [Some("字".to_owned())]
        );
        assert_eq!(seen.try_iter().count(), 2);
        // 漏答的图不能算作读过了。
        let (base, _) = serve(|_, _| (200, "", chat(r#"{"lines":[{"id":1,"text":"字"}]}"#)));
        let (lines, error) = cloud("gemini", &base, "k").read(&pictures(2), |_, _| {});
        assert_eq!(lines, [Some("字".to_owned()), None]);
        assert_eq!(error.as_deref(), Some("回复里漏了几张图"));
        // 确认过一次之后，后面的各批不再带上这些参数。
        assert!(client.read(&pictures(60), |_, _| {}).1.is_none());
        assert_eq!(seen.try_iter().count(), 6);
    }

    #[test]
    fn busy_services_are_retried_and_partial_results_are_kept() {
        let (base, seen) = serve(|n, body| match n {
            0 => (429, "retry-after: 0\r\n", "{}".into()),
            1 => (503, "retry-after: 0\r\n", "<html>".into()),
            _ => (200, "", chat(&echo(body, "字"))),
        });
        let client = cloud("kimi", &base, "k");
        let (lines, error) = client.read(&pictures(1), |_, _| {});
        assert_eq!((lines[0].as_deref(), error), (Some("字"), None));
        assert_eq!(seen.try_iter().count(), 3);

        // 第一批读完，之后一直失败：保留读完的部分，并说明原因。
        let (base, _seen) = serve(|n, body| match n {
            0 => (200, "", chat(&echo(body, "字"))),
            _ => (500, "retry-after: 0\r\n", String::new()),
        });
        let client = Client::new(&remote(CUSTOM, &base, "")).unwrap();
        let (lines, error) = client.read(&pictures(20), |_, _| {});
        assert_eq!(lines.iter().flatten().count(), 4);
        assert_eq!(error.as_deref(), Some("服务商暂时不可用"));
    }

    #[test]
    fn one_rejected_batch_does_not_stop_the_others() {
        let (base, _seen) = serve(|n, body| match n {
            1 => (400, "", json!({ "message": "content" }).to_string()),
            _ => (200, "", chat(&echo(body, "字"))),
        });
        let client = Client::new(&remote(CUSTOM, &base, "")).unwrap();
        let (lines, error) = client.read(&pictures(12), |_, _| {});
        assert_eq!(lines.iter().flatten().count(), 8);
        assert_eq!(error.as_deref(), Some("服务商拒绝了请求：content"));
    }

    #[test]
    fn a_silent_service_times_out() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let mut client = Client::new(&remote(CUSTOM, &base, "")).unwrap();
        client.patience = Duration::from_millis(200);
        let started = Instant::now();
        assert_eq!(client.check().unwrap_err(), TOO_SLOW);
        assert!(started.elapsed() < Duration::from_secs(5));
        // 先返回响应头、迟迟没有正文，同样是超时。
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        client.url = format!("http://{}", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 50\r\n\r\n");
            std::thread::sleep(Duration::from_millis(600));
        });
        assert_eq!(client.check().unwrap_err(), TOO_SLOW);
        server.join().unwrap();
    }

    #[test]
    fn the_test_picture_has_a_dark_border_around_its_digits() {
        let image = sample();
        let (w, h) = image.dimensions();
        let edge = |x: u32, y: u32| x < 12 || y < 12 || x >= w - 12 || y >= h - 12;
        let lit = |on_edge: bool| {
            let bright = image.enumerate_pixels().filter(|(_, _, p)| p[0] > 0);
            bright.filter(|(x, y, _)| edge(*x, *y) == on_edge).count()
        };
        assert_eq!(lit(true), 0);
        assert!(lit(false) > 4000);
    }

    #[test]
    fn the_connection_test_checks_that_the_model_can_see() {
        let (base, _seen) = serve(|_, body| (200, "", chat(&echo(body, "742"))));
        assert_eq!(
            Client::new(&remote(CUSTOM, &base, "")).unwrap().check(),
            Ok(())
        );
        let (base, _seen) = serve(|_, body| (200, "", chat(&echo(body, "一张图片"))));
        let blind = Client::new(&remote(CUSTOM, &base, "")).unwrap().check();
        assert!(blind.unwrap_err().contains("能看图"));
    }

    #[test]
    fn answers_are_matched_by_number_and_unsure_ones_are_dropped() {
        let text =
            r#"好的 {"lines":[{"id":3,"text":"丙"},{"id":1,"text":"甲□"},{"id":9,"text":"多余"}]}"#;
        assert_eq!(
            parse_lines(text, 3).unwrap().0,
            [None, None, Some("丙".to_owned())]
        );
        let thought = r#"<think>要输出 {"lines":[]}</think>{"lines":[{"id":1,"text":"甲"}]}"#;
        assert_eq!(parse_lines(thought, 1).unwrap().0, [Some("甲".to_owned())]);
        assert_eq!(parse_lines("抱歉，我不能", 1), None);
        assert_eq!(parse_lines(r#"{"text":"甲"}"#, 1), None);
        assert_eq!(tidy(&"长".repeat(201)), None);
    }

    #[test]
    fn rewritten_answers_do_not_replace_confident_local_readings() {
        // 本机很有把握，模型却给出另一句：按记忆改写。
        assert!(!accepts("我们一起去看海", "这个冬天很安静", 0.95));
        assert!(accepts("这个冬天很安静", "这个冬天彳艮安静", 0.95));
        // 本机没有把握时以模型为准，但不接受长篇说明和空白。
        assert!(accepts("ムーンライト", "厶一", 0.4));
        assert!(!accepts("这张图片里写着一句关于月光的歌词", "月光", 0.4));
        assert!(!accepts("…", "月光", 0.4));
        assert!(accepts("달빛 아래에서", "", 0.0));
        assert!(!accepts(&"说明".repeat(30), "", 0.0));
    }
}
