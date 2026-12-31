//! 仅在同一媒体流的候选地址间回退。文件长度及写入位置由实际响应校验。
use std::fmt;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::Duration;

use ureq::http::{HeaderMap, Response};
use ureq::Body;

use super::{copy_download_stream, Control};
use crate::services::{bili::USER_AGENT, proxy};

pub(super) const PART_BYTES: u64 = 4 * 1024 * 1024;
const BAD_RANGE: &str = "响应分片与请求范围不符";

#[derive(Debug, PartialEq)]
pub(super) enum Error {
    Remote(String),
    Local(String),
}

impl From<String> for Error {
    fn from(value: String) -> Self {
        Self::Local(value)
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Remote(message) | Self::Local(message) => f.write_str(message),
        }
    }
}

impl Error {
    pub(super) fn context(self, label: &str) -> Self {
        match self {
            Self::Remote(detail) => Self::Remote(format!("{label}失败：{detail}")),
            other => other,
        }
    }
}

fn invalid(reason: &str) -> Error {
    Error::Remote(reason.into())
}

fn request(url: &str, start: u64, end: u64) -> Result<Response<Body>, Error> {
    // 部分 CDN 会拒绝无 Range 的 GET 或没有结束位置的区间，包括从零开始的首段。
    proxy::agent()
        .get(url)
        .config()
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_recv_response(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(30)))
        .build()
        .header("User-Agent", USER_AGENT)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .header("Accept-Encoding", "identity")
        .header("Range", format!("bytes={start}-{end}"))
        .call()
        .map_err(|e| match e {
            ureq::Error::StatusCode(code) => Error::Remote(format!("HTTP {code}")),
            ureq::Error::Timeout(_) => invalid("请求超时"),
            _ => invalid("无法连接媒体服务器"),
        })
}

fn number(value: &str) -> Result<u64, Error> {
    value
        .parse::<u64>()
        .ok()
        .filter(|_| value.bytes().all(|b| b.is_ascii_digit()))
        .ok_or_else(|| invalid(BAD_RANGE))
}

fn content_range(headers: &HeaderMap) -> Result<(u64, u64, u64), Error> {
    let value = headers
        .get("Content-Range")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| invalid(BAD_RANGE))?;
    let (unit, rest) = value.split_once(' ').ok_or_else(|| invalid(BAD_RANGE))?;
    let (bounds, total) = rest.split_once('/').ok_or_else(|| invalid(BAD_RANGE))?;
    let (start, end) = bounds.split_once('-').ok_or_else(|| invalid(BAD_RANGE))?;
    let (start, end, total) = (number(start)?, number(end)?, number(total)?);
    if !unit.eq_ignore_ascii_case("bytes") || start > end || end >= total {
        return Err(invalid(BAD_RANGE));
    }
    Ok((start, end, total))
}

/// 探测和下载共用协议检查。206 中的 Content-Length 仅代表当前分片。
pub(super) fn validate(response: &Response<Body>, start: u64, end: u64) -> Result<u64, Error> {
    let headers = response.headers();
    if headers
        .get("Content-Encoding")
        .is_some_and(|v| !v.as_bytes().eq_ignore_ascii_case(b"identity"))
        || headers
            .get("Content-Type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| {
                let mime = v
                    .split(';')
                    .next()
                    .unwrap_or_default()
                    .trim()
                    .to_ascii_lowercase();
                mime.starts_with("text/") || mime == "application/json"
            })
    {
        return Err(invalid("响应不是原始媒体数据"));
    }
    let len = headers
        .get("Content-Length")
        .map(|v| number(v.to_str().unwrap_or("")))
        .transpose()?;
    match response.status().as_u16() {
        206 => {
            let (a, b, total) = content_range(headers)?;
            if (a, b) != (start, end) || len.is_some_and(|n| n != end - start + 1) {
                return Err(invalid(BAD_RANGE));
            }
            Ok(total)
        }
        200 if !headers.contains_key("Content-Range") => len
            .filter(|&n| n > 0)
            .ok_or_else(|| invalid("缺少完整文件长度")),
        _ => Err(invalid(BAD_RANGE)),
    }
}

