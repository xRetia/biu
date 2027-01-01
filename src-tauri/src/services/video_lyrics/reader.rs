//! Windows Media Foundation 同步解码。只选视频轨，按显示时间采样，回调期间借用亮度平面。

use std::path::{Component, Path, Prefix};
use windows::core::{Interface, GUID, HSTRING};
use windows::Win32::Media::MediaFoundation::*;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

const VIDEO: u32 = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
const TICKS_PER_MS: u64 = 10_000;
/// 系统文字识别每次都要读整个选区，按固定网格取样。
pub(super) const GRID_MS: u64 = 250;
/// 逐帧跟踪只看少量像素。略短于 30 fps 的帧距，60 fps 时隔帧取样。
pub(super) const FRAME_MS: u64 = 25;
/// 需要整帧转换的格式（10 位、旋转、倒置）降低取样频率，避免转换本身成为主要开销。
const CONVERT_MS: u64 = 100;
const MAX_MS: u64 = 30 * 60 * 1_000;
const TRACK_TOLERANCE_MS: u64 = 2_000;
const TOO_LONG: &str = "暂不支持超过 30 分钟的视频";
const BAD_FRAME: &str = "视频帧数据损坏或不完整";
const UNSUPPORTED: &str = "Windows 无法解码此视频，请尝试 H.264 编码的 MP4 文件";

struct Runtime;

impl Runtime {
    fn start() -> Result<Self, String> {
        // 外层 OCR 线程可能已初始化 MTA。每次成功的初始化（包括 S_FALSE）都要成对释放。
        unsafe {
            RoInitialize(RO_INIT_MULTITHREADED).map_err(|_| "无法初始化 Windows 运行时")?;
            if MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_err() {
                RoUninitialize();
                return Err("无法启动 Windows 视频解码服务".into());
            }
        }
        Ok(Self)
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            RoUninitialize();
        }
    }
}

const PLANAR: [GUID; 5] = [
    MFVideoFormat_NV12,
    MFVideoFormat_YV12,
    MFVideoFormat_I420,
    MFVideoFormat_IYUV,
    MFVideoFormat_L8,
];

fn open(path: &Path) -> Result<(IMFSourceReader, u64), String> {
    // 上层已核验用户选中的文件。这里仍拒绝 URL、UNC、设备路径和相对路径。
    let local_drive = matches!(path.components().next(), Some(Component::Prefix(p))
        if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)));
    if !local_drive || !path.is_absolute() || !path.is_file() {
        return Err("请选择本机上的视频文件".into());
    }
    unsafe {
        let stream = MFCreateFile(
            MF_ACCESSMODE_READ,
            MF_OPENMODE_FAIL_IF_NOT_EXIST,
            MF_FILEFLAGS_NONE,
            &HSTRING::from(path.as_os_str()),
        )
        .map_err(|_| "无法打开所选视频")?;
        let reader = MFCreateSourceReaderFromByteStream(&stream, None).map_err(|_| UNSUPPORTED)?;
        reader
            .SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)
            .and_then(|_| reader.SetStreamSelection(VIDEO, true))
            .map_err(|_| "文件中没有可读取的视频轨")?;
        let duration = reader
            .GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION)
            .and_then(|value| u64::try_from(&value))
            .map_err(|_| "无法读取视频时长")?;
        if duration == 0 {
            return Err("视频时长为空".into());
        }
        if duration > MAX_MS * TICKS_PER_MS {
            return Err(TOO_LONG.into());
        }

        // 在创建解码器前先检查源尺寸，输出格式改变时还会再次检查。
        dimensions(&reader.GetCurrentMediaType(VIDEO).map_err(|_| UNSUPPORTED)?)?;
        let media = MFCreateMediaType().map_err(|_| UNSUPPORTED)?;
        media
            .SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)
            .map_err(|_| UNSUPPORTED)?;
        for subtype in
            PLANAR
                .into_iter()
                .chain([MFVideoFormat_YUY2, MFVideoFormat_P010, MFVideoFormat_P016])
        {
            if media
                .SetGUID(&MF_MT_SUBTYPE, &subtype)
                .and_then(|_| reader.SetCurrentMediaType(VIDEO, None, &media))
                .is_ok()
            {
                limit_decoder_threads(&reader);
                return Ok((reader, (duration / TICKS_PER_MS).max(1)));
            }
        }
        Err(UNSUPPORTED.into())
    }
}

