//! 仅在 --biu-video-lyrics-worker 模式运行。进程只处理一个本地文件，结果经匿名管道返回。
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows::core::w;
use windows::Win32::System::LibraryLoader::{LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};

use super::{
    auto_region::{self, Selection},
    frames::{Contrast, Region, Sampler},
    lines,
    model::Model,
    ocr::Recognizer,
    pack, reader, voice,
};

pub(super) const ARG: &str = "--biu-video-lyrics-worker";
pub(super) const MAX_REQUEST: u64 = 128 * 1024;
pub(super) const MAX_REPLY: u64 = 8 * 1024 * 1024;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub(super) source_id: String,
    pub(super) job_id: u32,
    region: Region,
    contrast: Contrast,
    #[serde(default)]
    auto_region: bool,
    at_ms: Option<u64>,
    #[serde(default)]
    pub(super) enhanced: bool,
    #[serde(default)]
    simplify: bool,
}

#[derive(Deserialize, Serialize, Clone)]
pub struct Progress {
    time: u64,
    audio: bool,
}

#[derive(Deserialize, Serialize, Debug)]
struct Frame {
    time: u64,
    lines: Vec<String>,
    samples: u32,
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    frames: Vec<Frame>,
    cues: Vec<voice::VocalCue>,
    bands: Vec<u32>,
    duration: u64,
    ocr_calls: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_region: Option<Selection>,
}

#[derive(Deserialize, Serialize)]
pub(super) enum Reply {
    Progress(Progress),
    Finished(Result<Analysis, String>),
}

fn send(message: &Reply) -> Result<(), String> {
    let mut out = io::stdout().lock();
    let error = "与播放器的连接已断开";
    serde_json::to_writer(&mut out, message).map_err(|_| error)?;
    out.write_all(b"\n")
        .and_then(|_| out.flush())
        .map_err(|_| error.to_string())
}

