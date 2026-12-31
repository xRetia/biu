use std::fs;
use std::io::{ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use lindera::analysis::tokenizer::Tokenizer;
use lindera::dictionary::load_fs_dictionary;
use lindera::mode::Mode;
use lindera::segmenter::Segmenter;
use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter};

const DICT_URL: &str =
    "https://github.com/lindera/lindera/releases/download/v7.4.2/lindera-ipadic-7.4.2.zip";
const DICT_SHA256: &str = "351e03fb1b03381e61c44166dfb1b6b496c016a69d8c261b2cfe19d3a30b6446";
const DICT_REQUIRED_FILES: [&str; 9] = [
    "metadata.json",
    "char_def.bin",
    "dict.trie",
    "dict.vals",
    "dict.valsidx",
    "dict.words",
    "dict.wordsidx",
    "matrix.mtx",
    "unk.bin",
];
const DETAIL_READING: usize = 7;

static DICT_DIR: OnceLock<PathBuf> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();
static TOKENIZER: Mutex<Option<Tokenizer>> = Mutex::new(None);
static INSTALL_LOCK: Mutex<()> = Mutex::new(());
static DICT_USE_LOCK: Mutex<()> = Mutex::new(());
static PHASE: Mutex<Phase> = Mutex::new(Phase::Idle);
static LAST_USED: Mutex<Option<Instant>> = Mutex::new(None);

const DEFAULT_IDLE_RELEASE_SECS: u64 = 300;
const IDLE_CHECK_INTERVAL_SECS: u64 = 15;

fn idle_release_secs() -> u64 {
    std::env::var("BIU_FURIGANA_IDLE_SECS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(DEFAULT_IDLE_RELEASE_SECS)
}

fn mark_used() {
    *lock(&LAST_USED) = Some(Instant::now());
}

fn release_tokenizer() {
    let released = {
        let mut guard = lock(&TOKENIZER);
        guard.take().is_some()
    };
    *lock(&LAST_USED) = None;
    if released {
        crate::backend_log!("INFO", "[furigana] dictionary released");
    }
}

/// 释放已加载的词典以回收内存，下次注音时按需重新加载。
pub fn release() {
    let _use_guard = lock(&DICT_USE_LOCK);
    release_tokenizer();
}

/// 停用已加载词典并删除下载的词典目录，下次注音时按需重新下载。
/// 不广播状态：已持有内存结果的界面继续显示，下次实际注音时由转换流程触发重新下载。
pub fn clear_cache() -> Result<(), String> {
    let _use_guard = lock(&DICT_USE_LOCK);
    let _guard = lock(&INSTALL_LOCK);
    release_tokenizer();
    let result = match dict_root() {
        Ok(root) => match fs::remove_dir_all(root) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("删除假名词典失败: {:?}", error)),
        },
        Err(error) => Err(error),
    };
    *lock(&PHASE) = Phase::Idle;
    result
}

fn release_if_idle() {
    let idle = idle_release_secs();
    if idle == 0 {
        return;
    }
    let reached = match *lock(&LAST_USED) {
        Some(last) => last.elapsed() >= Duration::from_secs(idle),
        None => false,
    };
    if reached && tokenizer_ready() {
        let _use_guard = lock(&DICT_USE_LOCK);
        release_tokenizer();
    }
}

enum Phase {
    Idle,
    Downloading,
    Failed(String),
}