// 多核机器上系统解码器按线程数预留帧缓冲，4K 时仅解码就可能超过作业内存上限。
// 1080p 及以下按处理器数量给 2 到 4 条，不占满配置较低的电脑。
// 仅调整当前提取任务的解码器。旧版系统和不支持该属性的解码器继续用默认值。
fn limit_decoder_threads(reader: &IMFSourceReader) {
    let small = unsafe { reader.GetCurrentMediaType(VIDEO) }
        .ok()
        .and_then(|media| dimensions(&media).ok())
        .is_some_and(|(w, h)| w * h <= 1920 * 1200);
    let cpus = std::thread::available_parallelism().map_or(1, |n| n.get());
    let threads = if small {
        (cpus / 4).clamp(2, 4) as u32
    } else {
        2
    };
    let Ok(ext) = reader.cast::<IMFSourceReaderEx>() else {
        return;
    };
    let mut category = GUID::zeroed();
    let mut transform = None;
    // SAFETY: 输出指针仅在同步调用期间使用。仅对视频解码器的属性表设置线程数。
    unsafe {
        if ext
            .GetTransformForStream(VIDEO, 0, Some(&mut category), &mut transform)
            .is_err()
            || category != MFT_CATEGORY_VIDEO_DECODER
        {
            return;
        }
        if let Some(decoder) = transform {
            // AVDecNumWorkerThreads 为 1 表示自动选择。
            let _ = decoder
                .GetAttributes()
                .and_then(|a| a.SetUINT32(&CODECAPI_AVDecNumWorkerThreads, threads));
        }
    }
}

// 大画面的解码占了大部分处理器时间。跳过不被其他帧参考的画面，1080p 的用量约降一半，
// 剩余画面的间隔约 70 毫秒。小画面解码很快，保留每一帧和完整画质。
// 解码器收到第一帧数据后才接受该设置，不支持时保持原样。
fn save_effort(reader: &IMFSourceReader, layout: &Layout) {
    if layout.width * layout.height <= 1024 * 600 {
        return;
    }
    // SAFETY: 仅在同步调用期间使用解码器接口。
    unsafe {
        let _ = reader
            .cast::<IMFSourceReaderEx>()
            .and_then(|ext| {
                let mut transform = None;
                ext.GetTransformForStream(VIDEO, 0, None, &mut transform)?;
                transform.ok_or_else(windows::core::Error::empty)
            })
            .and_then(|decoder| decoder.cast::<IMFQualityAdvise>())
            .and_then(|advise| advise.SetDropMode(MF_DROP_MODE_2));
    }
}

fn dimensions(media: &IMFMediaType) -> Result<(u32, u32), String> {
    let size = unsafe { media.GetUINT64(&MF_MT_FRAME_SIZE) }.map_err(|_| UNSUPPORTED)?;
    checked_size((size >> 32) as u32, size as u32)
}

fn checked_size(width: u32, height: u32) -> Result<(u32, u32), String> {
    if width == 0
        || height == 0
        || width.max(height) > 8192
        || u64::from(width) * u64::from(height) > 16_777_216
    {
        return Err("视频画面尺寸无效或过大，请尝试较低分辨率的视频".into());
    }
    Ok((width, height))
}

struct Layout {
    width: u32,
    height: u32,
    stride: i32,
    bytes_per_pixel: usize,
    y_offset: usize,
    rotation: u32,
}

