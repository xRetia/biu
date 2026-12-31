//! 只提供画面字幕附近的起声候选。中置乐器也有泛音，不能据此识别歌词。

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::ops::Range;
use std::path::Path;

use symphonia::core::audio::{AudioBufferRef, Channels, Signal};
use symphonia::core::dsp::{complex::Complex, fft::Fft};
use symphonia::core::errors::Error;
use symphonia::core::formats::FormatOptions;
use symphonia::core::io::MediaSourceStream;
use symphonia::core::meta::{Limit, MetadataOptions};
use symphonia::core::probe::Hint;

const MAX_MS: u64 = 30 * 60 * 1000;
const MAX_PACKET_FRAMES: usize = 65_536;
const MAX_CHANNELS: usize = 8;
const HOP_MS: u64 = 20;
const PAUSE_FRAMES: u64 = 10;
const MIN_VOICED: u64 = 5;
const REATTACK_FRAMES: u64 = 30;

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub(super) struct VocalCue {
    pub time: u64,
    pub end: u64,
    pub strength: f64,
}

#[derive(Default)]
pub(super) struct Audio {
    pub cues: Vec<VocalCue>,
    pub bands: Vec<u32>,
}

pub(super) fn detect(
    path: &Path,
    duration_ms: u64,
    mut progress: impl FnMut(u64) -> Result<(), String>,
) -> Result<Audio, String> {
    if duration_ms > MAX_MS {
        return Err("音轨分析最多支持 30 分钟".into());
    }
    if duration_ms == 0 {
        return Ok(Audio::default());
    }
    let file = File::open(path).map_err(|_| "无法读取视频音轨")?;
    let source = MediaSourceStream::new(Box::new(file), Default::default());
    let options = FormatOptions {
        enable_gapless: true,
        ..Default::default()
    };
    let metadata = MetadataOptions {
        limit_metadata_bytes: Limit::Maximum(64 * 1024),
        limit_visual_bytes: Limit::Maximum(0),
    };
    let Ok(probe) =
        symphonia::default::get_probe().format(&Hint::new(), source, &options, &metadata)
    else {
        return Ok(Audio::default());
    };
    let mut reader = probe.format;
    // 视频轨通常排在最前，从可解码的音轨中选择第一条。
    let Some((track, mut decoder)) = reader.tracks().iter().find_map(|track| {
        // PCM 解码器在构造时即按容器声明的单包帧数分配缓冲。
        let params = &track.codec_params;
        if params
            .max_frames_per_packet
            .is_some_and(|n| n > MAX_PACKET_FRAMES as u64)
            || params.channels.is_some_and(|c| c.count() > MAX_CHANNELS)
        {
            return None;
        }
        let decoder = symphonia::default::get_codecs()
            .make(params, &Default::default())
            .ok()?;
        Some((track, decoder))
    }) else {
        return Ok(Audio::default());
    };
    let id = track.id;
    let tick = track
        .codec_params
        .time_base
        .filter(|tb| tb.numer != 0 && tb.denom != 0)
        .map(|tb| f64::from(tb.numer) / f64::from(tb.denom));
    let offset = tick
        .and_then(|tick| mp4_offset(path, id, tick))
        .unwrap_or(0.0);
    let mut stream = None;
    let mut reported = 0;
    let mut failures = 0;
    // 即使容器给出不前进的时间戳，也限制解析工作量。
    for _ in 0..3_000_000 {
        let Ok(packet) = reader.next_packet() else {
            break;
        };
        if packet.track_id() != id {
            continue;
        }
        if packet.data.len() > MAX_PACKET_FRAMES * MAX_CHANNELS * std::mem::size_of::<f64>() {
            return Ok(Audio::default());
        }
        let decoded = match decoder.decode(&packet) {
            Ok(audio) => audio,
            Err(Error::DecodeError(_)) if failures < 32 => {
                failures += 1;
                continue;
            }
            Err(_) => return Ok(Audio::default()),
        };
        failures = 0;
        let spec = *decoded.spec();
        if !(4_000..=384_000).contains(&spec.rate)
            || !(1..=MAX_CHANNELS).contains(&spec.channels.count())
            || decoded.capacity() > MAX_PACKET_FRAMES
        {
            return Ok(Audio::default());
        }
        let stream = stream.get_or_insert_with(|| Stream::new(spec.rate, duration_ms));
        if stream.rate != u64::from(spec.rate) {
            return Ok(Audio::default());
        }
        let start = tick.map_or(stream.position as i64, |tick| {
            ((packet.ts as f64 * tick + offset) * spec.rate as f64).round() as i64
        });
        if start >= stream.limit as i64 {
            break;
        }
        // AAC 直接借用解码器的平面缓冲。整数 PCM 等格式只转换当前包。
        let mut converted;
        let audio = match &decoded {
            AudioBufferRef::F32(buf) => buf.as_ref(),
            _ => {
                converted = decoded.make_equivalent::<f32>();
                decoded.convert(&mut converted);
                &converted
            }
        };
        let (left, right) = front_channels(spec.channels);
        stream.push(start, audio.chan(left), audio.chan(right));
        let time = stream.elapsed();
        if time >= reported + 250 {
            progress(time)?;
            reported = time;
        }
        if stream.position >= stream.limit {
            break;
        }
    }
    if reported < duration_ms {
        progress(duration_ms)?;
    }
    Ok(stream.map_or_else(Audio::default, Stream::finish))
}