#[derive(Clone, Serialize)]
pub struct FuriganaStatus {
    pub status: String,
    pub error: Option<String>,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

pub fn init(dict_dir: PathBuf, app: AppHandle) {
    let _ = DICT_DIR.set(dict_dir);
    let _ = APP.set(app);
    std::thread::spawn(|| loop {
        std::thread::sleep(Duration::from_secs(IDLE_CHECK_INTERVAL_SECS));
        release_if_idle();
    });
}

fn emit_status(status: &str, error: Option<String>) {
    if let Some(app) = APP.get() {
        let _ = app.emit(
            "furigana-dict-status",
            FuriganaStatus {
                status: String::from(status),
                error,
            },
        );
    }
}

fn tokenizer_ready() -> bool {
    lock(&TOKENIZER).is_some()
}

fn dict_files_ready() -> bool {
    match dict_path() {
        Ok(path) => dictionary_complete(&path),
        Err(_) => false,
    }
}

pub fn status() -> FuriganaStatus {
    if tokenizer_ready() {
        return FuriganaStatus {
            status: String::from("ready"),
            error: None,
        };
    }
    let phase = lock(&PHASE);
    match &*phase {
        Phase::Downloading => FuriganaStatus {
            status: String::from("downloading"),
            error: None,
        },
        Phase::Failed(error) => FuriganaStatus {
            status: String::from("failed"),
            error: Some(error.clone()),
        },
        Phase::Idle => FuriganaStatus {
            status: String::from(if dict_files_ready() { "ready" } else { "missing" }),
            error: None,
        },
    }
}

/// 后台准备词典（供命令调用，不阻塞 invoke 响应）。
pub fn prepare() {
    if tokenizer_ready() {
        return;
    }
    if dict_files_ready() {
        std::thread::spawn(|| {
            let _ = prepare_sync(true);
        });
        return;
    }

    let started = {
        let mut phase = lock(&PHASE);
        if matches!(&*phase, Phase::Downloading) {
            false
        } else {
            *phase = Phase::Downloading;
            true
        }
    };
    if !started {
        return;
    }
    emit_status("downloading", None);
    std::thread::spawn(|| {
        let _guard = lock(&INSTALL_LOCK);
        let result = if tokenizer_ready() {
            Ok(())
        } else {
            install_dictionary().and_then(|_| load_tokenizer_into_state())
        };
        match &result {
            Ok(()) => {
                *lock(&PHASE) = Phase::Idle;
            }
            Err(error) => {
                *lock(&PHASE) = Phase::Failed(error.clone());
            }
        }
        match &result {
            Ok(()) => emit_status("ready", None),
            Err(error) => emit_status("failed", Some(error.clone())),
        }
    });
}

fn prepare_sync(force: bool) -> Result<(), String> {
    if tokenizer_ready() {
        return Ok(());
    }
    if dict_files_ready() {
        let _guard = lock(&INSTALL_LOCK);
        if tokenizer_ready() {
            return Ok(());
        }
        // 获取锁期间词典可能被清理，锁内重新判断是加载还是安装。
        let result = if dict_files_ready() {
            load_tokenizer_into_state()
        } else {
            install_dictionary().and_then(|_| load_tokenizer_into_state())
        };
        match &result {
            Ok(()) => *lock(&PHASE) = Phase::Idle,
            Err(error) => *lock(&PHASE) = Phase::Failed(error.clone()),
        }
        return result;
    }

    let started = {
        let mut phase = lock(&PHASE);
        if matches!(&*phase, Phase::Downloading) {
            false
        } else {
            if !force {
                if let Phase::Failed(error) = &*phase {
                    return Err(error.clone());
                }
            }
            *phase = Phase::Downloading;
            true
        }
    };
    if started {
        emit_status("downloading", None);
    }

    let _guard = lock(&INSTALL_LOCK);
    if tokenizer_ready() {
        return Ok(());
    }
    if !started {
        let phase = lock(&PHASE);
        if let Phase::Failed(error) = &*phase {
            return Err(error.clone());
        }
    }

    let result = if dict_files_ready() {
        load_tokenizer_into_state()
    } else {
        install_dictionary().and_then(|_| load_tokenizer_into_state())
    };
    match &result {
        Ok(()) => *lock(&PHASE) = Phase::Idle,
        Err(error) => *lock(&PHASE) = Phase::Failed(error.clone()),
    }
    if started {
        match &result {
            Ok(()) => emit_status("ready", None),
            Err(error) => emit_status("failed", Some(error.clone())),
        }
    }
    result
}

fn dict_root() -> Result<&'static PathBuf, String> {
    DICT_DIR
        .get()
        .ok_or_else(|| String::from("注音词典目录未初始化"))
}

fn dict_path() -> Result<PathBuf, String> {
    Ok(dict_root()?.join("lindera-ipadic"))
}

fn dictionary_complete(path: &Path) -> bool {
    DICT_REQUIRED_FILES
        .iter()
        .all(|name| path.join(name).is_file())
}