impl Layout {
    fn current(reader: &IMFSourceReader) -> Result<Self, String> {
        unsafe {
            let media = reader.GetCurrentMediaType(VIDEO).map_err(|_| UNSUPPORTED)?;
            let (width, height) = dimensions(&media)?;
            let subtype = media.GetGUID(&MF_MT_SUBTYPE).map_err(|_| UNSUPPORTED)?;
            let (bytes_per_pixel, y_offset) = if PLANAR.contains(&subtype) {
                (1, 0)
            } else if subtype == MFVideoFormat_YUY2 {
                (2, 0)
            } else if [MFVideoFormat_P010, MFVideoFormat_P016].contains(&subtype) {
                (2, 1) // 小端 16 位亮度值，保留最高 8 位。
            } else {
                return Err(UNSUPPORTED.into());
            };
            let stride = media
                .GetUINT32(&MF_MT_DEFAULT_STRIDE)
                .map(|value| value as i32)
                .or_else(|_| MFGetStrideForBitmapInfoHeader(subtype.data1, width))
                .map_err(|_| UNSUPPORTED)?;
            let rotation = media.GetUINT32(&MF_MT_VIDEO_ROTATION).unwrap_or(0);
            if !matches!(rotation, 0 | 90 | 180 | 270) {
                return Err(UNSUPPORTED.into());
            }
            Ok(Self {
                width,
                height,
                stride,
                bytes_per_pixel,
                y_offset,
                rotation,
            })
        }
    }

    /// 亮度平面可以直接使用，不需要换行序、换位深或旋转。
    fn is_plain(&self) -> bool {
        self.stride > 0 && self.bytes_per_pixel == 1 && self.rotation == 0
    }

    fn display_size(&self) -> (u32, u32) {
        if matches!(self.rotation, 90 | 270) {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        }
    }

    fn luma<'a>(
        &self,
        bytes: &'a [u8],
        scratch: &'a mut Vec<u8>,
    ) -> Result<(usize, &'a [u8]), String> {
        let (width, height) = (self.width as usize, self.height as usize);
        let pitch = self.stride.unsigned_abs() as usize;
        let required = pitch.checked_mul(height).ok_or(BAD_FRAME)?;
        if pitch < width * self.bytes_per_pixel || required > bytes.len() {
            return Err(BAD_FRAME.into());
        }
        if self.is_plain() {
            return Ok((pitch, &bytes[..required]));
        }
        // 解码器保留手机视频的旋转元数据，按播放器实际显示方向还原用户框选的坐标。
        scratch
            .try_reserve_exact((width * height).saturating_sub(scratch.len()))
            .map_err(|_| "无法分配视频帧内存，请尝试较低分辨率的视频")?;
        scratch.resize(width * height, 0);
        for y in 0..height {
            let row = if self.stride < 0 { height - 1 - y } else { y };
            let src = &bytes[row * pitch..][..width * self.bytes_per_pixel];
            for (x, pixel) in src.chunks_exact(self.bytes_per_pixel).enumerate() {
                let index = match self.rotation {
                    90 => x * height + (height - 1 - y),
                    180 => (height - 1 - y) * width + (width - 1 - x),
                    270 => (width - 1 - x) * height + y,
                    _ => y * width + x,
                };
                scratch[index] = pixel[self.y_offset];
            }
        }
        Ok((self.display_size().0 as usize, scratch))
    }
}

struct Locked<'a>(&'a IMFMediaBuffer);

impl Drop for Locked<'_> {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.Unlock();
        }
    }
}

struct Locked2D<'a>(&'a IMF2DBuffer2);

impl Drop for Locked2D<'_> {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.Unlock2D();
        }
    }
}