fn front_channels(channels: Channels) -> (usize, usize) {
    let index = |ch| channels.iter().position(|value| value == ch);
    if let Some(center) = index(Channels::FRONT_CENTRE) {
        return (center, center);
    }
    let left = index(Channels::FRONT_LEFT).unwrap_or(0);
    (left, index(Channels::FRONT_RIGHT).unwrap_or(left))
}

// Symphonia 0.5 的 MP4 包从媒体时间 0 开始，未应用 edts/elst。仅处理常见的
// “可选空段 + 一段正常速度音频”。其他编辑、缺失或越界的表沿用包时间戳。
fn mp4_offset(path: &Path, track: u32, tick: f64) -> Option<f64> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let moov = atom(&mut file, 0..len, b"moov", 0)?;
    let mvhd = atom(&mut file, moov.clone(), b"mvhd", 0)?;
    let trak = atom(&mut file, moov, b"trak", track)?;
    let edts = atom(&mut file, trak, b"edts", 0)?;
    let elst = atom(&mut file, edts, b"elst", 0)?;
    let mut read = |range: Range<u64>, buf: &mut [u8]| {
        let count = (range.end - range.start).min(buf.len() as u64) as usize;
        file.seek(SeekFrom::Start(range.start)).ok()?;
        file.read_exact(&mut buf[..count]).ok()?;
        Some(count)
    };
    let mut header = [0; 24];
    let mut edits = [0; 48];
    let n = read(mvhd, &mut header)?;
    let pos = match header[0] {
        0 => 12,
        1 => 20,
        _ => return None,
    };
    let scale = u32::from_be_bytes(header[..n].get(pos..pos + 4)?.try_into().ok()?);
    let n = read(elst, &mut edits)?;
    edit_offset(&edits[..n], scale, tick)
}

fn edit_offset(data: &[u8], scale: u32, tick: f64) -> Option<f64> {
    let width = match data.first()? {
        0 => 12,
        1 => 20,
        _ => return None,
    };
    let count = u32::from_be_bytes(data.get(4..8)?.try_into().ok()?) as usize;
    if scale == 0 || !(1..=2).contains(&count) {
        return None;
    }
    let mut delay = 0.0;
    for (index, entry) in data
        .get(8..8 + count * width)?
        .chunks_exact(width)
        .enumerate()
    {
        if entry[width - 4..] != [0, 1, 0, 0] {
            return None;
        }
        let (duration, media_time) = if width == 12 {
            (
                u32::from_be_bytes(entry[..4].try_into().ok()?) as u64,
                i32::from_be_bytes(entry[4..8].try_into().ok()?) as i64,
            )
        } else {
            (
                u64::from_be_bytes(entry[..8].try_into().ok()?),
                i64::from_be_bytes(entry[8..16].try_into().ok()?),
            )
        };
        if index + 1 == count {
            let trim = media_time as f64 * tick;
            let max = MAX_MS as f64 / 1000.0;
            return (media_time >= 0 && delay <= max && trim <= max).then_some(delay - trim);
        }
        if media_time != -1 {
            return None;
        }
        delay = duration as f64 / scale as f64;
    }
    None
}

