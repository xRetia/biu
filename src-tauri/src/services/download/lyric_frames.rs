//! 用户发起歌词提取后，只访问本次播放响应中独立的 AVC 画面轨。
//! 不创建普通下载任务，也不持久化带签名的 CDN 地址。
use std::cmp::Reverse;
use std::fs::OpenOptions;
use std::io::{Read, Write};
use std::ops::Range;
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::Value;
use ureq::{http::Response, Body};

use super::{dash_urls, transfer};
use crate::services::{bili::USER_AGENT, proxy};

const MAX_BYTES: u64 = 256 * 1024 * 1024;
const MAX_INIT: u64 = 1024 * 1024;
const MAX_TIME: Duration = Duration::from_secs(180);
/// 连续这么多次一个字节也没有收到才放弃。
const MAX_TRIES: u32 = 5;
const NO_VIDEO: &str = "当前视频没有可用的独立 H.264 画面流，请改用本地视频";
const TOO_BIG: &str = "视频画面流超过 256 MiB，请改用本地视频";
const READ_FAILED: &str = "无法读取视频画面，请稍后重试或改用本地视频";
const WRITE_FAILED: &str = "无法写入临时视频文件，请检查磁盘空间";

struct Stream {
    urls: Vec<String>,
    pixels: u64,
    bitrate: u64,
    init_len: u64,
}

fn restricted(value: &Value) -> bool {
    [
        "is_preview",
        "isPreview",
        "preview",
        "ugc_pay_preview",
        "is_trial",
        "isTrial",
        "is_drm",
        "isDrm",
    ]
    .iter()
    .filter_map(|key| value.get(*key))
    .any(|flag| !flag.is_null() && flag != false && flag != 0 && flag != "0" && flag != "false")
}

fn cdn(raw: &str) -> Option<String> {
    if raw.len() > 16 * 1024 || raw.contains('\\') || raw.chars().any(char::is_control) {
        return None;
    }
    let url = tauri::Url::parse(raw).ok()?;
    let host = url.host_str()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !(host.ends_with(".bilivideo.com") || host.ends_with(".bilivideo.cn"))
    {
        return None;
    }
    // 发送解析后核验过的同一地址，避免不同 URL 解析器对原始文本的解释不一致。
    Some(url.to_string())
}

fn parse_video(video: &Value) -> Option<Stream> {
    let w = video.get("width")?.as_u64()?;
    let h = video.get("height")?.as_u64()?;
    let pixels = w.checked_mul(h)?;
    // 兼容竖屏和宽银幕，优先在 1080p 范围内控制带宽和解码内存。
    if w.min(h) < 48
        || w.max(h) > 2048
        || pixels > 1920 * 1088
        || restricted(video)
        || video
            .get("size")
            .and_then(Value::as_u64)
            .is_some_and(|size| size > MAX_BYTES)
    {
        return None;
    }
    let mime = video.get("mimeType").or_else(|| video.get("mime_type"))?;
    if mime != "video/mp4"
        || video.get("mime_type").is_some_and(|m| m != mime)
        || video.get("codecid").is_some_and(|id| id != 7)
    {
        return None;
    }
    let codec = video.get("codecs")?.as_str()?.to_ascii_lowercase();
    let kind = match codec.split_once('.') {
        Some((kind, profile))
            if profile.len() == 6 && profile.bytes().all(|c| c.is_ascii_hexdigit()) =>
        {
            kind
        }
        None => codec.as_str(),
        _ => return None,
    };
    if !matches!(kind, "avc1" | "avc3") {
        return None;
    }
    let init_len = match video
        .pointer("/SegmentBase/Initialization")
        .or_else(|| video.pointer("/segment_base/initialization"))
    {
        Some(range) => range
            .as_str()?
            .strip_prefix("0-")?
            .parse::<u64>()
            .ok()?
            .checked_add(1)?,
        None => 64 * 1024,
    };
    if !(16..=MAX_INIT).contains(&init_len) {
        return None;
    }
    let urls: Vec<_> = dash_urls(video)?
        .iter()
        .filter_map(|raw| cdn(raw))
        .collect();
    (!urls.is_empty()).then(|| Stream {
        urls,
        pixels,
        init_len,
        bitrate: video.get("bandwidth").and_then(Value::as_u64).unwrap_or(0),
    })
}

