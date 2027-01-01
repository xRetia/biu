//! 仅在 --biu-video-lyrics-worker 模式运行。进程只处理一个本地文件，结果经匿名管道返回。
use std::io::{self, BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use windows::core::w;
use windows::Win32::System::LibraryLoader::{LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};

use super::{
    auto_region::{self, Place, Selection},
    captions::{Caption, Tracker},
    frames::{self, Contrast, Region, Sampler},
    lines::Layout,
    ocr::Recognizer,
    reader,
    remote::{Client, Remote, Report},
    transcript::{simplified, Transcript, Verse},
    upright, voice,
};

pub(super) const ARG: &str = "--biu-video-lyrics-worker";
pub(super) const MAX_REQUEST: u64 = 128 * 1024;
pub(super) const MAX_REPLY: u64 = 8 * 1024 * 1024;
/// 已开启的看图模型。设置损坏时带上原因，识别照常在本机进行。
pub(super) type RemoteChoice = Result<Option<Remote>, String>;
/// 时段之间的最小间隔。
const SPAN_GAP_MS: u64 = 1000;
const TOO_MANY: &str = "候选文字太多，请缩小选框，仅保留歌词区域";

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Options {
    pub(super) source_id: String,
    pub(super) job_id: u32,
    region: Region,
    contrast: Contrast,
    #[serde(default)]
    auto_region: bool,
    /// 选区里是竖排字幕。
    #[serde(default)]
    vertical: bool,
    at_ms: Option<u64>,
    #[serde(default)]
    pub(super) enhanced: bool,
    #[serde(default)]
    simplify: bool,
    /// 用户已配置并开启看图模型时，用它照抄字幕小图。
    #[serde(default)]
    remote: bool,
    /// 只读这几个时段，用来核对已有歌词的时间。空表示读完整个视频。
    #[serde(default)]
    spans: Vec<(u64, u64)>,
}

impl Options {
    /// 试读和系统文字识别没有整理好的字幕小图，只用本机识别。
    pub fn wants_remote(&self) -> bool {
        self.remote && self.enhanced && self.at_ms.is_none() && self.spans.is_empty()
    }

    fn check_spans(&self) -> Result<(), String> {
        let ordered = self.spans.windows(2).all(|w| w[1].0 > w[0].1 + SPAN_GAP_MS);
        let sized = self.spans.iter().all(|s| s.0 < s.1);
        if self.spans.len() <= 8 && ordered && sized {
            Ok(())
        } else {
            Err("无效的识别时段".into())
        }
    }

    fn span_at(&self, time: u64) -> usize {
        self.spans.partition_point(|s| s.1 <= time)
    }

    fn polish(&self, verse: &mut Verse) {
        if self.simplify {
            for text in &mut verse.lines {
                *text = simplified(text);
            }
        }
    }
}

#[derive(Deserialize, Serialize, Clone)]
pub struct Progress {
    time: u64,
    audio: bool,
    /// 刚读完的一屏字幕，只供提前显示。全片核对后的结果以 Analysis 为准。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    draft: Option<Verse>,
    /// 看图模型已处理和总共的字幕张数。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote: Option<(usize, usize)>,
}

#[derive(Deserialize, Serialize, Debug)]
struct Frame {
    time: u64,
    lines: Vec<String>,
    samples: u32,
    /// 与 lines 对应的可信度。系统文字识别不提供，为空。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    scores: Vec<f32>,
}

#[derive(Deserialize, Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Analysis {
    frames: Vec<Frame>,
    cues: Vec<voice::VocalCue>,
    bands: Vec<u32>,
    duration: u64,
    ocr_calls: u32,
    /// 每段画面的起止已逐帧核对，不是固定间隔的取样时刻。
    #[serde(default)]
    exact: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    selected_region: Option<Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remote: Option<Report>,
}