// 解码器的帧缓冲可以直接读，省去每帧一次的整图复制。格式不符时返回 None，由调用方走通用路径。
fn borrow_plane<T>(
    sample: &IMFSample,
    layout: &Layout,
    visit: &mut impl FnMut(usize, &[u8]) -> T,
) -> Option<T> {
    if !layout.is_plain() {
        return None;
    }
    unsafe {
        if sample.GetBufferCount().ok()? != 1 {
            return None;
        }
        let buffer = sample.GetBufferByIndex(0).ok()?;
        let plane = buffer.cast::<IMF2DBuffer2>().ok()?;
        let (mut scan, mut pitch, mut start, mut len) =
            (std::ptr::null_mut(), 0i32, std::ptr::null_mut(), 0u32);
        plane
            .Lock2DSize(
                MF2DBuffer_LockFlags_Read,
                &mut scan,
                &mut pitch,
                &mut start,
                &mut len,
            )
            .ok()?;
        let _lock = Locked2D(&plane);
        let pitch = usize::try_from(pitch).ok()?;
        let offset = (scan as usize).checked_sub(start as usize)?;
        let need = pitch.checked_mul(layout.height as usize)?;
        if scan.is_null()
            || pitch < layout.width as usize
            || offset.checked_add(need)? > len as usize
        {
            return None;
        }
        // SAFETY: 缓冲区在 _lock 析构前保持锁定，起点和长度已按系统返回的边界核验。
        Some(visit(pitch, std::slice::from_raw_parts(scan, need)))
    }
}

fn with_frame(
    sample: &IMFSample,
    layout: &Layout,
    scratch: &mut Vec<u8>,
    mut visit: impl FnMut(usize, &[u8]) -> Result<(), String>,
) -> Result<(), String> {
    if let Some(result) = borrow_plane(sample, layout, &mut visit) {
        return result;
    }
    // Lock 返回按媒体类型默认步幅连续排列的图像。只锁命中采样时间的帧。
    let buffer = unsafe { sample.ConvertToContiguousBuffer() }.map_err(|_| BAD_FRAME)?;
    let (mut data, mut capacity, mut len) = (std::ptr::null_mut(), 0, 0);
    unsafe { buffer.Lock(&mut data, Some(&mut capacity), Some(&mut len)) }
        .map_err(|_| BAD_FRAME)?;
    let _lock = Locked(&buffer);
    if data.is_null() || len == 0 || len > capacity || len as usize > isize::MAX as usize {
        return Err(BAD_FRAME.into());
    }
    // SAFETY: 持有 IMFSample 和已锁定的缓冲区，当前有效字节数不超过缓冲区容量。
    // 借用只传给同步回调，在 _lock 析构前结束。
    let bytes = unsafe { std::slice::from_raw_parts(data, len as usize) };
    let (stride, y) = layout.luma(bytes, scratch)?;
    visit(stride, y)
}

fn next_sample(
    reader: &IMFSourceReader,
    layout: &mut Layout,
) -> Result<(i64, Option<IMFSample>, bool), String> {
    let (mut flags, mut pts, mut sample) = (0, 0, None);
    unsafe {
        reader.ReadSample(
            VIDEO,
            0,
            None,
            Some(&mut flags),
            Some(&mut pts),
            Some(&mut sample),
        )
    }
    .map_err(|_| "视频解码失败，请检查文件是否完整")?;
    if flags & MF_SOURCE_READERF_ERROR.0 as u32 != 0 {
        return Err(BAD_FRAME.into());
    }
    if flags
        & (MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED.0 | MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED.0)
            as u32
        != 0
    {
        *layout = Layout::current(reader)?;
    }
    if let Some(sample) = &sample {
        if unsafe { sample.GetUINT32(&MFSampleExtension_FrameCorruption) }.unwrap_or(0) != 0 {
            return Err(BAD_FRAME.into());
        }
    }
    Ok((
        pts,
        sample,
        flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0,
    ))
}

fn seek(reader: &IMFSourceReader, ms: u64) -> Result<(), String> {
    unsafe { reader.SetCurrentPosition(&GUID::zeroed(), &((ms * TICKS_PER_MS) as i64).into()) }
        .map_err(|_| "无法定位到指定视频画面".into())
}