fn choices(response: &Value) -> Result<Vec<Stream>, String> {
    let data = &response["data"];
    let dash = &data["dash"];
    if response["code"] != 0
        || [response, data, dash].into_iter().any(restricted)
        || data
            .get("durl")
            .is_some_and(|d| !d.is_null() && !d.as_array().is_some_and(Vec::is_empty))
    {
        return Err(NO_VIDEO.into());
    }
    let mut seconds = 0.0_f64;
    for (value, scale) in [
        (dash.get("duration"), 1.0),
        (data.get("timelength"), 1000.0),
    ] {
        if let Some(v) = value {
            let duration = v.as_f64().ok_or(NO_VIDEO)? / scale;
            if duration > 1800.0 {
                return Err("暂不支持超过 30 分钟的视频".into());
            }
            if duration <= 0.0 || (seconds > 0.0 && (seconds - duration).abs() > 2.0) {
                return Err(NO_VIDEO.into());
            }
            seconds = seconds.max(duration);
        }
    }
    if seconds == 0.0 {
        return Err(NO_VIDEO.into());
    }
    let mut streams: Vec<_> = dash["video"]
        .as_array()
        .ok_or(NO_VIDEO)?
        .iter()
        .take(64)
        .filter_map(parse_video)
        .collect();
    // 码率只用于排序，实际大小以经过校验的 HTTP 总长度为准。
    streams.sort_by_key(|s| {
        (
            s.bitrate as f64 * seconds > (MAX_BYTES * 8) as f64,
            Reverse(s.pixels),
            Reverse(s.bitrate),
        )
    });
    if streams.is_empty() {
        return Err(NO_VIDEO.into());
    }
    Ok(streams)
}

// 仅遍历受限初始化段内的固定层级。轨道、处理器或样本描述有歧义时拒绝。
fn child<'a>(mut boxes: &'a [u8], name: &[u8; 4]) -> Option<&'a [u8]> {
    let mut found = None;
    while !boxes.is_empty() {
        let size = u32::from_be_bytes(boxes.get(..4)?.try_into().ok()?) as usize;
        let kind = boxes.get(4..8)?;
        let body = boxes.get(8..size)?;
        if kind == name {
            // 缺少初始化范围时，读取的前缀可能还含有不完整的后续媒体分片。
            if name == b"moov" {
                return Some(body);
            }
            if found.replace(body).is_some() {
                return None;
            }
        }
        boxes = boxes.get(size..)?;
    }
    found
}

fn video_only(init: &[u8]) -> Option<()> {
    if init.get(4..8)? != b"ftyp" {
        return None;
    }
    let moov = child(init, b"moov")?;
    let mdia = child(child(moov, b"trak")?, b"mdia")?;
    if child(mdia, b"hdlr")?.get(8..12)? != b"vide" {
        return None;
    }
    let stbl = child(child(mdia, b"minf")?, b"stbl")?;
    let stsd = child(stbl, b"stsd")?;
    if stsd.get(4..8)? != 1u32.to_be_bytes()
        || u32::from_be_bytes(stsd.get(8..12)?.try_into().ok()?) as usize != stsd.len() - 8
        || !matches!(stsd.get(12..16)?, b"avc1" | b"avc3")
    {
        return None;
    }
    Some(())
}

fn checked_size(reply: &Response<Body>, start: u64, end: u64) -> Result<u64, &'static str> {
    if (start != 0 && reply.status().as_u16() != 206)
        || reply
            .headers()
            .get("Content-Type")
            .and_then(|h| h.to_str().ok())
            .is_some_and(|mime| mime.trim().to_ascii_lowercase().starts_with("audio/"))
    {
        return Err(READ_FAILED);
    }
    let total = transfer::validate(reply, start, end).map_err(|_| READ_FAILED)?;
    if total > MAX_BYTES {
        return Err(TOO_BIG);
    }
    Ok(total)
}