// 只按固定层级跳读包头，不把 mdat 或整个 moov 读入内存。
fn atom(file: &mut File, range: Range<u64>, kind: &[u8; 4], mut index: u32) -> Option<Range<u64>> {
    let mut pos = range.start;
    let mut header = [0; 8];
    for _ in 0..4096 {
        if range.end - pos < 8 {
            return None;
        }
        file.seek(SeekFrom::Start(pos)).ok()?;
        file.read_exact(&mut header).ok()?;
        let (size, prefix) = match u32::from_be_bytes(header[..4].try_into().ok()?) {
            0 => (range.end - pos, 8),
            1 if range.end - pos < 16 => return None,
            1 => {
                let mut size = [0; 8];
                file.read_exact(&mut size).ok()?;
                (u64::from_be_bytes(size), 16)
            }
            size => (u64::from(size), 8),
        };
        if size < prefix || size > range.end - pos {
            return None;
        }
        if &header[4..] == kind {
            if index == 0 {
                return Some(pos + prefix..pos + size);
            }
            index -= 1;
        }
        pos += size;
    }
    None
}

// 任意包边界只保留一个重叠窗。每次从绝对帧号换算采样点，避免非整步长的漂移。
struct Stream {
    rate: u64,
    limit: u64,
    position: u64,
    frame: u64,
    samples: Vec<[f32; 2]>,
    bands: Vec<u32>,
    spectrum: Spectrum,
    phrases: Phrases,
}

impl Stream {
    fn new(rate: u32, duration: u64) -> Self {
        let spectrum = Spectrum::new(rate);
        let rate = u64::from(rate);
        Self {
            rate,
            limit: duration * rate / 1000,
            position: 0,
            frame: 0,
            samples: Vec::with_capacity(spectrum.fft.size()),
            bands: Vec::new(),
            spectrum,
            phrases: Phrases::default(),
        }
    }

    fn elapsed(&self) -> u64 {
        (self.position * 1000 + self.rate / 2) / self.rate
    }

    fn window_end(&self) -> u64 {
        (self.frame * HOP_MS * self.rate + 500) / 1000 + self.spectrum.fft.size() as u64 / 2
    }

    fn advance(&mut self) {
        self.samples.resize(self.spectrum.fft.size(), [0.0; 2]);
        let (level, jump, bands) = self.spectrum.measure(&self.samples);
        // 时间戳跳变保留空档。每 20 ms 只记一个位图，半小时最多 360 KB。
        self.bands.resize(self.frame as usize, 0);
        self.bands.push(bands);
        self.phrases.observe(self.frame, level, jump);
        let end = self.window_end();
        self.frame += 1;
        let hop = (self.window_end() - end) as usize;
        self.samples.drain(..hop);
    }

    fn push(&mut self, start: i64, left: &[f32], right: &[f32]) {
        let end = (start + left.len() as i64).clamp(0, self.limit as i64) as u64;
        let mut pos = start.max(self.position as i64) as u64;
        if pos >= end {
            return;
        }
        let size = self.spectrum.fft.size() as u64;
        if pos > self.position + 2 * size {
            // 长时间戳跳变只补齐旧窗与一个静音窗，跳过中间空白。
            while self.window_end() < self.position + 2 * size {
                self.advance();
            }
            self.samples.clear();
            self.frame = (pos - size / 2) * 1000 / (HOP_MS * self.rate);
        }
        while self.window_end() <= pos {
            self.advance();
        }
        self.samples
            .resize((size + pos - self.window_end()) as usize, [0.0; 2]);
        while pos < end {
            let until = end.min(self.window_end());
            let range = (pos as i64 - start) as usize..(until as i64 - start) as usize;
            self.samples.extend(
                left[range.clone()]
                    .iter()
                    .zip(&right[range])
                    .map(|(&l, &r)| [l, r]),
            );
            pos = until;
            if pos == self.window_end() {
                self.advance();
            }
        }
        self.position = end;
    }

    fn finish(mut self) -> Audio {
        let duration = self.elapsed();
        while self.frame * HOP_MS < duration {
            self.advance();
        }
        self.phrases.finish(duration);
        Audio {
            cues: self.phrases.cues,
            bands: self.bands,
        }
    }
}

struct Spectrum {
    fft: Fft,
    bin_hz: f64,
    window: Vec<f32>,
    bins: Vec<Complex>,
    amplitudes: Vec<f64>,
    peaks: Vec<(f64, f64)>,
    previous_power: f64,
    previous_change: f64,
}