// 自动定位允许取目标附近的关键帧。一次打开、最多 8 次跳转，每处限制解码步数，
// 避免长 GOP 或时间戳停滞导致重复扫描。正式提取另开顺序解码器，保留片首时间原点。
pub(super) fn probe(
    path: &Path,
    percents: &[u64],
    mut visit: impl FnMut(u64, (u32, u32), usize, &[u8]) -> Result<(), String>,
) -> Result<u64, String> {
    let _runtime = Runtime::start()?;
    let (reader, duration) = open(path)?;
    let mut layout = Layout::current(&reader)?;
    let mut scratch = Vec::new();
    let mut last = None;
    let tolerance = duration / 20;
    for percent in percents {
        let target = duration * percent / 100;
        // 短片的多个目标可能落在同一段关键帧之间，近距离时继续向前读。
        if target.saturating_sub(last.unwrap_or(0)) > 1500 + tolerance {
            seek(&reader, target)?;
        }
        for step in 1..=32 {
            let (pts, sample, eof) = next_sample(&reader, &mut layout)?;
            if let Some(sample) = sample {
                let ms = pts.max(0) as u64 / TICKS_PER_MS;
                if last.is_none_or(|previous| ms > previous)
                    && (ms + tolerance >= target || step == 32 || eof)
                {
                    let size = layout.display_size();
                    with_frame(&sample, &layout, &mut scratch, |stride, plane| {
                        visit(ms, size, stride, plane)
                    })?;
                    if eof {
                        return Ok(duration);
                    }
                    last = Some(ms);
                    break;
                }
            }
            if eof {
                return Ok(duration);
            }
        }
    }
    Ok(duration)
}