#[derive(Deserialize, Serialize)]
pub(super) enum Reply {
    Progress(Progress),
    /// 画面已经读完，请主进程给出此刻的看图模型设置。
    AskRemote,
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

/// 向主进程要此刻的看图模型设置。之后主进程再发来内容或者连接断开，都表示不要继续发送图片。
fn ask_parent() -> Result<Option<Client>, String> {
    let error = "无法读取看图模型设置";
    send(&Reply::AskRemote)?;
    let mut line = String::new();
    io::stdin()
        .lock()
        .take(MAX_REQUEST)
        .read_line(&mut line)
        .map_err(|_| error)?;
    let choice: RemoteChoice = serde_json::from_str(&line).map_err(|_| error)?;
    let Some(client) = choice?.as_ref().map(Client::new).transpose()? else {
        return Ok(None);
    };
    let stop = client.stopper();
    std::thread::spawn(move || {
        let _ = io::stdin().lock().take(MAX_REQUEST).read_line(&mut line);
        stop.store(true, Ordering::Release);
    });
    Ok(Some(client))
}

fn load_decoder() -> Result<(), String> {
    // 显式只从系统目录加载延迟绑定的 DLL。句柄由这次短生命周期的子进程持有。
    for lib in [w!("mfplat.dll"), w!("mfreadwrite.dll")] {
        unsafe { LoadLibraryExW(lib, None, LOAD_LIBRARY_SEARCH_SYSTEM32) }
            .map_err(|_| "Windows 缺少媒体功能包，无法读取视频。仍可使用视频字幕或导入文件。")?;
    }
    Ok(())
}

// 播放器没有显示识别进程的窗口，Windows 会把它当作后台任务降到最低频率，
// 同一段视频的耗时可以相差十几倍。这里只声明不需要降频，优先级不变。
fn run_at_normal_speed() {
    use windows::Win32::System::Threading::*;
    let state = PROCESS_POWER_THROTTLING_STATE {
        Version: PROCESS_POWER_THROTTLING_CURRENT_VERSION,
        ControlMask: PROCESS_POWER_THROTTLING_EXECUTION_SPEED,
        StateMask: 0,
    };
    // SAFETY: 只设置当前进程，结构与长度一致。旧系统不支持时保持默认行为。
    unsafe {
        let _ = SetProcessInformation(
            GetCurrentProcess(),
            ProcessPowerThrottling,
            std::ptr::from_ref(&state).cast(),
            std::mem::size_of_val(&state) as u32,
        );
    }
}

struct Ticker(Mutex<Instant>);

impl Ticker {
    fn send(&self, time: u64, audio: bool) -> Result<(), String> {
        let mut last = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if time == 0 || last.elapsed() >= Duration::from_millis(125) {
            *last = Instant::now();
            send(&Reply::Progress(Progress {
                time,
                audio,
                draft: None,
                remote: None,
            }))?;
        }
        Ok(())
    }
}

struct Scan {
    frames: Vec<Frame>,
    duration: u64,
    ocr_calls: u32,
    remote: Option<Report>,
}

// 系统文字识别没有逐字候选，仍按固定间隔取样，由界面按多次读数投票。
fn scan_with_system(path: &Path, settings: &Options, ticker: &Ticker) -> Result<Scan, String> {
    let mut frames: Vec<Frame> = Vec::new();
    let mut sampler = Sampler::new(settings.region, settings.contrast)?;
    let engine = Recognizer::new()?;
    let mut ocr_calls = 0;
    let mut text_bytes = 0;
    let visit = |time, w, h, stride, plane: &[u8]| {
        ticker.send(time, false)?;
        let lines = match sampler.sample(w, h, stride, plane)? {
            Some(crop) => {
                ocr_calls += 1;
                Some(engine.read(&crop)?)
            }
            None => None,
        };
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
            return Err(TOO_MANY.into());
        }
        frames.push(Frame {
            time,
            lines,
            samples: 1,
            scores: Vec::new(),
        });
        Ok(())
    };
    let duration = reader::scan(path, settings.at_ms, &[], reader::GRID_MS, visit)?;
    Ok(Scan {
        frames,
        duration,
        ocr_calls,
        remote: None,
    })
}