impl Spectrum {
    fn new(rate: u32) -> Self {
        let size = 1 << (f64::from(rate) * 0.032).log2().round() as u32;
        let bin_hz = f64::from(rate) / size as f64;
        let last = (size / 2 - 1).min((3500.0 / bin_hz) as usize);
        let window = (0..size)
            .map(|i| {
                let angle = std::f64::consts::TAU * i as f64 / size as f64;
                ((1.0 - angle.cos()) * 0.5) as f32
            })
            .collect();
        Self {
            fft: Fft::new(size),
            bin_hz,
            window,
            bins: vec![Complex::default(); size],
            amplitudes: vec![0.0; last + 2],
            peaks: Vec::with_capacity(last / 2 + 1),
            previous_power: 0.0,
            previous_change: 0.0,
        }
    }

    fn measure(&mut self, samples: &[[f32; 2]]) -> (f64, f64, u32) {
        // 实部放中置、虚部放侧向，一次复数 FFT 解出两路频谱。
        let (mut left, mut right) = (false, false);
        for ((bin, &[l, r]), &w) in self.bins.iter_mut().zip(samples).zip(&self.window) {
            left |= l != 0.0;
            right |= r != 0.0;
            *bin = Complex::new((l + r) * w, (l - r) * w);
        }
        if !left && !right {
            self.previous_power = 0.0;
            self.previous_change = 0.0;
            return (0.0, 0.0, 0);
        }
        self.fft.fft_inplace(&mut self.bins);
        let size = self.fft.size();
        let mut power = 0.0;
        let mut overlap = 0.0;
        let energy = |z: Complex| f64::from(z.re).powi(2) + f64::from(z.im).powi(2);
        for i in 1..self.amplitudes.len() - 1 {
            let a = self.bins[i];
            let b = self.bins[size - i].conj();
            // 单侧静音按单声道处理，避免把中置与侧向能量完全相消。
            let side = if left && right { energy(a - b) } else { 0.0 };
            let value = (energy(a + b) - side).max(0.0).sqrt() / size as f64
                * (i as f64 * self.bin_hz / 250.0).min(1.0);
            power += value * value;
            overlap += value * self.amplitudes[i];
            self.amplitudes[i] = value;
        }
        let change = if power > 0.0 && self.previous_power > 0.0 {
            1.0 - overlap / (power * self.previous_power).sqrt()
        } else {
            0.0
        };
        let jump = self.previous_change + change;
        self.previous_power = power;
        self.previous_change = change;
        // 相邻帧不相关时，谱峰可能只是两路随机噪声相减的结果。
        let level = if change < 0.5 && power > 1e-6 {
            self.harmonic_level(power)
        } else {
            0.0
        };
        // 复用同一次 FFT，按 100 Hz 分组，仅保留 200–3400 Hz 内显著频带是否出现。
        let mut bands = 0;
        if power > 1e-6 {
            let threshold = power.sqrt() * 0.13;
            for (i, &amplitude) in self.amplitudes.iter().enumerate() {
                if amplitude > threshold {
                    let band = (i as f64 * self.bin_hz / 100.0) as u32;
                    if (2..34).contains(&band) {
                        bands |= 1 << (band - 2);
                    }
                }
            }
        }
        (level, jump, bands)
    }

    fn harmonic_level(&mut self, power: f64) -> f64 {
        self.peaks.clear();
        let threshold = power.sqrt() * 0.1;
        for (i, triple) in self.amplitudes.windows(3).enumerate() {
            let (a, b, c) = (triple[0], triple[1], triple[2]);
            if b >= threshold && b >= a && b > c {
                let bin = (i + 1) as f64 + 0.5 * (c - a) / (2.0 * b - a - c);
                self.peaks.push((bin * self.bin_hz, b * b));
            }
        }
        if !self.peaks.iter().any(|&(_, weight)| weight > power * 0.11) {
            return 0.0;
        }
        let mut best: f64 = 0.0;
        for &(peak, _) in &self.peaks {
            if peak > 1700.0 {
                break;
            }
            for n in 1..=3 {
                let base = peak / n as f64;
                if !(80.0..=600.0).contains(&base) {
                    continue;
                }
                let (mut sum, mut count, mut highest) = (0.0, 0, 0.0);
                for &(hz, weight) in &self.peaks {
                    let h = (hz / base).round();
                    if h > 14.0 {
                        break;
                    }
                    if h >= 1.0 && (hz - h * base).abs() <= self.bin_hz * 0.4 + hz * 0.012 {
                        count += 1;
                        sum += weight;
                        highest = hz;
                    }
                }
                // 至少两个谐波。缺少低次谐波时需更多峰，低基频还需有中频成分。
                let min_hz = if base < 120.0 { 500.0 } else { 340.0 };
                let required = if n == 3 { 3 } else { 2 };
                let fraction = if count == 2 { 0.4 } else { 0.26 };
                if highest >= min_hz && count >= required && sum > power * fraction {
                    best = best.max(sum);
                }
            }
        }
        best.sqrt()
    }
}