/// 顺序解码整段视频，按 pace 指定的间隔回调。不小于 GRID_MS 时对齐到固定网格。
/// spans 不为空时只读其中的时段，按先后顺序跳转。
pub(super) fn scan(
    path: &Path,
    at_ms: Option<u64>,
    spans: &[(u64, u64)],
    pace: u64,
    mut visit: impl FnMut(u64, u32, u32, usize, &[u8]) -> Result<(), String>,
) -> Result<u64, String> {
    let _runtime = Runtime::start()?;
    let (reader, duration) = open(path)?;
    let mut spans = spans.iter().copied();
    let mut span = spans.next();
    let mut next = at_ms.or(span.map(|s| s.0)).unwrap_or(0);
    if next > duration {
        return Err("试读时间超出视频范围".into());
    }
    next = next.min(duration - 1);
    let mut layout = Layout::current(&reader)?;
    let mut scratch = Vec::new();
    let mut origin = None;
    let mut last_end = 0;
    let mut idle = 0;
    // 跳转会清空解码器，省力设置要在其后的第一帧重新应用。
    let mut fresh = at_ms.is_none();
    // 最多按 240 fps 加预留帧计算；连续空样本或停滞的时间戳也要有界。
    for _ in 0..(duration.div_ceil(1000) * 240 + 1024) {
        idle += 1;
        if idle > 256 {
            return Err(BAD_FRAME.into());
        }
        let (pts, sample, eof) = next_sample(&reader, &mut layout)?;
        if let Some(sample) = sample {
            // 含 B 帧的视频首个 PTS 可能不为 0。试读先取得同一时间原点，再仅定位一次。
            if std::mem::take(&mut fresh) {
                save_effort(&reader, &layout);
            }
            if origin.is_none() && next > 0 {
                origin = Some(pts);
                seek(&reader, next)?;
                fresh = at_ms.is_none();
                continue;
            }
            let start = *origin.get_or_insert(pts);
            let elapsed = pts.saturating_sub(start).max(0) as u64;
            let ms = elapsed / TICKS_PER_MS;
            if ms > MAX_MS {
                return Err(TOO_LONG.into());
            }
            let frame_ticks = unsafe { sample.GetSampleDuration() }.unwrap_or(0).max(0) as u64;
            let end = (elapsed + frame_ticks).div_ceil(TICKS_PER_MS);
            if end > duration + TRACK_TOLERANCE_MS {
                return Err("视频时间戳与文件时长不符".into());
            }
            if end > last_end {
                last_end = end;
                idle = 0;
            }
            if span.is_some_and(|s| ms >= s.1) {
                span = spans.next();
                let Some((from, _)) = span else {
                    return Ok(duration);
                };
                next = from;
                last_end = 0;
                seek(&reader, next)?;
                fresh = true;
                continue;
            }
            // 试读取覆盖当前时刻的画面，不要在字幕临近消失时误取下一帧。
            if ms < duration && (ms >= next || (at_ms.is_some() && end > next)) {
                let (width, height) = layout.display_size();
                with_frame(&sample, &layout, &mut scratch, |stride, y| {
                    visit(ms, width, height, stride, y)
                })?;
                if at_ms.is_some() {
                    return Ok(duration);
                }
                next = if pace >= GRID_MS {
                    // 以整片时间轴为准，避免帧间隔不能整除网格时逐步漂移。
                    (ms / pace + 1) * pace
                } else if layout.is_plain() {
                    ms + pace
                } else {
                    ms + pace.max(CONVERT_MS)
                };
            }
        }
        if eof {
            if origin.is_none() || at_ms.is_some() {
                return Err("指定位置没有可读取的视频帧".into());
            }
            // 截断的 MP4 也可能正常报告 EOF。给音视频轨末尾的时差留出余量。
            if duration.saturating_sub(last_end) > TRACK_TOLERANCE_MS {
                return Err("视频画面提前结束，请检查文件是否完整".into());
            }
            return Ok(duration);
        }
    }
    Err("视频帧数过多或时间戳异常".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> Layout {
        Layout {
            width: 3,
            height: 2,
            stride: 4,
            bytes_per_pixel: 1,
            y_offset: 0,
            rotation: 0,
        }
    }

    #[test]
    fn borrows_only_the_luma_plane_with_padding() {
        let source = [1, 2, 3, 0, 4, 5, 6, 0, 77, 88, 99, 0];
        let mut scratch = Vec::new();
        let (stride, bytes) = layout().luma(&source, &mut scratch).unwrap();
        assert_eq!(stride, 4);
        assert_eq!(bytes, &source[..8]);
        assert_eq!(bytes.as_ptr(), source.as_ptr());
        assert!(scratch.is_empty());
    }

    #[test]
    fn corrects_inverted_rows_and_packed_pixel_formats() {
        let mut scratch = Vec::new();
        let mut format = Layout {
            stride: -4,
            ..layout()
        };
        let bytes = [4, 5, 6, 0, 1, 2, 3, 0];
        assert_eq!(
            format.luma(&bytes, &mut scratch).unwrap(),
            (3, &[1, 2, 3, 4, 5, 6][..])
        );
        format.stride = 6;
        format.bytes_per_pixel = 2;
        let bytes = [1, 7, 2, 8, 3, 9, 4, 10, 5, 11, 6, 12];
        assert_eq!(
            format.luma(&bytes, &mut scratch).unwrap().1,
            [1, 2, 3, 4, 5, 6]
        );
        format.y_offset = 1;
        assert_eq!(
            format.luma(&bytes, &mut scratch).unwrap().1,
            [7, 8, 9, 10, 11, 12]
        );
    }

    #[test]
    fn rotates_into_player_coordinates() {
        let mut scratch = Vec::new();
        let source = [1, 2, 3, 0, 4, 5, 6, 0];
        for (rotation, size, expected) in [
            (90, (2, 3), [4, 1, 5, 2, 6, 3]),
            (180, (3, 2), [6, 5, 4, 3, 2, 1]),
            (270, (2, 3), [3, 6, 2, 5, 1, 4]),
        ] {
            let format = Layout {
                rotation,
                ..layout()
            };
            assert_eq!(format.display_size(), size);
            let (stride, y) = format.luma(&source, &mut scratch).unwrap();
            assert_eq!(stride, size.0 as usize);
            assert_eq!(y, expected);
        }
    }

    #[test]
    fn rejects_extreme_sizes_and_truncated_or_overlapping_rows() {
        assert!(checked_size(3840, 2160).is_ok());
        for (width, height) in [(0, 10), (20, 0), (8192, 8192), (u32::MAX, u32::MAX)] {
            assert!(checked_size(width, height).is_err());
        }
        for stride in [0, 2, -2, 4, -4, i32::MIN] {
            let format = Layout { stride, ..layout() };
            assert!(format.luma(&[0; 7], &mut Vec::new()).is_err());
        }
    }
}
