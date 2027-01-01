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
    /// 歌词可能出现的各行，供逐帧跟踪时优先查看。单位是整幅画面的百分比，竖排时以转置后的选区为准。
    /// 多数字幕有固定的一至两行；整块居中的字幕有三处：单独一行时，和分成两行时的上下行，
    /// 旁边可能还有一行译文。
    #[serde(skip)]
    pub rows: [Option<Place>; 4],
}

/// 一行字的中心和高度。
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Place {
    pub mid: f64,
    pub height: f64,
}

impl Place {
    /// 各个画面里的同一行，取高度居中的一次。旁边的图案只会让一行显得更高，位置也跟着偏。
    fn typical(rows: &[&Row]) -> Option<Self> {
        let mut rows = rows.to_vec();
        rows.sort_by(|a, b| a.height.total_cmp(&b.height));
        rows.get(rows.len().saturating_sub(1) / 2).map(|row| Self {
            mid: row.mid,
            height: row.height,
        })
    }

    fn top(&self) -> f64 {
        self.mid - self.height / 2.0
    }

    fn bottom(&self) -> f64 {
        self.mid + self.height / 2.0
    }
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

/// 取样位置，占全片时长的百分比。
const PROBES: [u64; 8] = [12, 23, 34, 45, 56, 67, 78, 89];
/// 间奏长、字幕少的视频，第一轮多半落在没有字的画面上，再到它们之间取一轮。
const MORE: [u64; 8] = [17, 28, 39, 50, 61, 72, 83, 94];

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

/// 整块上下居中的字幕，长句分成两行时各在单行位置的一侧。返回以 seed 为中心的上下两行。
fn split<'a>(frame: &'a [Row], seed: &Row) -> Option<[&'a Row; 2]> {
    let alike = |r: &&Row| {
        r.contrast == seed.contrast && r.height.max(seed.height) <= 1.5 * r.height.min(seed.height)
    };
    let below = |a: &Row, b: &Row| {
        let gap = b.mid - a.mid;
        gap >= seed.height * 0.9
            && gap <= (seed.height * 2.2).min(14.0)
            && ((a.mid + b.mid) / 2.0 - seed.mid).abs() <= (seed.height * 0.25).max(1.0)
    };
    frame.iter().filter(alike).find_map(|a| {
        let b = frame.iter().filter(alike).find(|b| below(a, b))?;
        Some([a, b])
    })
}

/// 这一行的位置上有多少个画面出现了符合条件的字。
fn sightings(frames: &[Vec<Row>], place: Place, wanted: impl Fn(&Row) -> bool) -> usize {
    let inside = |r: &Row| (r.mid - place.mid).abs() <= place.height * 0.5 && wanted(r);
    frames.iter().filter(|f| f.iter().any(inside)).count()
}

