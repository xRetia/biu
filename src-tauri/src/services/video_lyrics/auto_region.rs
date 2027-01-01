//! 只在正式识别前探测少量画面。各帧独立分行，按字色、行高和基线投票。
use std::path::Path;

use super::{
    frames::{self, Contrast, Region},
    lines::{self, Tone},
    reader,
};

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq)]
pub(super) struct Selection {
    pub region: Region,
    pub contrast: Contrast,
    /// 歌词所在的一至两行，供逐帧跟踪时优先查看。单位是整幅画面的百分比。
    #[serde(skip)]
    pub rows: [Option<Place>; 2],
}

/// 一行字的中心和高度。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Place {
    pub mid: f64,
    pub height: f64,
}

#[derive(Clone, Copy)]
struct Row {
    contrast: Contrast,
    // 使用画面百分比，允许视频中途改变分辨率。
    mid: f64,
    height: f64,
    width: f64,
    ink: [u32; 16],
}

impl Row {
    fn matches(&self, other: &Self) -> bool {
        self.contrast == other.contrast
            && (self.mid - other.mid).abs() <= (self.height.min(other.height) * 0.5).max(1.0)
            && self.height.max(other.height) <= 1.8 * self.height.min(other.height)
    }

    fn changed(&self, other: &Self) -> bool {
        if (self.width - other.width).abs() >= 2.0 {
            return true;
        }
        let mut diff = 0;
        let mut sum = 0;
        for (a, b) in self.ink.into_iter().zip(other.ink) {
            diff += a.abs_diff(b);
            sum += a + b;
        }
        diff * 5 > sum
    }
}

fn observe(image: &image::GrayImage) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    let unit = 100.0 / image.height() as f64;
    let faint = frames::faint_cutoffs(image.as_raw(), 165).map(|c| Tone::Bright(c[0]));
    let tones = [
        (Contrast::Light, Some(Tone::BRIGHT)),
        (Contrast::Light, faint),
        (Contrast::Dark, Some(Tone::DARK)),
    ];
    for (contrast, tone) in tones {
        for row in tone.into_iter().flat_map(|t| lines::probe(image, t)) {
            let mid = (row.top + row.bottom) as f64 * unit / 2.0;
            // 两种浅色阈值可能认出同一行，不重复计入。
            if rows
                .iter()
                .any(|r| r.contrast == contrast && (r.mid - mid).abs() * 2.0 < r.height)
            {
                continue;
            }
            rows.push(Row {
                contrast,
                mid,
                height: (row.bottom - row.top) as f64 * unit,
                width: 100.0 * row.width as f64 / image.width() as f64,
                ink: row.ink,
            });
        }
    }
    rows
}

fn select(frames: &[Vec<Row>], fallback: Region) -> Option<Selection> {
    let mut tracks = Vec::new();
    for seed in frames.iter().flatten() {
        // 同一帧的多个部件或双语行不能为同一位置重复计票。
        let votes: Vec<_> = frames
            .iter()
            .filter_map(|frame| frame.iter().find(|row| seed.matches(row)))
            .collect();
        if votes.len() < frames.len().div_ceil(3).max(2) {
            continue;
        }
        let changing = votes.iter().any(|row| seed.changed(row));
        // 多处换词比常驻片名更有辨识度。票数相近时优先常见的下方浅色字幕。
        let score = votes.len() * 4
            + usize::from(changing) * 28
            + usize::from(seed.mid >= 70.0) * 2
            + usize::from(seed.contrast == Contrast::Light);
        let top = votes
            .iter()
            .map(|r| r.mid - r.height / 2.0)
            .fold(100.0, f64::min);
        let bottom = votes
            .iter()
            .map(|r| r.mid + r.height / 2.0)
            .fold(0.0, f64::max);
        tracks.push((score, seed, top, bottom));
    }
    let &(_, best, mut top, mut bottom) = tracks.iter().max_by_key(|t| t.0)?;
    let place = |row: &Row| Place {
        mid: row.mid,
        height: row.height,
    };
    let mut rows = [Some(place(best)), None];
    // 合并相邻的双语两行。较远的片名、进度条仍留在选框之外。
    let pair = tracks
        .iter()
        .filter(|&&(_, row, a, b)| {
            row.contrast == best.contrast
                && (b <= top || a >= bottom)
                && (row.mid - best.mid).abs() <= (best.height.max(row.height) * 2.5).min(14.0)
        })
        .max_by_key(|t| t.0);
    if let Some(&(_, row, a, b)) = pair {
        rows[1] = Some(place(row));
        top = top.min(a);
        bottom = bottom.max(b);
    }
    // 两行稳定共现时贴近这两行，减少片头标志、动态标题混入。小号副行也能获得更多有效像素。
    let region = if pair.is_none()
        && fallback.x <= 4.0
        && fallback.x + fallback.width >= 96.0
        && fallback.height <= 30.0
        && top >= fallback.y + 1.0
        && bottom <= fallback.y + fallback.height - 1.0
    {
        // 已覆盖下方歌词的默认选框保留原采样比例及二值化阈值。
        fallback
    } else {
        let height = (bottom - top + best.height.max(6.0)).clamp(16.0, 100.0);
        let y = ((top + bottom - height) / 2.0).clamp(0.0, 100.0 - height);
        Region {
            x: 2.0,
            y,
            width: 96.0,
            height,
        }
    };
    Some(Selection {
        region,
        contrast: best.contrast,
        rows,
    })
}