// 解码线程逐帧跟踪字幕，识别线程只处理已经结束的整屏字幕。两边都只有一条线程，
// 队列很短，识别跟不上时解码会等待，不会堆积画面。
fn scan_with_model(
    path: &Path,
    settings: &Options,
    rows: Vec<Place>,
    model_dir: Option<&Path>,
    remote: bool,
    ticker: &Ticker,
) -> Result<Scan, String> {
    let (queue, inbox) = std::sync::mpsc::sync_channel::<Caption>(4);
    let live = settings.at_ms.is_none();
    // 视频中途读取失败时结果会作废，不能再把字幕图片发给付费接口。
    let intact = &AtomicBool::new(true);
    let read = move || {
        let mut transcript = Transcript::open(model_dir, remote)?;
        for caption in inbox {
            let Some(mut verse) = transcript.add(caption)? else {
                continue;
            };
            if live {
                settings.polish(&mut verse);
                send(&Reply::Progress(Progress {
                    time: verse.start,
                    audio: false,
                    draft: Some(verse),
                    remote: None,
                }))?;
            }
        }
        let calls = transcript.calls;
        let wanted = remote && intact.load(Ordering::Acquire);
        let client = if wanted { ask_parent() } else { Ok(None) };
        let ready = client.as_ref().ok().and_then(Option::as_ref);
        let (verses, report) = transcript.finish(ready, |done, total| {
            // 界面关闭后管道会断开，主进程随即结束本进程，这里不必再处理。
            let _ = send(&Reply::Progress(Progress {
                time: 0,
                audio: false,
                draft: None,
                remote: Some((done, total)),
            }));
        });
        // 设置有误时退回本机识别，并把原因带回界面。
        let report = client.map_or_else(|error| Some(Report::failed(error)), |_| report);
        Ok::<_, String>((verses, report, calls))
    };
    std::thread::scope(|scope| {
        let reading = scope.spawn(read);
        // 竖排时选区先转置成一行，转置后的画面就是整个选区。
        let level = !settings.vertical;
        let whole = Region {
            x: 0.0,
            y: 0.0,
            width: 100.0,
            height: 100.0,
        };
        let area = if level { settings.region } else { whole };
        let layout = if level {
            Layout::Centred
        } else {
            Layout::Column
        };
        let follow = || Tracker::new(area, settings.contrast, rows.clone(), layout);
        let hand_over = |caption: Caption| {
            let caption = if level {
                caption
            } else {
                upright::upright(caption)
            };
            queue.send(caption)
        };
        let mut turned = Vec::new();
        let mut tracker = follow();
        let stopped = "字幕识别已停止";
        let mut last = 0;
        let mut part = 0;
        let scanned = reader::scan(
            path,
            settings.at_ms,
            &settings.spans,
            reader::FRAME_MS,
            |time, w, h, stride, plane| {
                ticker.send(time, false)?;
                // 按时段序号判断，帧间隔很长的视频不会被误当成跳转。
                let now = settings.span_at(time);
                if now != std::mem::replace(&mut part, now) {
                    // 跳到了下一个时段，两边的画面不能当成同一句。
                    if let Some(caption) = tracker.finish(last) {
                        hand_over(caption).map_err(|_| stopped.to_string())?;
                    }
                    tracker = follow();
                }
                last = time;
                let closed = if level {
                    tracker.frame(time, (w, h), stride, plane, w)?
                } else {
                    let region = settings.region;
                    let size = frames::transpose(region, w, h, stride, plane, &mut turned)?;
                    tracker.frame(time, size, size.0 as usize, &turned, w)?
                };
                match closed {
                    Some(caption) => hand_over(caption).map_err(|_| stopped.to_string()),
                    None => Ok(()),
                }
            },
        );
        if let Ok(duration) = &scanned {
            // 试读只有一个画面，按一次常规取样计算时长。
            let end = if !settings.spans.is_empty() {
                last
            } else if live {
                (*duration).max(last)
            } else {
                last + reader::GRID_MS
            };
            if let Some(caption) = tracker.finish(end) {
                let _ = hand_over(caption);
            }
        }
        intact.store(scanned.is_ok(), Ordering::Release);
        drop(queue);
        let read = reading
            .join()
            .map_err(|_| "字幕识别意外中止".to_string())
            .and_then(|r| r);
        // 识别线程先失败时，解码只会报告队列已关闭，应当返回真正的原因。
        let (mut verses, remote, ocr_calls) = match (&scanned, read) {
            (Err(e), Ok(_)) => return Err(e.clone()),
            (Err(e), Err(_)) if e != stopped => return Err(e.clone()),
            (_, read) => read?,
        };
        verses.iter_mut().for_each(|v| settings.polish(v));
        Ok(Scan {
            frames: timeline(verses),
            duration: scanned?,
            ocr_calls,
            remote,
        })
    })
}

// 字幕之间没有文字的时段用空行表示，界面据此得到每句的结束时间。
fn timeline(verses: Vec<Verse>) -> Vec<Frame> {
    let samples = |from: u64, to: u64| (to.saturating_sub(from) / reader::GRID_MS).max(2) as u32;
    let mut frames: Vec<Frame> = Vec::with_capacity(verses.len() * 2);
    let mut end = 0;
    for verse in verses {
        if !frames.is_empty() && verse.start > end {
            frames.push(Frame {
                time: end,
                lines: Vec::new(),
                samples: samples(end, verse.start),
                scores: Vec::new(),
            });
        }
        end = verse.end;
        frames.push(Frame {
            time: verse.start,
            samples: samples(verse.start, verse.end),
            lines: verse.lines,
            scores: verse.scores,
        });
    }
    if !frames.is_empty() {
        frames.push(Frame {
            time: end,
            lines: Vec::new(),
            samples: 2,
            scores: Vec::new(),
        });
    }
    frames
}