fn request(
    url: &str,
    start: u64,
    end: u64,
    since: Instant,
) -> Result<(Response<Body>, u64), &'static str> {
    let remaining = MAX_TIME.checked_sub(since.elapsed()).ok_or(READ_FAILED)?;
    // 与普通下载共用代理和证书验证，但不发送账户 Cookie，且不跟随任何重定向。
    let reply = proxy::agent()
        .get(url)
        .config()
        .https_only(true)
        .max_redirects(0)
        .timeout_global(Some(remaining))
        .timeout_connect(Some(Duration::from_secs(8)))
        .timeout_recv_response(Some(Duration::from_secs(12)))
        .timeout_per_read(Some(Duration::from_secs(10)))
        .build()
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .header("Accept-Encoding", "identity")
        .header("Range", format!("bytes={start}-{end}"))
        .call()
        .map_err(|_| READ_FAILED)?;
    let total = checked_size(&reply, start, end)?;
    Ok((reply, total))
}

/// 中断的原因。线路问题可以换一个节点，从断开的地方接着下载。
#[derive(Debug, PartialEq)]
enum Fault {
    Link,
    Stop(String),
}

/// 写入 offset 到 end 之间的内容。offset 随写入前进，中断后仍指向下一个要写的字节。
fn copy_part(
    reader: &mut impl Read,
    out: &mut impl Write,
    offset: &mut u64,
    end: u64,
    total: u64,
    progress: &mut impl FnMut(u8) -> Result<(), String>,
) -> Result<(), Fault> {
    let mut buf = vec![0u8; 64 * 1024];
    while *offset < end {
        let limit = buf.len().min((end - *offset) as usize);
        let n = reader.read(&mut buf[..limit]).map_err(|_| Fault::Link)?;
        if n == 0 {
            return Err(Fault::Link);
        }
        // 即使百分比没变，仍在每次读完后检查取消，取消后不再写入。
        let done = *offset + n as u64;
        progress((done * 100 / total).min(99) as u8).map_err(Fault::Stop)?;
        out.write_all(&buf[..n])
            .map_err(|_| Fault::Stop(WRITE_FAILED.into()))?;
        *offset = done;
    }
    Ok(())
}