fn download_to(url: &str, path: &Path) -> Result<(), String> {
    let tls_config = ureq::tls::TlsConfig::builder()
        .root_certs(ureq::tls::RootCerts::PlatformVerifier)
        .build();
    let mut builder = ureq::Agent::config_builder()
        .tls_config(tls_config)
        .timeout_connect(Some(Duration::from_secs(20)))
        .timeout_recv_body(Some(Duration::from_secs(180)));
    if let Some(proxy) = crate::services::proxy::current() {
        builder = builder.proxy(Some(proxy));
    }
    let agent: ureq::Agent = builder.build().into();
    let mut response = agent
        .get(url)
        .call()
        .map_err(|error| format!("下载注音词典失败: {:?}", error))?;
    let status = response.status().as_u16();
    if status >= 400 {
        return Err(format!("下载注音词典失败: HTTP {}", status));
    }
    let mut reader = response.body_mut().as_reader();
    let mut file = fs::File::create(path).map_err(|error| format!("创建词典临时文件失败: {:?}", error))?;
    std::io::copy(&mut reader, &mut file)
        .map_err(|error| format!("下载注音词典失败: {:?}", error))?;
    Ok(())
}

fn verify_sha256(path: &Path) -> Result<(), String> {
    let mut file =
        fs::File::open(path).map_err(|error| format!("打开词典压缩包失败: {:?}", error))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|error| format!("读取词典压缩包失败: {:?}", error))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    let digest = hasher.finalize();
    let actual: String = digest.iter().map(|byte| format!("{:02x}", byte)).collect();
    if !actual.eq_ignore_ascii_case(DICT_SHA256) {
        return Err(format!("注音词典校验失败: {}", actual));
    }
    Ok(())
}

fn extract_zip(zip_path: &Path, target: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|error| format!("打开词典压缩包失败: {:?}", error))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("解析词典压缩包失败: {:?}", error))?;
    let mut extracted = false;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取词典条目失败: {:?}", error))?;
        let name = entry
            .name()
            .map_err(|error| format!("读取词典条目名失败: {:?}", error))?
            .replace('\\', "/");
        let Some(rest) = name.strip_prefix("lindera-ipadic/") else {
            continue;
        };
        if rest.is_empty() || rest.contains("..") || rest.contains('/') {
            continue;
        }
        if entry.is_dir() {
            continue;
        }
        let out_path = target.join(rest);
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|error| format!("创建词典目录失败: {:?}", error))?;
        }
        let mut out = fs::File::create(&out_path)
            .map_err(|error| format!("写入词典文件失败: {:?}", error))?;
        std::io::copy(&mut entry, &mut out)
            .map_err(|error| format!("解压词典文件失败: {:?}", error))?;
        extracted = true;
    }
    if !extracted {
        return Err(String::from("词典压缩包内容为空"));
    }
    Ok(())
}

fn install_dictionary() -> Result<PathBuf, String> {
    let root = dict_root()?;
    let final_dir = root.join("lindera-ipadic");
    if dictionary_complete(&final_dir) {
        return Ok(final_dir);
    }

    fs::create_dir_all(root).map_err(|error| format!("创建词典目录失败: {:?}", error))?;
    let url = std::env::var("BIU_FURIGANA_DICT_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .unwrap_or_else(|| String::from(DICT_URL));
    let zip_path = root.join("lindera-ipadic-7.4.2.zip.download");
    let _ = fs::remove_file(&zip_path);

    if url.starts_with("http://") || url.starts_with("https://") {
        download_to(&url, &zip_path)?;
    } else {
        fs::copy(&url, &zip_path).map_err(|error| format!("复制词典压缩包失败: {:?}", error))?;
    }

    if let Err(error) = verify_sha256(&zip_path) {
        let _ = fs::remove_file(&zip_path);
        return Err(error);
    }

    let temp_dir = root.join(format!(".extract-{}", std::process::id()));
    let _ = fs::remove_dir_all(&temp_dir);
    if let Err(error) = extract_zip(&zip_path, &temp_dir) {
        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&zip_path);
        return Err(error);
    }

    let staged = temp_dir.clone();
    if !dictionary_complete(&staged) {
        let _ = fs::remove_dir_all(&temp_dir);
        let _ = fs::remove_file(&zip_path);
        return Err(String::from("词典压缩包缺少必要文件"));
    }

    let _ = fs::remove_dir_all(&final_dir);
    fs::rename(&staged, &final_dir).map_err(|error| format!("安装词典失败: {:?}", error))?;
    let _ = fs::remove_dir_all(&temp_dir);
    let _ = fs::remove_file(&zip_path);
    Ok(final_dir)
}