#[derive(Default)]
struct Phrases {
    cues: Vec<VocalCue>,
    start: u64,
    last: u64,
    active: u64,
    valley: f64,
    recent: f64,
    strength: f64,
}

impl Phrases {
    fn observe(&mut self, frame: u64, level: f64, jump: f64) {
        if level <= 0.0 {
            return;
        }
        let gap = if self.active == 0 {
            25
        } else {
            frame - self.last - 1
        };
        let rise = 1.0 - self.valley / level;
        let reattack =
            gap >= 3 || (rise > 0.55 && level > self.recent * 1.35) || (gap > 0 && jump > 0.5);
        if gap >= PAUSE_FRAMES {
            self.finish(frame * HOP_MS);
            self.start = frame;
            self.strength = 0.65 + 0.3 * (gap as f64 / 25.0).min(1.0);
            self.valley = level;
        } else if self.active < MIN_VOICED && gap >= MIN_VOICED {
            // 不跨停顿累计孤立的脉冲。
            self.start = frame;
            self.active = 0;
            self.valley = level;
        } else if frame - self.start >= REATTACK_FRAMES && self.active >= MIN_VOICED && reattack {
            self.finish(frame * HOP_MS);
            self.start = frame;
            self.strength = 0.35
                + 0.28
                    * (gap as f64 / PAUSE_FRAMES as f64)
                        .max(rise)
                        .max(jump)
                        .min(1.0);
            self.valley = level;
        }
        self.active += 1;
        self.last = frame;
        self.recent = level;
        self.valley = level.min(self.valley * 1.12);
    }