fn try_sources<T>(
    urls: &[String],
    control: &Control,
    mut attempt: impl FnMut(&str) -> Result<T, Error>,
) -> Result<T, Error> {
    let mut last = invalid("无可用媒体地址");
    for url in urls {
        control.check()?;
        let result = attempt(url);
        control.check()?;
        match result {
            Err(e @ Error::Remote(_)) => last = e,
            other => return other,
        }
    }
    Err(last)
}

pub(super) fn measure(urls: &[String], control: &Control) -> Result<u64, Error> {
    try_sources(urls, control, |url| {
        let reply = request(url, 0, 0)?;
        validate(&reply, 0, 0)
    })
}

pub(super) fn length(dest: &Path) -> Result<u64, Error> {
    match fs::metadata(dest) {
        Ok(meta) => Ok(meta.len()),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(0),
        Err(e) => Err(Error::Local(format!("读取临时文件信息失败: {e}"))),
    }
}

// 不支持 Range 的节点可能返回整份文件。先在同目录完整写完，避免一次断流抹掉原有断点。
fn replace_with_full(
    reply: &mut Response<Body>,
    dest: &Path,
    total: u64,
    control: &Control,
    progress: &mut impl FnMut(u64),
) -> Result<(), Error> {
    let staging = dest.with_extension(format!("full-{:016x}", rand::random::<u64>()));
    let mut file = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&staging)
        .map_err(|e| Error::Local(format!("创建完整响应临时文件失败: {e}")))?;
    let result = (|| {
        let mut received = 0;
        let mut reader = reply.body_mut().as_reader().take(total + 1);
        copy_download_stream(&mut reader, &mut file, control, |n| {
            received += n as u64;
            if received < total {
                progress(received);
            }
        })?;
        drop(file);
        if received != total {
            return Err(invalid("完整响应长度不符"));
        }
        control.check()?;
        fs::rename(&staging, dest).map_err(|e| Error::Local(format!("替换临时文件失败: {e}")))?;
        progress(total);
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&staging);
    }
    result
}

pub(super) fn fetch(
    urls: &[String],
    dest: &Path,
    total: u64,
    control: &Control,
    mut progress: impl FnMut(u64),
) -> Result<(), Error> {
    if total == 0 {
        return Err(invalid("媒体文件为空"));
    }
    try_sources(urls, control, |url| {
        let mut offset = length(dest)?;
        if offset > total {
            return Err(Error::Local("临时文件超出预期长度".into()));
        }
        progress(offset);
        while offset < total {
            control.check()?;
            let end = offset.saturating_add(PART_BYTES - 1).min(total - 1);
            let mut reply = request(url, offset, end)?;
            control.check()?;
            if validate(&reply, offset, end)? != total {
                return Err(invalid("媒体总长度已变化"));
            }

            if reply.status().as_u16() == 200 {
                return replace_with_full(&mut reply, dest, total, control, &mut progress);
            }
            // 每个任务最多暂存一块。确认 EOF 及字节数后才提交，暂停或断线不留下未验证的块。
            let count = end - offset + 1;
            let mut part = Vec::with_capacity(count as usize + 1);
            let mut reader = reply.body_mut().as_reader().take(count + 1);
            let mut received = 0;
            copy_download_stream(&mut reader, &mut part, control, |n| {
                received += n as u64;
                if received < count {
                    progress(offset + received);
                }
            })?;
            if part.len() as u64 != count {
                return Err(invalid("媒体分片长度不符"));
            }
            control.check()?;
            let mut file = OpenOptions::new()
                .append(true)
                .create(offset == 0)
                .open(dest)
                .map_err(|e| Error::Local(format!("打开临时文件失败: {e}")))?;
            if file.metadata().map(|m| m.len()).ok() != Some(offset) {
                return Err(Error::Local("临时文件已更改".into()));
            }
            file.write_all(&part)
                .map_err(|e| Error::Local(format!("写入临时文件失败: {e}")))?;
            offset = end + 1;
            progress(offset);
        }
        if length(dest)? != total {
            return Err(Error::Local("临时文件长度校验失败".into()));
        }
        Ok(())
    })
}