pub(super) fn detect(path: &Path, fallback: Region) -> Option<Selection> {
    let mut frames = Vec::new();
    // 某些容器可顺序播放但不支持跳转，探测失败仍可用原选框正常提取。
    reader::probe(path, |w, h, stride, plane| {
        frames.push(observe(&frames::probe_image(w, h, stride, plane)?));
        Ok(())
    })
    .ok()?;
    select(&frames, fallback)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma};

    const DEFAULT: Region = Region {
        x: 4.0,
        y: 68.0,
        width: 92.0,
        height: 30.0,
    };

    fn frame(light: bool, rows: &[(u32, u32)]) -> Vec<Row> {
        let (ink, paper) = if light { (235, 16) } else { (16, 235) };
        let mut image = GrayImage::from_pixel(640, 360, Luma([paper]));
        for &(top, count) in rows {
            let left = (640 - count * 24) / 2;
            for i in 0..count {
                for y in 0..22 {
                    for x in 0..18 {
                        if !(2..16).contains(&x) || !(2..20).contains(&y) || (10..12).contains(&y) {
                            image[(left + i * 24 + x, top + y)][0] = ink;
                        }
                    }
                }
            }
        }
        observe(&image)
    }

    #[test]
    fn preserves_the_default_lower_crop_and_finds_light_or_dark_text_elsewhere() {
        for (top, light) in [
            (290, true),
            (5, false),
            (172, true),
            (166, false),
            (336, true),
        ] {
            let frames = [4, 5, 9].map(|n| frame(light, &[(top, n)]));
            let found = select(&frames, DEFAULT).unwrap();
            let region = found.region;
            assert_eq!(
                found.contrast,
                if light {
                    Contrast::Light
                } else {
                    Contrast::Dark
                }
            );
            assert!(region.y >= 0.0 && region.y + region.height <= 100.0);
            assert!(region.y <= top as f64 / 3.6);
            assert!(region.y + region.height >= (top + 22) as f64 / 3.6);
            if top == 290 {
                assert_eq!(region, DEFAULT);
            }
        }
    }

    #[test]
    fn changing_bilingual_subtitles_beat_a_constant_lower_title() {
        let mut frames = vec![frame(true, &[(298, 12)])];
        for n in [4, 8, 6] {
            frames.push(frame(true, &[(120, n), (160, n + 1), (298, 12)]));
        }
        let region = select(&frames, DEFAULT).unwrap().region;
        assert!(region.y < 120.0 / 3.6);
        assert!(region.y + region.height > 182.0 / 3.6);
        assert!(region.y + region.height < 298.0 / 3.6);
    }

    #[test]
    fn blank_frames_and_unrelated_single_sightings_leave_the_caller_in_control() {
        assert!(select(&[], DEFAULT).is_none());
        let blank = frame(true, &[]);
        let candidates = frame(true, &[(165, 6), (205, 7)]);
        assert!(!candidates.is_empty());
        assert!(select(&[blank, candidates, frame(false, &[(165, 8)])], DEFAULT).is_none());
    }
}