    fn finish(&mut self, duration: u64) {
        let end = (self.last * HOP_MS + HOP_MS / 2).min(duration);
        if self.active >= MIN_VOICED {
            self.cues.push(VocalCue {
                time: (self.start * HOP_MS).saturating_sub(HOP_MS / 2),
                end,
                strength: self.strength,
            });
        } else if self.strength < 0.65 {
            // 不足 100 ms 的再起音并回上一段。
            if let Some(previous) = self.cues.last_mut() {
                previous.end = end;
            }
        }
        self.active = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f64::consts::TAU;

    fn vowel(t: f64, hz: f64) -> f32 {
        let x = TAU * hz * t;
        (0.23
            * (x.sin() + 0.63 * (2.0 * x).sin() + 0.34 * (3.0 * x).sin() + 0.25 * (6.0 * x).sin()))
            as f32
    }

    fn phrases(t: f64) -> f32 {
        if (0.45..1.3).contains(&t) {
            vowel(t, 170.0)
        } else if (1.86..2.63).contains(&t) {
            0.5 * vowel(t, 236.0)
        } else {
            0.0
        }
    }

    fn analyze(rate: u32, mut sample: impl FnMut(f64) -> (f32, f32)) -> Vec<VocalCue> {
        let mut stream = Stream::new(rate, 3000);
        // 包边界既不对齐 FFT 窗，也不对齐 20 ms 步长。
        let (mut l, mut r) = ([0.0; 347], [0.0; 347]);
        for start in (0..rate as usize * 3).step_by(l.len()) {
            for i in 0..l.len() {
                (l[i], r[i]) = sample((start + i) as f64 / f64::from(rate));
            }
            stream.push(start as i64, &l, &r);
            assert!(stream.samples.len() <= stream.spectrum.fft.size());
        }
        stream.finish().cues
    }

    #[test]
    fn locates_phrases_across_packet_boundaries() {
        for rate in [8000, 11025, 16000, 22050, 44100, 48000] {
            let cues = analyze(rate, |t| (phrases(t), phrases(t)));
            assert_eq!(cues.len(), 2, "{rate} Hz: {cues:?}");
            for (cue, (start, end)) in cues.iter().zip([(450, 1300), (1860, 2630)]) {
                assert!(cue.time.abs_diff(start) <= 40 && cue.end.abs_diff(end) <= 40);
                assert!((0.65..=1.0).contains(&cue.strength));
            }
        }
    }

    #[test]
    fn keeps_center_and_single_sided_audio() {
        let stereo = Channels::FRONT_LEFT | Channels::FRONT_RIGHT;
        assert_eq!(front_channels(stereo), (0, 1));
        assert_eq!(front_channels(stereo | Channels::FRONT_CENTRE), (2, 2));
        let mixed = analyze(16000, |t| {
            (phrases(t) + vowel(t, 105.0), phrases(t) - vowel(t, 105.0))
        });
        assert_eq!(mixed.len(), 2);
        assert!(mixed[0].time.abs_diff(450) <= 50 && mixed[1].time.abs_diff(1860) <= 50);
        assert_eq!(analyze(16000, |t| (0.0, phrases(t))).len(), 2);
        assert!(analyze(16000, |t| (phrases(t), -phrases(t))).is_empty());
    }

    #[test]
    fn ignores_silence_noise_pulses_and_pure_tones() {
        let mut seed = 99_u32;
        let mut noise = || {
            seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
            seed as f32 / 4294967296.0 - 0.5
        };
        assert!(analyze(16000, |_| (0.0, 0.0)).is_empty());
        assert!(analyze(16000, |_| (noise(), noise())).is_empty());
        assert!(analyze(22050, |_| (noise(), 0.0)).is_empty());
        let pulse = |t| {
            if t % 0.18 < 0.04 {
                vowel(t, 170.0)
            } else {
                0.0
            }
        };
        assert!(analyze(16000, |t| (pulse(t), 0.0)).is_empty());
        assert!(analyze(16000, |t| ((TAU * 413.0 * t).sin() as f32, 0.0)).is_empty());
        assert!(analyze(16000, |t| {
            let drum = (-30.0 * (t % 0.3)).exp() as f32
                * (0.4 * (TAU * 83.0 * t).sin() as f32 + 0.15 * noise());
            (drum, drum)
        })
        .is_empty());
    }

    #[test]
    fn keeps_short_reattacks_weaker_than_pauses() {
        let cues = analyze(16000, |t| {
            let level = if (1.85..2.1).contains(&t) { 0.15 } else { 1.0 };
            let v = level * vowel(t, if t < 1.1 { 180.0 } else { 280.0 });
            (v, v)
        });
        assert_eq!(cues.len(), 3);
        assert!(cues[0].time == 0 && cues[0].strength >= 0.65);
        for (pair, start) in cues.windows(2).zip([1100, 2100]) {
            assert!(pair[0].end <= pair[1].time && pair[1].time.abs_diff(start) <= 40);
            assert!((0.35..0.65).contains(&pair[1].strength));
        }
        assert!(cues[2].end <= 3000);
    }

    #[test]
    fn trims_overlaps_and_skips_long_timestamp_gaps() {
        let packet: Vec<_> = (0..8000)
            .map(|i| vowel(i as f64 / 16000.0, 170.0))
            .collect();
        let mut stream = Stream::new(16000, MAX_MS);
        stream.push(-1600, &packet, &packet);
        stream.push(-1600, &packet, &packet);
        stream.push(stream.limit as i64 - 4800, &packet, &packet);
        let audio = stream.finish();
        assert_eq!(audio.bands.len(), (MAX_MS / HOP_MS) as usize);
        assert!(audio.bands[100..audio.bands.len() - 100]
            .iter()
            .all(|&b| b == 0));
        let cues = audio.cues;
        assert_eq!(cues.len(), 2);
        assert!(cues[0].time == 0 && cues[0].end.abs_diff(400) <= 40);
        assert!(cues[1].time.abs_diff(MAX_MS - 300) <= 40 && cues[1].end <= MAX_MS);
    }

    #[test]
    fn compensates_delay_and_priming_but_rejects_invalid_edits() {
        let mut data = [0_u32, 2, 750, u32::MAX, 65536, 2000, 1024, 65536]
            .into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>();
        let tick = 1.0 / 48000.0;
        assert_eq!(edit_offset(&data, 1000, tick), Some(0.75 - 1024.0 * tick));
        assert_eq!(edit_offset(&data, 0, tick), None);
        assert_eq!(edit_offset(&data[..24], 1000, tick), None);
        data[8..12].fill(255);
        assert_eq!(edit_offset(&data, 1000, tick), None);
        let long = [0x01000000_u32, 1, 0, 1000, 0, 1024, 65536]
            .into_iter()
            .flat_map(u32::to_be_bytes)
            .collect::<Vec<_>>();
        assert_eq!(edit_offset(&long, 1000, tick), Some(-1024.0 * tick));
    }
}