fn load_tokenizer() -> Result<Tokenizer, String> {
    let path = dict_path()?;
    let dictionary =
        load_fs_dictionary(&path).map_err(|error| format!("加载日语词典失败: {:?}", error))?;
    let segmenter = Segmenter::new(Mode::Normal, dictionary, None).keep_whitespace(true);
    Ok(Tokenizer::new(segmenter))
}

fn load_tokenizer_into_state() -> Result<(), String> {
    let tokenizer = load_tokenizer()?;
    *lock(&TOKENIZER) = Some(tokenizer);
    mark_used();
    Ok(())
}

#[derive(Clone)]
struct AnalyzedToken {
    surface: String,
    pos: String,
    reading: String,
}

enum Part {
    Literal(char),
    Group,
}

fn is_hiragana(ch: char) -> bool {
    ('\u{3040}'..='\u{309f}').contains(&ch)
}

fn is_katakana(ch: char) -> bool {
    ('\u{30a0}'..='\u{30ff}').contains(&ch)
}

fn is_kana(ch: char) -> bool {
    is_hiragana(ch) || is_katakana(ch)
}

fn is_kanji(ch: char) -> bool {
    ('\u{4e00}'..='\u{9fcf}').contains(&ch)
        || ('\u{f900}'..='\u{faff}').contains(&ch)
        || ('\u{3400}'..='\u{4dbf}').contains(&ch)
}

fn has_japanese(text: &str) -> bool {
    text.chars().any(|ch| is_kana(ch) || is_kanji(ch))
}

fn has_hiragana(text: &str) -> bool {
    text.chars().any(is_hiragana)
}

fn all_kana(text: &str) -> bool {
    !text.is_empty() && text.chars().all(is_kana)
}