/// 分段取完余下的内容。node 是同一画面流的第几个节点，open 返回这一段的内容和文件总长。
fn copy_rest<R: Read>(
    out: &mut impl Write,
    mut offset: u64,
    total: u64,
    mut node: usize,
    mut open: impl FnMut(usize, Range<u64>) -> Option<(R, u64)>,
    progress: &mut impl FnMut(u8) -> Result<(), String>,
) -> Result<(), String> {
    let mut tries = 0;
    while offset < total {
        progress((offset * 100 / total) as u8)?;
        let (start, end) = (offset, (offset + transfer::PART_BYTES).min(total));
        // 总长不同说明不是同一份文件，不能接在后面。
        let part = open(node, start..end).filter(|(_, size)| *size == total);
        let result = match part {
            Some((mut reader, _)) => copy_part(&mut reader, out, &mut offset, end, total, progress),
            None => Err(Fault::Link),
        };
        match result {
            Ok(()) => tries = 0,
            Err(Fault::Stop(reason)) => return Err(reason),
            Err(Fault::Link) => {
                tries = if offset > start { 1 } else { tries + 1 };
                if tries >= MAX_TRIES {
                    return Err(READ_FAILED.into());
                }
                node += 1;
                for _ in 0..tries * 2 {
                    progress((offset * 100 / total) as u8)?;
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
    Ok(())
}

/// dest 由调用方分配并负责清理。只有通过初始化段校验后才新建该文件。
pub(crate) fn fetch(
    dash_response: &Value,
    dest: &Path,
    mut progress: impl FnMut(u8) -> Result<(), String>,
) -> Result<(), String> {
    let since = Instant::now();
    let streams = choices(dash_response)?;
    let mut error = READ_FAILED;
    // 只在写入首字节之前尝试低一档清晰度，避免拼接不同画面流。之后只在同一画面流的节点间切换。
    for (stream, node) in streams
        .iter()
        .flat_map(|s| (0..s.urls.len()).map(move |node| (s, node)))
        .take(12)
    {
        progress(0)?;
        let (urls, init_len) = (&stream.urls, stream.init_len);
        let (mut reply, total) = match request(&urls[node], 0, init_len - 1, since) {
            Ok(part) => part,
            Err(reason) => {
                error = reason;
                continue;
            }
        };
        let prefix = init_len.min(total);
        let whole = reply.status().as_u16() == 200;
        let mut body = reply.body_mut().as_reader();
        let mut init = Vec::with_capacity(prefix as usize);
        let mut offset = 0;
        match copy_part(
            &mut body,
            &mut init,
            &mut offset,
            prefix,
            total,
            &mut progress,
        ) {
            Ok(()) => {}
            Err(Fault::Link) => {
                error = READ_FAILED;
                continue;
            }
            Err(Fault::Stop(reason)) => return Err(reason),
        }
        if video_only(&init).is_none() {
            error = NO_VIDEO;
            continue;
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(0)
            .open(dest)
            .map_err(|_| WRITE_FAILED)?;
        file.write_all(&init).map_err(|_| WRITE_FAILED)?;
        // 节点忽略 Range 时，只允许首个响应返回完整文件，仍按同一长度上限流式写入。
        if whole {
            let rest = copy_part(
                &mut body,
                &mut file,
                &mut offset,
                total,
                total,
                &mut progress,
            );
            if let Err(Fault::Stop(reason)) = rest {
                return Err(reason);
            }
        }
        let open = |node: usize, part: Range<u64>| {
            let url = &urls[node % urls.len()];
            let (reply, size) = request(url, part.start, part.end - 1, since).ok()?;
            Some((reply.into_body().into_reader(), size))
        };
        copy_rest(&mut file, offset, total, node, open, &mut progress)?;
        file.flush().map_err(|_| WRITE_FAILED)?;
        if file.metadata().map(|m| m.len()).ok() != Some(total) {
            return Err(WRITE_FAILED.into());
        }
        drop(file);
        return progress(100);
    }
    Err(error.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn video(w: u64, h: u64) -> Value {
        json!({
            "width": w, "height": h, "bandwidth": 1_500_000,
            "mimeType": "video/mp4", "codecs": "avc1.640033", "codecid": 7,
            "baseUrl": "https://example.bilivideo.com/video.m4s",
            "SegmentBase": { "Initialization": "0-999" }
        })
    }

    fn response(videos: Vec<Value>) -> Value {
        json!({"code": 0, "data": {
            "is_preview": null, "timelength": 227136,
            "dash": { "duration": 228, "video": videos, "audio": [video(1920, 1080)] }
        }})
    }

    #[test]
    fn uses_the_best_available_picture_without_looking_at_audio() {
        let mut value = response(vec![video(640, 360), video(852, 480)]);
        let choices_480 = choices(&value).unwrap();
        assert_eq!(choices_480.len(), 2);
        assert_eq!(choices_480[0].pixels, 852 * 480);
        assert_eq!(choices_480[0].init_len, 1000);
        value["data"]["dash"]["video"] =
            json!([video(1280, 720), video(3840, 2160), video(1080, 1920)]);
        let candidates = choices(&value).unwrap();
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].pixels, 1920 * 1080);
        value["data"]["dash"]["video"][2]["bandwidth"] = json!(15_000_000);
        assert_eq!(choices(&value).unwrap()[0].pixels, 1280 * 720);
        assert!(choices(&response(vec![])).is_err());
    }

    #[test]
    fn rejects_previews_mixed_urls_denied_responses_and_invalid_durations() {
        let valid = response(vec![video(1920, 1080)]);
        for (key, field) in [
            ("is_preview", json!(1)),
            ("isPreview", json!(true)),
            ("is_trial", json!("1")),
            ("is_drm", json!(true)),
            ("durl", json!([{"url": "mixed"}])),
            ("timelength", json!(1_800_001)),
            ("timelength", json!(15_000)),
        ] {
            let mut value = valid.clone();
            value["data"][key] = field;
            assert!(choices(&value).is_err(), "{key}");
        }
        let mut value = valid.clone();
        value["code"] = json!(-403);
        assert!(choices(&value).is_err());
        for duration in [json!(0), json!(1801), json!(-1), json!(null)] {
            let mut value = valid.clone();
            value["data"]["dash"]["duration"] = duration;
            assert!(choices(&value).is_err());
        }
    }

    #[test]
    fn accepts_only_independent_avc_and_trusted_https_endpoints() {
        for raw in [
            "http://a.bilivideo.com/a",
            "https://a.bilivideo.com:8443/a",
            "https://a.bilivideo.com.attacker.example/a",
            "https://fakebilivideo.cn/a",
            "https://user@a.bilivideo.com/a",
            "https://127.0.0.1/a",
            "https://a.bilivideo.com/abc#x",
            "file:///a.bilivideo.com/a",
        ] {
            assert!(cdn(raw).is_none());
        }
        let mut v = video(640, 360);
        v["baseUrl"] = json!("https://untrusted.example/a");
        v["backup_url"] = json!(["https://example.bilivideo.cn/b"]);
        assert_eq!(
            parse_video(&v).unwrap().urls,
            ["https://example.bilivideo.cn/b"]
        );
        for (key, value) in [
            ("codecs", json!("avc1.640033,mp4a.40.2")),
            ("codecs", json!("av01.0.12M.08")),
            ("codecid", json!(12)),
            ("mime_type", json!("audio/mp4")),
            ("size", json!(MAX_BYTES + 1)),
            ("width", json!(u64::MAX)),
            (
                "SegmentBase",
                json!({"Initialization": "0-18446744073709551615"}),
            ),
        ] {
            let mut invalid = v.clone();
            invalid[key] = value;
            assert!(parse_video(&invalid).is_none(), "{key}");
        }
    }

    fn atom(name: &[u8; 4], bytes: &[u8]) -> Vec<u8> {
        let mut result = ((8 + bytes.len()) as u32).to_be_bytes().to_vec();
        result.extend_from_slice(name);
        result.extend_from_slice(bytes);
        result
    }

    fn track(handler: &[u8; 4], codec: &[u8; 4]) -> Vec<u8> {
        let mut hdlr = vec![0; 8];
        hdlr.extend_from_slice(handler);
        let mut desc = 1u64.to_be_bytes().to_vec();
        desc.extend(atom(codec, &[]));
        let minf = atom(b"minf", &atom(b"stbl", &atom(b"stsd", &desc)));
        atom(
            b"trak",
            &atom(b"mdia", &[atom(b"hdlr", &hdlr), minf].concat()),
        )
    }

    #[test]
    fn checks_the_actual_mp4_tracks_before_writing() {
        let init = |tracks: &[u8]| [atom(b"ftyp", b"iso6"), atom(b"moov", tracks)].concat();
        let picture = track(b"vide", b"avc1");
        let sound = track(b"soun", b"mp4a");
        let good = init(&picture);
        assert!(video_only(&good).is_some());
        for n in 0..good.len() {
            assert!(video_only(&good[..n]).is_none());
        }
        assert!(video_only(&init(&sound)).is_none());
        assert!(video_only(&init(&[picture, sound].concat())).is_none());
        assert!(video_only(&init(&track(b"vide", b"encv"))).is_none());
        assert!(video_only(b"\0\0\0\0ftyp").is_none());
    }

    #[test]
    fn rejects_redirects_audio_content_and_oversized_or_misaligned_ranges() {
        let reply = |status: u16, mime: &str, range: &str| {
            Response::builder()
                .status(status)
                .header("Content-Type", mime)
                .header("Content-Range", range)
                .body(Body::builder().data(Vec::new()))
                .unwrap()
        };
        let matching = "bytes 0-15/1024";
        assert_eq!(
            checked_size(&reply(206, "video/mp4", matching), 0, 15),
            Ok(1024)
        );
        assert!(checked_size(&reply(302, "video/mp4", matching), 0, 15).is_err());
        assert!(checked_size(&reply(206, "audio/mp4", matching), 0, 15).is_err());
        assert!(checked_size(&reply(206, "video/mp4", matching), 1, 16).is_err());
        let big = format!("bytes 0-15/{}", MAX_BYTES + 1);
        assert_eq!(
            checked_size(&reply(206, "video/mp4", &big), 0, 15),
            Err(TOO_BIG)
        );
    }

    #[test]
    fn checks_each_read_for_cancellation_and_never_writes_excess_bytes() {
        let input = vec![1; 128 * 1024];
        let size = input.len() as u64;
        let mut out = Vec::new();
        let mut calls = 0;
        let mut cancel = |_| {
            calls += 1;
            if calls == 2 {
                Err("cancel".into())
            } else {
                Ok(())
            }
        };
        let mut at = 0;
        let result = copy_part(
            &mut input.as_slice(),
            &mut out,
            &mut at,
            size,
            size,
            &mut cancel,
        );
        assert_eq!(result, Err(Fault::Stop("cancel".into())));
        assert_eq!((out.len(), at), (64 * 1024, 64 * 1024));
        let copy = |input: &[u8], end| {
            let (mut out, mut at) = (Vec::new(), 0);
            let result = copy_part(&mut &*input, &mut out, &mut at, end, end, &mut |_| Ok(()));
            (result, out.len())
        };
        assert_eq!(copy(&input, 3), (Ok(()), 3));
        assert_eq!(copy(&input[..1], 2), (Err(Fault::Link), 1));
    }

    #[test]
    fn a_broken_connection_continues_from_the_same_byte_on_another_node() {
        let whole: Vec<u8> = (0..transfer::PART_BYTES as usize + 5_000)
            .map(|i| (i / 7) as u8)
            .collect();
        let total = whole.len() as u64;
        let mut asked = Vec::new();
        let mut out = whole[..1_000].to_vec();
        let open = |node: usize, part: Range<u64>| {
            asked.push((node, part.start));
            let all = &whole[part.start as usize..part.end as usize];
            match asked.len() {
                // 中途断开，接着连不上，再遇到另一份文件。
                1 => Some((&all[..3_000], total)),
                2 => None,
                3 => Some((all, total + 1)),
                _ => Some((all, total)),
            }
        };
        copy_rest(&mut out, 1_000, total, 1, open, &mut |_| Ok(())).unwrap();
        assert!(out == whole);
        let second = 4_000 + transfer::PART_BYTES;
        let expected = [(1, 1_000), (2, 4_000), (3, 4_000), (4, 4_000), (4, second)];
        assert_eq!(asked, expected);

        // 一直没有进展时放弃，取消时立即停下。
        let mut count = 0;
        let dead = |_: usize, _: Range<u64>| -> Option<(&[u8], u64)> {
            count += 1;
            None
        };
        let result = copy_rest(&mut Vec::new(), 0, 10, 0, dead, &mut |_| Ok(()));
        assert_eq!((result, count), (Err(READ_FAILED.into()), MAX_TRIES));
        let dead = |_: usize, _: Range<u64>| -> Option<(&[u8], u64)> { None };
        let result = copy_rest(&mut Vec::new(), 0, 10, 0, dead, &mut |_| Err("stop".into()));
        assert_eq!(result, Err("stop".into()));
    }
}