// 竖排字幕的画面先转置，再按一行来找。level 是没有转置的画面里不要求居中的各行，shape 是原画面高与宽之比。
fn select_vertical(frames: &[Vec<Row>], level: &[Vec<Row>], shape: f64) -> Option<Selection> {
    // 转置后的百分比以画面宽度为准，换算成和横排相同的像素余量。
    let turned = select(frames, None, Some(shape))?;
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
    let across = select(&level, None, None).and_then(|s| s.rows[0]);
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

// 竖排的画面已经转置，column 是原画面高与宽之比。
fn select(frames: &[Vec<Row>], fallback: Option<Region>, column: Option<f64>) -> Option<Selection> {
    let shape = column.unwrap_or(1.0);
    let mut tracks = Vec::new();
    let least = frames.len().div_ceil(3).clamp(2, 4);
    for seed in frames.iter().flatten() {
        // 同一帧的多个部件或双语行不能为同一位置重复计票。竖排没有选框，也不会分成上下两半。
        let mut votes = Vec::new();
        let mut pairs = Vec::new();
        for frame in frames {
            if let Some(row) = frame.iter().find(|row| seed.matches(row)) {
                votes.push(row);
            } else if let Some(pair) = fallback.and_then(|_| split(frame, seed)) {
                pairs.push(pair);
            }
        }
        let count = votes.len() + pairs.len();
        if count < least {
            continue;
        }
        let changing = !pairs.is_empty() || votes.iter().any(|row| seed.changed(row));
        // 取样加密以后要求的比例降低，一直不变的片名不能算。
        if frames.len() > PROBES.len() && !changing {
            continue;
        }
        // 多处换词比常驻片名更有辨识度。票数相近时优先常见的下方浅色字幕。
        let score = count * 4
            + usize::from(changing) * 28
            + usize::from(seed.mid >= 70.0) * 2
            + usize::from(seed.contrast == Contrast::Light);
        let Some(place) = Place::typical(&votes) else {
            continue;
        };
        votes.extend(pairs.iter().flatten());
        let top = votes
            .iter()
            .map(|r| r.mid - r.height / 2.0)
            .fold(100.0, f64::min);
        let bottom = votes
            .iter()
            .map(|r| r.mid + r.height / 2.0)
            .fold(0.0, f64::max);
        // 上下两行经常一起出现，而不是偶尔有一句太长。
        let steady = pairs.len() >= least;
        let halves = pairs.first().copied();
        tracks.push((score, seed, (top, bottom), halves, steady, changing, place));
    }
    // 紧贴在歌词上方、只占一小段的小字是注音。竖排的在右边，转置以后在下方。
    let ruby = |(row, small): (&Row, Place), (over, large): (&Row, Place)| {
        let gap = if column.is_some() {
            small.top() - large.bottom()
        } else {
            large.top() - small.bottom()
        };
        let narrow = |frame: &Vec<Row>| {
            let small = frame.iter().find(|r| row.matches(r))?;
            let large = frame.iter().find(|r| over.matches(r) && !row.matches(r))?;
            Some(small.width * 3.0 < large.width * 2.0)
        };
        let close = (small.mid < large.mid) != column.is_some() && gap < small.height;
        close && small.height * 2.0 < large.height && {
            let seen: Vec<bool> = frames.iter().filter_map(narrow).collect();
            seen.iter().filter(|&&n| n).count() * 2 > seen.len()
        }
    };
    // 一直不变的是片名。歌词再少也会换，找不到时交给下一轮取样或默认选框。
    let &(_, best, (mut top, mut bottom), halves, steady, _, main) = tracks
        .iter()
        .filter(|t| t.5 && !tracks.iter().any(|o| o.5 && ruby((t.1, t.6), (o.1, o.6))))
        .max_by_key(|t| t.0)?;
    let mut rows = [Some(main), None, None, None];
    if let Some(halves) = halves {
        [rows[1], rows[2]] = halves.map(|half| Place::typical(&[half]));
    }
    let half = |row: &Row| halves.is_some_and(|h| h.iter().any(|x| x.matches(row)));
    let (upper, lower) = (top, bottom);
    // 合并相邻的双语两行。较远的片名、进度条仍留在选框之外。
    let pair = tracks
        .iter()
        .filter(|&&(_, row, (a, b), _, _, changing, place)| {
            // 一直不变的多半是片名，和歌词的范围稍有重叠就不算。
            let apart = if changing || halves.is_some() {
                place.bottom() <= main.top() || place.top() >= main.bottom()
            } else {
                b <= upper || a >= lower
            };
            row.contrast == best.contrast
                // 两行已经齐了，一直不变的片名不算。
                && (changing || !steady)
                // 单独一行时，译文紧跟在这一行旁边，会落在上下两行的范围里。
                && apart
                && !half(row)
                && !ruby((row, place), (best, main))
                && (place.mid - main.mid).abs() <= (main.height.max(place.height) * 2.5).min(14.0)
        })
        .max_by_key(|t| t.0);
    if let Some(&(_, _, (a, b), .., place)) = pair {
        rows[if halves.is_none() { 1 } else { 3 }] = Some(place);
        top = top.min(a);
        bottom = bottom.max(b);
    }
    // 两行稳定共现时贴近这两行，减少片头标志、动态标题混入。小号副行也能获得更多有效像素。
    let usable = fallback.filter(|area| {
        pair.is_none()
            && !steady
            && area.x <= 4.0
            && area.x + area.width >= 96.0
            && area.height <= 30.0
            && top >= area.y + 1.0
            && bottom <= area.y + area.height - 1.0
    });
    // 已覆盖下方歌词的默认选框保留原采样比例及二值化阈值。
    let region = usable.unwrap_or_else(|| {
        // 特别窄长的画面里，下限也不能超过整个画面。
        let height = (bottom - top + best.height.max(6.0 * shape))
            .max(16.0 * shape)
            .min(100.0);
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
    let look = |percents: &[u64]| {
        let (mut images, mut times) = (Vec::new(), Vec::new());
        // 某些容器可顺序播放但不支持跳转，探测失败仍可用原选框正常提取。
        let duration = reader::probe(path, percents, |time, (w, h), stride, plane| {
            images.push(frames::probe_image(w, h, stride, plane)?);
            times.push(time);
            Ok(())
        })
        .ok()?;
        let frames: Vec<_> = images.iter().map(|i| observe(i, Layout::Centred)).collect();
        Some((images, frames, times, duration))
    };
    let (images, frames, times, duration) = look(&PROBES)?;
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
    let again = || {
        // 关键帧很少时两轮会取到同一幅画面，不能重复计票。
        let (_, more, at, _) = look(&MORE)?;
        let fresh = more.into_iter().zip(at).filter(|(_, t)| !times.contains(t));
        let seen = frames.iter().cloned().zip(times.iter().copied());
        let (all, at): (Vec<_>, Vec<_>) = fresh.chain(seen).unzip();
        if all.len() <= PROBES.len() {
            return None;
        }
        // 只在最后才出现的是制作名单。
        let found = select(&all, Some(fallback), None)?;
        let Region { y, height, .. } = found.region;
        let inside = |r: &Row| r.contrast == found.contrast && (y..y + height).contains(&r.mid);
        let early = |(rows, t): (&Vec<Row>, &u64)| t * 4 < duration * 3 && rows.iter().any(inside);
        all.iter().zip(&at).any(early).then_some(found)
    };
    select(&frames, Some(fallback), None)
        .or_else(vertical)
        .or_else(again)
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
            let found = select(&frames, Some(DEFAULT), None).unwrap();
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
        let region = select(&frames, Some(DEFAULT), None).unwrap().region;
        assert!(region.y < 120.0 / 3.6);
        assert!(region.y + region.height > 182.0 / 3.6);
        assert!(region.y + region.height < 298.0 / 3.6);
    }

    #[test]
    fn small_kana_above_a_line_and_a_fixed_title_are_not_a_second_line() {
        let row = |mid: f64, height: f64, width: f64| Row {
            contrast: Contrast::Light,
            mid,
            height,
            width,
            ink: [width as u32; 16],
        };
        let line = |width: f64| row(80.0, 6.0, width);
        let count = |frames: &[Vec<Row>]| {
            let found = select(frames, Some(DEFAULT), None).unwrap();
            found.rows.iter().flatten().count()
        };
        // 注音有时和下面的字连在一起，被当成更高的一行。
        let kana = |width: f64| vec![line(width), row(75.0, 2.4, width * 0.3)];
        let tall = |width: f64| vec![row(78.5, 9.0, width)];
        let frames = [kana(40.0), kana(60.0), tall(50.0), kana(70.0), kana(30.0)];
        assert_eq!(count(&frames), 1);
        // 每次取样都有注音时，票数和歌词一样多，仍以歌词为准。
        let frames = [40.0, 60.0, 50.0, 70.0, 30.0].map(kana);
        let found = select(&frames, Some(DEFAULT), None).unwrap();
        assert!(found.rows[0].unwrap().mid == 80.0 && found.rows[1].is_none());
        // 竖排的注音在右边，转置以后在下方。左边的小字是另一列。
        let after = |width: f64| vec![line(width), row(85.0, 2.4, width * 0.3)];
        let columns = |frames: [Vec<Row>; 5]| {
            let found = select(&frames, None, Some(1.0)).unwrap();
            found.rows.iter().flatten().count()
        };
        assert_eq!(columns([40.0, 60.0, 50.0, 70.0, 30.0].map(after)), 1);
        assert_eq!(columns(frames), 2);
        // 一样宽的小字是译文。
        let translated = |width: f64| vec![line(width), row(75.0, 2.4, width + 4.0)];
        let frames = [40.0, 60.0, 50.0, 70.0, 30.0].map(translated);
        assert_eq!(count(&frames), 2);
        // 一直不变的片名，和歌词的范围稍有重叠。
        let titled = |width: f64| vec![line(width), row(74.0, 5.0, 20.0)];
        let frames = [
            titled(40.0),
            titled(60.0),
            tall(50.0),
            titled(70.0),
            titled(30.0),
        ];
        assert_eq!(count(&frames), 1);
    }

    #[test]
    fn a_picture_taken_for_part_of_one_line_does_not_hide_the_line_below() {
        let row = |mid: f64, height: f64, width: f64| Row {
            contrast: Contrast::Light,
            mid,
            height,
            width,
            ink: [width as u32; 16],
        };
        let pair = |width: f64| vec![row(82.5, 11.0, width), row(93.8, 7.0, width + 8.0)];
        // 有两次取样把字旁边的图案算进了上面一行的高度。
        let tall = |width: f64| vec![row(83.3, 16.0, width), row(93.8, 7.0, width + 8.0)];
        let frames = [pair(40.0), pair(60.0), tall(50.0), tall(70.0), pair(30.0)];
        let found = select(&frames, Some(DEFAULT), None).unwrap();
        let mut rows: Vec<Place> = found.rows.iter().flatten().copied().collect();
        rows.sort_by(|a, b| a.mid.total_cmp(&b.mid));
        assert_eq!(rows.len(), 2);
        assert!((rows[0].mid - 82.5).abs() < 0.5 && (rows[0].height - 11.0).abs() < 0.5);
        assert!((rows[1].mid - 93.8).abs() < 0.5);
        assert!(found.region.y + found.region.height > 97.0);
    }

    #[test]
    fn a_centred_block_of_one_or_two_lines_keeps_both_lines() {
        let blank = || frame(true, &[]);
        let single = |n| frame(true, &[(240, n)]);
        let double = |n| frame(true, &[(224, n), (256, n - 2)]);
        // 两种排法各自的票数都不够，合起来才是同一处字幕。
        let few = [vec![blank(); 5], vec![single(8), double(11), single(5)]].concat();
        let found = select(&few, Some(DEFAULT), None).unwrap();
        let Region { y, height, .. } = found.region;
        assert!(y < 224.0 / 3.6 && y + height > 278.0 / 3.6, "{y} {height}");
        let mut mids: Vec<f64> = found.rows.iter().flatten().map(|r| r.mid * 3.6).collect();
        mids.sort_by(f64::total_cmp);
        assert_eq!(mids.len(), 3);
        for (mid, expected) in mids.into_iter().zip([235.0, 251.0, 267.0]) {
            assert!((mid - expected).abs() < 2.0, "{mid} {expected}");
        }

        // 第一轮只碰到两次，加密取样后够数。
        let sparse = [vec![blank(); 6], vec![single(8), double(11)]].concat();
        assert!(select(&sparse, Some(DEFAULT), None).is_none());
        let more = [vec![blank(); 6], vec![single(6), double(9)]].concat();
        assert!(select(&[sparse.clone(), more].concat(), Some(DEFAULT), None).is_some());
        // 只有片名一直不变时不算，第一轮每个画面都有它也一样。
        let title = [vec![blank(); 12], vec![single(8); 4]].concat();
        assert!(select(&title, Some(DEFAULT), None).is_none());
        let cover = |lyric: &[(u32, u32)]| frame(true, &[&[(24, 10)], lyric].concat());
        let covered = [
            vec![cover(&[]); 6],
            vec![cover(&[(300, 7)]), cover(&[(300, 9)])],
        ]
        .concat();
        assert!(select(&covered, Some(DEFAULT), None).is_none());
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
        // 特别窄长的画面里，选框最多占满整个画面。
        let region = select(&frames, None, Some(7.0)).unwrap().region;
        assert!(region.y == 0.0 && region.height == 100.0);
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
        assert!(select(&[], Some(DEFAULT), None).is_none());
        let blank = frame(true, &[]);
        let candidates = frame(true, &[(165, 6), (205, 7)]);
        assert!(!candidates.is_empty());
        assert!(select(
            &[blank, candidates, frame(false, &[(165, 8)])],
            Some(DEFAULT),
            None
        )
        .is_none());
    }
}
