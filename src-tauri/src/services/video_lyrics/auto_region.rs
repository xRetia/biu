//! 只在正式识别前探测少量画面。各帧独立分行，按字色、行高和基线投票。
use std::path::Path;

use super::{
    frames::{self, Contrast, Region},
    lines::{self, Layout, Tone},
    reader,
};

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone, Copy, PartialEq)]
pub(super) struct Selection {
    pub region: Region,
    pub contrast: Contrast,
    /// 竖排字幕。区域仍按原画面给出。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub vertical: bool,
    /// 歌词所在的一至两行，供逐帧跟踪时优先查看。单位是整幅画面的百分比，竖排时以转置后的选区为准。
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

fn observe(image: &image::GrayImage, layout: Layout) -> Vec<Row> {
    let mut rows: Vec<Row> = Vec::new();
    let unit = 100.0 / image.height() as f64;
    let faint = frames::faint_cutoffs(image.as_raw(), 165).map(|c| Tone::Bright(c[0]));
    let tones = [
        (Contrast::Light, Some(Tone::BRIGHT)),
        (Contrast::Light, faint),
        (Contrast::Dark, Some(Tone::DARK)),
    ];
    for (contrast, tone) in tones {
        for row in tone
            .into_iter()
            .flat_map(|t| lines::probe(image, t, layout))
        {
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

/// 这一行的位置上有多少个画面出现了符合条件的字。
fn sightings(frames: &[Vec<Row>], place: Place, wanted: impl Fn(&Row) -> bool) -> usize {
    let inside = |r: &Row| (r.mid - place.mid).abs() <= place.height * 0.5 && wanted(r);
    frames.iter().filter(|f| f.iter().any(inside)).count()
}

// 竖排字幕的画面先转置，再按一行来找。level 是没有转置的画面里不要求居中的各行，shape 是原画面高与宽之比。
fn select_vertical(frames: &[Vec<Row>], level: &[Vec<Row>], shape: f64) -> Option<Selection> {
    // 转置后的百分比以画面宽度为准，换算成和横排相同的像素余量。
    let turned = select(frames, None, shape)?;
    // 画面里的竖线条比横排更容易凑成一列，至少一半画面在同一列有字才算。
    let column = turned.rows[0]?;
    let seen = sightings(frames, column, |_| true);
    if seen * 2 < frames.len() {
        return None;
    }
    // 靠左或靠右的两三行横排短句，各行同一个位置的字也会上下对齐。竖排的一列通常有四个字以上，
    // 横着看也不会总在同一高度出现三个字以上的一行。
    let inside = |r: &&Row| {
        r.contrast == turned.contrast && (r.mid - column.mid).abs() <= column.height * 0.5
    };
    let found: Vec<&Row> = frames
        .iter()
        .filter_map(|f| f.iter().find(inside))
        .collect();
    // 一直不变的是封面上竖写的歌名，不是歌词。
    if !found.iter().any(|row| row.changed(found[0])) {
        return None;
    }
    let long = |r: &Row| r.width * shape >= 3.5 * r.height;
    if sightings(frames, column, long) * 2 < seen {
        return None;
    }
    let wide = |r: &&Row| r.width >= 3.0 * r.height * shape;
    let level: Vec<Vec<Row>> = level
        .iter()
        .map(|rows| rows.iter().filter(wide).copied().collect())
        .collect();
    // 一直不变的横排是角落里的歌名或水印，不能说明字幕是横排。
    let moving = |at: usize, row: &Row| {
        let others = level.iter().enumerate().filter(|(i, _)| *i != at);
        let mut same = others
            .flat_map(|(_, rows)| rows)
            .filter(|r| r.matches(row))
            .peekable();
        same.peek().is_none() || same.any(|r| r.changed(row))
    };
    let level: Vec<Vec<Row>> = level
        .iter()
        .enumerate()
        .map(|(i, rows)| rows.iter().filter(|r| moving(i, r)).copied().collect())
        .collect();
    // 行数时多时少的横排，高度也跟着变。同一画面有两行以上就不是竖排。
    // 描边的字会按深浅各找到一次，同一高度只算一行。
    let single = |rows: &Vec<Row>| {
        let apart = |r: &Row| (r.mid - rows[0].mid).abs() > rows[0].height * 0.5;
        !rows.iter().any(apart)
    };
    if level.iter().filter(|rows| !single(rows)).count() * 2 >= seen {
        return None;
    }
    let across = select(&level, None, 1.0).and_then(|s| s.rows[0]);
    if across.is_some_and(|row| sightings(&level, row, |_| true) >= seen) {
        return None;
    }
    let Region { y, height, .. } = turned.region;
    let within = |row: Place| Place {
        mid: (row.mid - y) / height * 100.0,
        height: row.height / height * 100.0,
    };
    Some(Selection {
        region: Region {
            x: y,
            y: turned.region.x,
            width: height,
            height: turned.region.width,
        },
        contrast: turned.contrast,
        vertical: true,
        rows: turned.rows.map(|row| row.map(within)),
    })
}

fn select(frames: &[Vec<Row>], fallback: Option<Region>, shape: f64) -> Option<Selection> {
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
    let usable = fallback.filter(|area| {
        pair.is_none()
            && area.x <= 4.0
            && area.x + area.width >= 96.0
            && area.height <= 30.0
            && top >= area.y + 1.0
            && bottom <= area.y + area.height - 1.0
    });
    // 已覆盖下方歌词的默认选框保留原采样比例及二值化阈值。
    let region = usable.unwrap_or_else(|| {
        let height = (bottom - top + best.height.max(6.0 * shape)).clamp(16.0 * shape, 100.0);
        let y = ((top + bottom - height) / 2.0).clamp(0.0, 100.0 - height);
        Region {
            x: 2.0,
            y,
            width: 96.0,
            height,
        }
    });
    Some(Selection {
        region,
        contrast: best.contrast,
        vertical: false,
        rows,
    })
}

/// 转置画面，竖排的一列成为横躺的一行，底色和正式识别时一样处理。
fn turned(image: &image::GrayImage) -> Option<image::GrayImage> {
    let whole = Region {
        x: 0.0,
        y: 0.0,
        width: 100.0,
        height: 100.0,
    };
    let (w, h) = image.dimensions();
    let mut out = Vec::new();
    let (w, h) = frames::transpose(whole, w, h, w as usize, image.as_raw(), &mut out).ok()?;
    image::GrayImage::from_raw(w, h, out)
}

/// 竖排只有增强识别能读，没有安装增强包时不查找。
pub(super) fn detect(path: &Path, fallback: Region, enhanced: bool) -> Option<Selection> {
    let mut images = Vec::new();
    // 某些容器可顺序播放但不支持跳转，探测失败仍可用原选框正常提取。
    reader::probe(path, |w, h, stride, plane| {
        images.push(frames::probe_image(w, h, stride, plane)?);
        Ok(())
    })
    .ok()?;
    let frames: Vec<_> = images.iter().map(|i| observe(i, Layout::Centred)).collect();
    let vertical = || {
        // 横排找不到时再试竖排，不增加普通视频的负担。
        let first = images.first().filter(|_| enhanced)?;
        let shape = first.height() as f64 / first.width() as f64;
        let columns: Vec<_> = images
            .iter()
            .filter_map(|i| Some(observe(&turned(i)?, Layout::Column)))
            .collect();
        let level: Vec<_> = images.iter().map(|i| observe(i, Layout::Free)).collect();
        select_vertical(&columns, &level, shape)
    };
    select(&frames, Some(fallback), 1.0).or_else(vertical)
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
        observe(&drawn(640, 360, light, rows, None), Layout::Centred)
    }

    /// start 为空时每行居中。
    fn drawn(
        width: u32,
        height: u32,
        light: bool,
        rows: &[(u32, u32)],
        start: Option<u32>,
    ) -> GrayImage {
        let (ink, paper) = if light { (235, 16) } else { (16, 235) };
        let mut image = GrayImage::from_pixel(width, height, Luma([paper]));
        for &(top, count) in rows {
            let left = start.unwrap_or((width - count * 24) / 2);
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
        image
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
            let found = select(&frames, Some(DEFAULT), 1.0).unwrap();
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
        let region = select(&frames, Some(DEFAULT), 1.0).unwrap().region;
        assert!(region.y < 120.0 / 3.6);
        assert!(region.y + region.height > 182.0 / 3.6);
        assert!(region.y + region.height < 298.0 / 3.6);
    }

    #[test]
    fn a_column_of_text_is_found_after_turning() {
        // 转置后的画面：竖排的字落在靠上的同一行。
        let turned = |n| {
            observe(
                &drawn(360, 640, false, &[(30, n)], Some(16)),
                Layout::Column,
            )
        };
        let frames: Vec<_> = [5, 7, 9, 6].map(turned).into();
        let found = select_vertical(&frames, &[], 360.0 / 640.0).unwrap();
        assert!(found.vertical && found.contrast == Contrast::Dark);
        let Region { x, width, .. } = found.region;
        assert!(
            x <= 30.0 / 6.4 && x + width >= 52.0 / 6.4 && width < 12.0,
            "{x} {width}"
        );
        let row = found.rows[0].unwrap();
        assert!((x + row.mid * width / 100.0 - 41.0 / 6.4).abs() < 0.5);
        // 每个画面都是同一列字，是竖写的歌名。
        let title: Vec<_> = (0..4).map(|_| frames[0].clone()).collect();
        assert!(select_vertical(&title, &[], 360.0 / 640.0).is_none());
        // 角落里一直不变的横排歌名不影响。
        let corner = drawn(640, 360, true, &[(20, 6)], Some(16));
        let corner: Vec<_> = (0..4).map(|_| observe(&corner, Layout::Free)).collect();
        assert!(corner.iter().all(|rows| !rows.is_empty()));
        assert!(select_vertical(&frames, &corner, 360.0 / 640.0).is_some());
        // 只有少数画面在这一列有字，不算竖排字幕。
        let mut few = frames.clone();
        few.extend((0..5).map(|_| Vec::new()));
        assert!(select_vertical(&few, &[], 360.0 / 640.0).is_none());

        // 每列只有两三个字，多半是靠边的两三行横排短句上下对齐。
        let mut short = frames.clone();
        for row in short.iter_mut().flatten() {
            row.width = 3.0 * row.height / (360.0 / 640.0);
        }
        assert!(select_vertical(&short, &[], 360.0 / 640.0).is_none());
        // 行数更多时，横着看每个画面都在同一高度有字。
        for rows in [
            &[(190, 5), (220, 6), (250, 5)][..],
            &[(160, 5), (190, 6), (220, 4), (250, 7), (280, 5)],
        ] {
            let images = [0, 1, 2, 3].map(|n| {
                let rows: Vec<_> = rows.iter().map(|&(top, count)| (top, count + n)).collect();
                drawn(640, 360, true, &rows, Some(16))
            });
            let columns = images
                .each_ref()
                .map(|i| observe(&super::turned(i).unwrap(), Layout::Column));
            assert!(columns.iter().all(|c| !c.is_empty()));
            let level = images.each_ref().map(|i| observe(i, Layout::Free));
            assert!(select_vertical(&columns, &level, 360.0 / 640.0).is_none());
        }
        // 靠左的横排有时四行、有时五行，每行的高度都不固定。
        let images = [(124, 0), (109, 1), (124, 2), (109, 3)].map(|(top, n)| {
            let count = if top == 124 { 4 } else { 5 };
            let rows: Vec<_> = (0..count)
                .map(|i| (top + i * 30, 5 + (i + n) % 4))
                .collect();
            drawn(640, 360, true, &rows, Some(16))
        });
        let columns = images
            .each_ref()
            .map(|i| observe(&super::turned(i).unwrap(), Layout::Column));
        assert!(columns.iter().all(|c| !c.is_empty()));
        let level = images.each_ref().map(|i| observe(i, Layout::Free));
        assert!(select_vertical(&columns, &level, 360.0 / 640.0).is_none());
    }

    #[test]
    fn blank_frames_and_unrelated_single_sightings_leave_the_caller_in_control() {
        assert!(select(&[], Some(DEFAULT), 1.0).is_none());
        let blank = frame(true, &[]);
        let candidates = frame(true, &[(165, 6), (205, 7)]);
        assert!(!candidates.is_empty());
        assert!(select(
            &[blank, candidates, frame(false, &[(165, 8)])],
            Some(DEFAULT),
            1.0
        )
        .is_none());
    }
}