fn to_raw_hiragana(text: &str) -> String {
    text.chars()
        .map(|ch| {
            if ch > '\u{30a0}' && ch < '\u{30f7}' {
                char::from_u32(ch as u32 + 0x3041 - 0x30a1).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect()
}

fn to_raw_katakana(text: &str) -> String {
    text.chars()
        .map(|ch| {
            if ch > '\u{3040}' && ch < '\u{3097}' {
                char::from_u32(ch as u32 + 0x30a1 - 0x3041).unwrap_or(ch)
            } else {
                ch
            }
        })
        .collect()
}

fn get_str_type(text: &str) -> u8 {
    let mut has_kanji_char = false;
    let mut has_kana_char = false;
    for ch in text.chars() {
        if is_kanji(ch) {
            has_kanji_char = true;
        } else if is_hiragana(ch) || is_katakana(ch) {
            has_kana_char = true;
        }
    }
    if has_kanji_char && has_kana_char {
        1
    } else if has_kanji_char {
        0
    } else if has_kana_char {
        2
    } else {
        3
    }
}

fn patch_tokens(tokens: &mut Vec<AnalyzedToken>) {
    for token in tokens.iter_mut() {
        if has_japanese(&token.surface) {
            if token.reading.is_empty() {
                if all_kana(&token.surface) {
                    token.reading = to_raw_katakana(&token.surface);
                } else {
                    token.reading = token.surface.clone();
                }
            } else if has_hiragana(&token.reading) {
                token.reading = to_raw_katakana(&token.reading);
            }
        } else {
            token.reading = token.surface.clone();
        }
    }

    // 未知词读音等于表层形（非假名）时，按 kuroshiro 的 strType 逻辑逐字拆分输出，
    // 避免把汉字包成 <ruby>…<rt>原文</rt></ruby> 这种无效注音
    let mut expanded: Vec<AnalyzedToken> = Vec::new();
    for token in tokens.iter() {
        let is_unknown_surface_reading =
            !token.reading.is_empty() && token.reading == token.surface && !all_kana(&token.surface);
        if is_unknown_surface_reading && token.surface.chars().count() > 1 {
            for ch in token.surface.chars() {
                expanded.push(AnalyzedToken {
                    surface: ch.to_string(),
                    pos: token.pos.clone(),
                    reading: ch.to_string(),
                });
            }
        } else {
            expanded.push(token.clone());
        }
    }
    tokens.clear();
    tokens.extend(expanded);

    let mut index = 0;
    while index < tokens.len() {
        if tokens[index].pos == "助動詞"
            && (tokens[index].surface == "う" || tokens[index].surface == "ウ")
            && index > 0
            && tokens[index - 1].pos == "動詞"
        {
            let previous = &mut tokens[index - 1];
            previous.surface.push('う');
            previous.reading.push('ウ');
            tokens.remove(index);
            continue;
        }
        index += 1;
    }

    let mut index = 0;
    while index < tokens.len() {
        let is_verb_or_adj = tokens[index].pos == "動詞" || tokens[index].pos == "形容詞";
        let surface_len = tokens[index].surface.chars().count();
        let ends_with_small_tsu = tokens[index]
            .surface
            .chars()
            .last()
            .map(|ch| ch == 'っ' || ch == 'ッ')
            .unwrap_or(false);
        if is_verb_or_adj && surface_len > 1 && ends_with_small_tsu && index + 1 < tokens.len() {
            let next_surface = tokens[index + 1].surface.clone();
            let next_reading = tokens[index + 1].reading.clone();
            let current = &mut tokens[index];
            current.surface.push_str(&next_surface);
            current.reading.push_str(&next_reading);
            tokens.remove(index + 1);
            if index > 0 {
                index -= 1;
            }
            continue;
        }
        index += 1;
    }
}

fn match_pattern(parts: &[Part], text: &str) -> Option<Vec<String>> {
    fn rec(parts: &[Part], chars: &[char], out: &mut Vec<String>) -> bool {
        match parts.first() {
            None => chars.is_empty(),
            Some(Part::Literal(expected)) => {
                if chars.first() == Some(expected) {
                    rec(&parts[1..], &chars[1..], out)
                } else {
                    false
                }
            }
            Some(Part::Group) => {
                if chars.is_empty() {
                    return false;
                }
                for take in (1..=chars.len()).rev() {
                    let matched: String = chars[..take].iter().collect();
                    out.push(matched);
                    if rec(&parts[1..], &chars[take..], out) {
                        return true;
                    }
                    out.pop();
                }
                false
            }
        }
    }

    let chars: Vec<char> = text.chars().collect();
    let mut matches = Vec::new();
    if rec(parts, &chars, &mut matches) {
        Some(matches)
    } else {
        None
    }
}

fn escape_html(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

fn convert_tokens(tokens: &mut Vec<AnalyzedToken>) -> String {
    patch_tokens(tokens);

    let mut notations: Vec<(String, u8, String)> = Vec::new();
    for token in tokens.iter() {
        let str_type = get_str_type(&token.surface);
        match str_type {
            0 => notations.push((
                token.surface.clone(),
                1,
                to_raw_hiragana(&token.reading),
            )),
            1 => {
                let mut subs: Vec<String> = Vec::new();
                let mut is_last_kanji = false;
                for ch in token.surface.chars() {
                    if is_kanji(ch) {
                        if is_last_kanji {
                            if let Some(last) = subs.last_mut() {
                                last.push(ch);
                            }
                        } else {
                            is_last_kanji = true;
                            subs.push(ch.to_string());
                        }
                    } else {
                        is_last_kanji = false;
                        subs.push(ch.to_string());
                    }
                }

                let mut parts: Vec<Part> = Vec::new();
                for sub in &subs {
                    let first = sub.chars().next().unwrap_or('\0');
                    if is_kanji(first) {
                        parts.push(Part::Group);
                    } else {
                        for ch in sub.chars() {
                            let literal = if is_katakana(ch) {
                                to_raw_hiragana(&ch.to_string())
                                    .chars()
                                    .next()
                                    .unwrap_or(ch)
                            } else {
                                ch
                            };
                            parts.push(Part::Literal(literal));
                        }
                    }
                }

                let reading_hiragana = to_raw_hiragana(&token.reading);
                if let Some(matches) = match_pattern(&parts, &reading_hiragana) {
                    let mut pick = 0;
                    for sub in &subs {
                        let first = sub.chars().next().unwrap_or('\0');
                        if is_kanji(first) {
                            let reading = matches.get(pick).cloned().unwrap_or_default();
                            pick += 1;
                            notations.push((sub.clone(), 1, reading));
                        } else {
                            notations.push((sub.clone(), 2, to_raw_hiragana(sub)));
                        }
                    }
                } else {
                    notations.push((token.surface.clone(), 1, reading_hiragana));
                }
            }
            2 => {
                for ch in token.surface.chars() {
                    notations.push((ch.to_string(), 2, ch.to_string()));
                }
            }
            _ => {
                for ch in token.surface.chars() {
                    notations.push((ch.to_string(), 3, ch.to_string()));
                }
            }
        }
    }

    let mut result = String::new();
    for (surface, kind, reading) in notations {
        let surface = escape_html(&surface);
        if kind == 1 {
            result.push_str("<ruby>");
            result.push_str(&surface);
            result.push_str("<rp>(</rp><rt>");
            result.push_str(&escape_html(&reading));
            result.push_str("</rt><rp>)</rp></ruby>");
        } else {
            result.push_str(&surface);
        }
    }
    result
}

fn convert(text: &str) -> Result<String, String> {
    let _use_guard = lock(&DICT_USE_LOCK);
    prepare_sync(false)?;

    let mut tokens: Vec<AnalyzedToken> = {
        let mut guard = lock(&TOKENIZER);
        let tokenizer = guard
            .as_mut()
            .ok_or_else(|| String::from("注音词典未加载"))?;
        let mut raw_tokens = tokenizer
            .tokenize(text)
            .map_err(|error| format!("分词失败: {:?}", error))?;
        let mut tokens: Vec<AnalyzedToken> = Vec::new();
        for token in raw_tokens.iter_mut() {
            let details = token.details();
            let pos = details.first().copied().unwrap_or("*").to_string();
            let reading = details
                .get(DETAIL_READING)
                .copied()
                .unwrap_or("")
                .to_string();
            let reading = if reading.is_empty() || reading == "*" || reading == "UNK" {
                String::new()
            } else {
                reading
            };
            tokens.push(AnalyzedToken {
                surface: token.surface.to_string(),
                pos,
                reading,
            });
        }
        tokens
    };
    mark_used();

    Ok(convert_tokens(&mut tokens))
}

pub fn add_furigana(text: &str) -> String {
    let trimmed = text.trim();
    if trimmed.is_empty() || !has_japanese(trimmed) {
        return escape_html(text);
    }
    match convert(trimmed) {
        Ok(converted) if !converted.is_empty() => converted,
        Err(error) => {
            crate::backend_log!("WARN", "[furigana] {}", error);
            escape_html(text)
        }
        _ => escape_html(text),
    }
}

#[cfg(test)]
mod tests {
    use super::{convert_tokens, escape_html, AnalyzedToken};

    #[test]
    fn escapes_markup_for_html_output() {
        assert_eq!(
            escape_html("あ<img src=x onerror='x'>&"),
            "あ&lt;img src=x onerror=&#39;x&#39;&gt;&amp;"
        );
    }

    #[test]
    fn convert_tokens_does_not_emit_executable_html_from_lyrics() {
        let mut tokens = vec![
            AnalyzedToken {
                surface: "心".to_string(),
                pos: "名詞".to_string(),
                reading: "ココロ".to_string(),
            },
            AnalyzedToken {
                surface: "<img src=x onerror=alert(1)>".to_string(),
                pos: "助詞".to_string(),
                reading: "".to_string(),
            },
        ];
        let html = convert_tokens(&mut tokens);
        assert!(html.contains("<ruby>心"));
        assert!(!html.contains("<img"));
        assert!(html.contains("&lt;img src=x onerror=alert(1)&gt;"));
    }
}