fn extract(
    path: &Path,
    mut settings: Options,
    model_dir: Option<&Path>,
    remote: bool,
) -> Result<Analysis, String> {
    settings.check_spans()?;
    load_decoder()?;
    // 手动试读只处理指定画面。先完成探测并释放解码器，再加载可能占用较多内存的模型。
    let selected_region = if settings.auto_region && settings.at_ms.is_none() {
        auto_region::detect(path, settings.region, settings.enhanced)
    } else {
        None
    };
    if let Some(selected) = &selected_region {
        settings.region = selected.region;
        settings.contrast = selected.contrast;
        settings.vertical = selected.vertical;
    }
    settings.region.check()?;
    let ticker = Ticker(Mutex::new(Instant::now()));
    let scan = if settings.enhanced {
        let rows = selected_region
            .iter()
            .flat_map(|s| s.rows)
            .flatten()
            .collect();
        scan_with_model(path, &settings, rows, model_dir, remote, &ticker)?
    } else {
        scan_with_system(path, &settings, &ticker)?
    };
    let mut audio = voice::Audio::default();
    if settings.at_ms.is_none() && scan.frames.iter().any(|frame| !frame.lines.is_empty()) {
        ticker.send(0, true)?;
        // 音频缺失或格式不支持时仍允许按画面时间校对。
        audio = voice::detect(path, scan.duration, |ms| ticker.send(ms, true)).unwrap_or_default();
    }
    Ok(Analysis {
        frames: scan.frames,
        cues: audio.cues,
        bands: audio.bands,
        duration: scan.duration,
        ocr_calls: scan.ocr_calls,
        exact: settings.enhanced,
        selected_region,
        remote: scan.remote,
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
    type Request = (PathBuf, Options, Option<PathBuf>, bool);
    let (path, settings, model_dir, remote): Request =
        serde_json::from_str(&input).map_err(|_| "无效的识别参数")?;
    if !super::local_video(&path) {
        return Err("仅支持本机磁盘上的视频".into());
    }
    extract(&path, settings, model_dir.as_deref(), remote)
}

pub fn run_worker_if_requested() -> bool {
    if std::env::args_os().nth(1).as_deref() != Some(std::ffi::OsStr::new(ARG)) {
        return false;
    }
    run_at_normal_speed();
    let _ = send(&Reply::Finished(from_parent()));
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn sampled_spans_are_bounded_and_never_sent_to_a_remote_model() {
        let options = |spans: serde_json::Value| -> Options {
            serde_json::from_value(json!({
                "sourceId": "video", "jobId": 1, "contrast": "light",
                "region": { "x": 4, "y": 68, "width": 92, "height": 30 },
                "enhanced": true, "remote": true, "spans": spans
            }))
            .unwrap()
        };
        assert!(options(json!([])).wants_remote());
        let sampled = options(json!([[1000, 9000], [20000, 28000]]));
        assert!(sampled.check_spans().is_ok() && !sampled.wants_remote());
        let parts = [1000, 2500, 8999, 20000, 27999].map(|time| sampled.span_at(time));
        assert_eq!(parts, [0, 0, 0, 1, 1]);
        for bad in [
            json!([[9000, 1000]]),
            json!([[1000, 9000], [9500, 12000]]),
            json!([[20000, 28000], [1000, 9000]]),
        ] {
            assert!(options(bad).check_spans().is_err());
        }
    }

    #[test]
    fn gaps_between_captions_become_empty_frames() {
        let verse = |start, end| Verse {
            start,
            end,
            lines: vec!["字".into()],
            scores: vec![0.9],
        };
        let frames = timeline(vec![verse(100, 1200), verse(1200, 2000), verse(5000, 6000)]);
        let view: Vec<_> = frames.iter().map(|f| (f.time, f.lines.len())).collect();
        assert_eq!(view, [(100, 1), (1200, 1), (2000, 0), (5000, 1), (6000, 0)]);
        assert!(frames.iter().all(|f| f.samples >= 2));
        assert!(timeline(Vec::new()).is_empty());
    }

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
            vertical: false,
            rows: [None; 2],
        });
        let serialized = serde_json::to_value(&result).unwrap();
        assert_eq!(serialized["selectedRegion"]["contrast"], "dark");
        assert_eq!(serialized["selectedRegion"]["region"]["width"], 92.0);
    }
}