fn load_decoder() -> Result<(), String> {
    // 显式只从系统目录加载延迟绑定的 DLL。句柄由这次短生命周期的子进程持有。
    for lib in [w!("mfplat.dll"), w!("mfreadwrite.dll")] {
        unsafe { LoadLibraryExW(lib, None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
            .map_err(|_| "Windows 缺少媒体功能包，无法读取视频。仍可使用视频字幕或导入文件。")?;
    }
    Ok(())
}

fn simplified(text: &str) -> String {
    use windows::Win32::Globalization::{LCMapStringEx, LCMAP_SIMPLIFIED_CHINESE};
    let src: Vec<u16> = text.encode_utf16().collect();
    if src.is_empty() {
        return String::new();
    }
    let mut out = vec![0u16; src.len() * 2];
    // 独立的输入输出缓冲，失败时保留原始字形。
    let n = unsafe {
        LCMapStringEx(
            w!("zh-CN"),
            LCMAP_SIMPLIFIED_CHINESE,
            &src,
            Some(&mut out),
            None,
            None,
            Default::default(),
        )
    };
    if n > 0 {
        String::from_utf16_lossy(&out[..n as usize])
    } else {
        text.into()
    }
}

enum Engine {
    System(Recognizer),
    Enhanced {
        model: Model,
        previous: Vec<image::GrayImage>,
    },
}

impl Engine {
    fn open(enhanced: bool, dir: Option<&Path>) -> Result<Self, String> {
        if !enhanced {
            return Ok(Self::System(Recognizer::new()?));
        }
        let dir = dir.ok_or("请先安装中文增强包")?;
        let _lease = pack::verified(dir)?;
        Ok(Self::Enhanced {
            model: Model::load(dir)?,
            previous: Vec::new(),
        })
    }

    fn read(
        &mut self,
        crop: &image::GrayImage,
        calls: &mut u32,
    ) -> Result<Option<Vec<String>>, String> {
        match self {
            Self::System(engine) => {
                *calls += 1;
                engine.read(crop).map(Some)
            }
            Self::Enhanced { model, previous } => {
                let current = lines::locate(crop);
                if lines::same_caption(previous, &current) {
                    return Ok(None);
                }
                let mut texts = Vec::new();
                for row in &current {
                    *calls += 1;
                    let (text, confidence) = model.recognize(row)?;
                    let text = text.trim();
                    if confidence >= 0.60 && text.chars().any(char::is_alphanumeric) {
                        texts.push(text.to_owned());
                    }
                }
                *previous = current;
                Ok(Some(texts))
            }
        }
    }
}

fn extract(path: &Path, settings: Options, model_dir: Option<&Path>) -> Result<Analysis, String> {
    load_decoder()?;
    let mut frames: Vec<Frame> = Vec::new();
    let mut sampler = Sampler::new(settings.region, settings.contrast)?;
    // 手动试读只处理指定画面。先完成探测并释放解码器，再加载可能占用较多内存的模型。
    let selected_region = if settings.auto_region && settings.at_ms.is_none() {
        auto_region::detect(path, settings.region)
    } else {
        None
    };
    if let Some(selected) = selected_region {
        sampler = Sampler::new(selected.region, selected.contrast)?;
    }
    let mut ocr_calls = 0;
    let mut text_bytes = 0;
    let mut last = Instant::now();
    let mut progress = |time, audio| {
        if time == 0 || last.elapsed() >= Duration::from_millis(125) {
            send(&Reply::Progress(Progress { time, audio }))?;
            last = Instant::now();
        }
        Ok::<_, String>(())
    };
    let duration = {
        let mut ocr = Engine::open(settings.enhanced, model_dir)?;
        reader::scan(path, settings.at_ms, |time, w, h, stride, plane| {
            progress(time, false)?;
            let mut lines = if let Some(crop) = sampler.sample(w, h, stride, plane)? {
                ocr.read(&crop, &mut ocr_calls)?
            } else {
                None
            };
            if settings.simplify {
                if let Some(rows) = &mut lines {
                    for text in rows {
                        *text = simplified(text)
                    }
                }
            }
            // 连续不变的字幕只传一次，同时保留采样数，供多帧投票使用。
            if let Some(prev) = frames.last_mut() {
                if lines.as_ref().is_none_or(|v| v == &prev.lines) {
                    prev.samples += 1;
                    return Ok(());
                }
            }
            let lines = lines.unwrap_or_default();
            text_bytes += lines.iter().map(String::len).sum::<usize>();
            if frames.len() >= 8000 || text_bytes > 1024 * 1024 || lines.len() > 64 {
                return Err("候选文字太多，请缩小选框，仅保留歌词区域".into());
            }
            frames.push(Frame {
                time,
                lines,
                samples: 1,
            });
            Ok(())
        })?
    };
    let mut audio = voice::Audio::default();
    if settings.at_ms.is_none() && frames.iter().any(|frame| !frame.lines.is_empty()) {
        progress(0, true)?;
        // 音频缺失或格式不支持时仍允许按画面时间校对。
        audio = voice::detect(path, duration, |ms| progress(ms, true)).unwrap_or_default();
    }
    Ok(Analysis {
        frames,
        cues: audio.cues,
        bands: audio.bands,
        duration,
        ocr_calls,
        selected_region,
    })
}

fn from_parent() -> Result<Analysis, String> {
    let mut input = String::new();
    io::stdin()
        .lock()
        .take(MAX_REQUEST)
        .read_line(&mut input)
        .map_err(|_| "无法读取识别参数")?;
    if !input.ends_with('\n') {
        return Err("缺少识别参数".into());
    }
    let (path, settings, model_dir): (PathBuf, Options, Option<PathBuf>) =
        serde_json::from_str(&input).map_err(|_| "无效的识别参数")?;
    if !super::local_video(&path) {
        return Err("仅支持本机磁盘上的视频".into());
    }
    extract(&path, settings, model_dir.as_deref())
}

pub fn run_worker_if_requested() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(ARG)) {
        return false;
    }
    let _ = send(&Reply::Finished(from_parent()));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn auto_region_is_opt_in_and_serializes_only_successful_selections() {
        let mut input = json!({
            "sourceId": "video", "jobId": 1, "contrast": "light",
            "region": { "x": 4, "y": 68, "width": 92, "height": 30 }
        });
        let manual: Options = serde_json::from_value(input.clone()).unwrap();
        assert!(!manual.auto_region);
        input["autoRegion"] = true.into();
        let auto: Options = serde_json::from_value(input).unwrap();
        assert!(auto.auto_region);

        let mut result: Analysis = serde_json::from_value(json!({
            "frames": [], "cues": [], "bands": [], "duration": 123, "ocrCalls": 0
        }))
        .unwrap();
        assert!(serde_json::to_value(&result)
            .unwrap()
            .get("selectedRegion")
            .is_none());
        result.selected_region = Some(Selection {
            region: auto.region,
            contrast: Contrast::Dark,
        });
        let serialized = serde_json::to_value(&result).unwrap();
        assert_eq!(serialized["selectedRegion"]["contrast"], "dark");
        assert_eq!(serialized["selectedRegion"]["region"]["width"], 92.0);
    }
}
