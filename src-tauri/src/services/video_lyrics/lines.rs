//! 从字幕选区中分离一至两行，给单行文字识别器提供白底黑字的紧凑输入。

use image::GrayImage;
use std::ops::Range;

struct Part {
    left: usize,
    right: usize,
    top: usize,
    bottom: usize,
    area: usize,
    runs: Range<usize>,
}

impl Part {
    fn height(&self) -> usize {
        self.bottom - self.top
    }

    fn middle(&self) -> usize {
        (self.bottom + self.top) / 2
    }

    fn is_anchor(&self, width: usize) -> bool {
        let h = self.height();
        let w = self.right - self.left;
        h >= (width / 88).max(9)
            && h <= (width / 14).clamp(72, 128)
            && w * 6 >= h
            && w * 2 <= 3 * h
            && self.area * 10 >= w * h
            && self.area * 5 <= w * h * 4
            && self.runs.len() * 5 >= h * 6
    }
}

// 按横向像素段做四连通填充，防止透过细描边的斜角把字与背景连在一起。
fn components(mask: &mut [u8], stride: usize) -> (Vec<Part>, Vec<Range<usize>>) {
    let mut parts = Vec::new();
    let mut runs = Vec::new();
    let mut stack = Vec::new();
    for i in 0..mask.len() {
        if mask[i] == 0 {
            continue;
        }
        let (mut left, mut right, mut top, mut bottom) = (stride, 0, i / stride, 0);
        let (start, mut area) = (runs.len(), 0);
        stack.push(i);
        while let Some(p) = stack.pop() {
            if mask[p] == 0 {
                continue;
            }
            let (mut a, mut b) = (p, p + 1);
            while mask[a - 1] != 0 {
                a -= 1;
            }
            while mask[b] != 0 {
                b += 1;
            }
            mask[a..b].fill(0);
            runs.push(a..b);
            area += b - a;
            left = left.min(a % stride);
            right = right.max(b % stride);
            top = top.min(p / stride);
            bottom = bottom.max(p / stride + 1);
            for from in [a - stride, a + stride] {
                let mut last = 0;
                for (offset, &value) in mask[from..from + b - a].iter().enumerate() {
                    if value != 0 && last == 0 {
                        stack.push(from + offset);
                    }
                    last = value;
                }
            }
        }
        if area >= 3
            && bottom - top <= 144
            && right - left <= 240
            && bottom - top + 2 < mask.len() / stride
        {
            parts.push(Part {
                left,
                right,
                top,
                bottom,
                area,
                runs: start..runs.len(),
            });
        } else {
            runs.truncate(start);
        }
    }
    parts.sort_unstable_by_key(|p| p.left);
    (parts, runs)
}

struct Line<'a> {
    score: usize,
    top: usize,
    bottom: usize,
    parts: Vec<&'a Part>,
}

// 找高度和基线相近的一组偏旁，随后把同一行的一字横、点、标点也包含进来。
fn candidates<'a>(
    parts: &'a [Part],
    runs: &[Range<usize>],
    width: usize,
    height: usize,
) -> Vec<Line<'a>> {
    let mut lines = Vec::new();
    let mut anchors: Vec<_> = parts.iter().filter(|p| p.is_anchor(width)).collect();
    anchors.sort_unstable_by_key(|p| std::cmp::Reverse(p.area));
    let mut rows = Vec::new();
    // 艺术字体的一字可能分成多个不连通的偏旁。先用整行的笔画投影确定上下界，
    // 单字和短句缺少足够投影时再用独立部件的高度估计。
    let mut projection = vec![0usize; height + 2];
    for part in parts {
        for run in &runs[part.runs.clone()] {
            projection[run.start / (width + 2)] += 1;
        }
    }
    let mut bands: Vec<(usize, usize)> = Vec::new();
    for (y, &strokes) in projection.iter().enumerate() {
        if strokes < 3 {
            continue;
        }
        if let Some(last) = bands.last_mut().filter(|(_, end)| y <= *end + 3) {
            last.1 = y + 1;
        } else {
            bands.push((y, y + 1));
        }
    }
    let projected = bands
        .into_iter()
        .filter(|(top, bottom)| (9..=128).contains(&(bottom - top)))
        .map(|(a, b)| (a, b, true));
    let single = anchors
        .into_iter()
        .take(96)
        .map(|p| (p.top, p.bottom, false));
    for (seed_top, seed_bottom, from_projection) in projected.chain(single) {
        let h = seed_bottom - seed_top;
        let y = (seed_top + seed_bottom) / 2;
        if rows.iter().any(|&(mid, size): &(usize, usize)| {
            mid.abs_diff(y) * 5 <= h && size.abs_diff(h) * 4 <= h
        }) {
            continue;
        }
        rows.push((y, h));
        // 小号拉丁字的上下伸部（如 j、p、y）容易超出主要笔画投影。
        // 若删掉这些字形，行内空隙就会把前后半句误分成不同候选。
        let allowance = h.div_ceil(3);
        let band: Vec<_> = parts
            .iter()
            .filter(|p| {
                let w = p.right - p.left;
                let tall = p.height();
                // 亮背景透过“口”字等空心笔画时，会在描边内留下近乎实心的色块。
                let solid = w.min(tall) > h / 4 && p.area * 10 > 9 * w * tall;
                !solid
                    && p.top + allowance >= seed_top
                    && p.bottom <= seed_bottom + allowance
                    && p.area >= (h * h / 220).max(3)
                    && w <= h * 3 / 2
                    && (p.area >= h * h / 90 || (seed_top..seed_bottom).contains(&p.middle()))
            })
            .collect();
        let mut start = 0;
        while start < band.len() {
            let mut end = start + 1;
            let left = band[start].left;
            let mut right = band[start].right;
            while end < band.len() && band[end].left <= right + h {
                right = right.max(band[end].right);
                end += 1;
            }
            let group = &band[start..end];
            start = end;
            let aligned = group
                .iter()
                .filter(|p| {
                    p.is_anchor(width)
                        && p.middle().abs_diff(y) * 6 <= h
                        && p.height().abs_diff(h) * 4 <= h
                })
                .count();
            let offset = (left + right).abs_diff(width);
            let strokes: usize = group.iter().map(|p| p.runs.len()).sum();
            let projected_row = from_projection
                && strokes >= right - left
                && right - left > 2 * h
                && group.len() >= 4;
            if (aligned == 0 && !projected_row)
                || offset > width / 5
                || (right - left) * 2 < h
                || (!projected_row && aligned == 1 && offset > h)
                || (!projected_row && aligned * 10 * h < right - left)
            {
                continue;
            }
            let area: usize = group.iter().map(|p| p.area).sum();
            if !projected_row && aligned == 1 && strokes * 2 < (right - left) * 3 {
                continue;
            }
            let top = group.iter().map(|p| p.top).min().unwrap();
            let bottom = group.iter().map(|p| p.bottom).max().unwrap();
            let size = (right - left) * (bottom - top);
            if area * 10 < size || area * 5 > size * 3 {
                continue;
            }
            let score = (aligned * h + if projected_row { right - left } else { 0 }) * width
                / (width + 5 * offset);
            lines.push(Line {
                score,
                top,
                bottom,
                parts: group.to_vec(),
            });
        }
    }
    lines.sort_unstable_by_key(|l| std::cmp::Reverse(l.score));
    lines
}

fn segment(image: &GrayImage, bright: bool) -> (Vec<Part>, Vec<Range<usize>>) {
    let (width, height) = (image.width() as usize, image.height() as usize);
    // 每边多一列或一行零值，简化连通区域扩展的边界检查。
    let stride = width + 2;
    let mut mask = vec![0u8; stride * (height + 2)];
    for (src, row) in image
        .as_raw()
        .chunks_exact(width)
        .take(height)
        .zip(mask.chunks_exact_mut(stride).skip(1))
    {
        for (&p, out) in src.iter().zip(&mut row[1..]) {
            *out = u8::from(if bright { p >= 165 } else { p <= 90 });
        }
    }
    components(&mut mask, stride)
}

// 探测时只保留行的位置和横向墨量分布，跨帧区分换词和固定片名、台标。
#[derive(Clone, Copy, Debug)]
pub(super) struct Row {
    pub top: usize,
    pub bottom: usize,
    pub width: usize,
    pub ink: [u32; 16],
}

pub(super) fn probe(image: &GrayImage, bright: bool) -> Vec<Row> {
    let (width, height) = (image.width() as usize, image.height() as usize);
    if width < 16 || height < 8 {
        return Vec::new();
    }
    let (parts, runs) = segment(image, bright);
    let mut result: Vec<Row> = Vec::new();
    for line in candidates(&parts, &runs, width, height) {
        let h = line.bottom - line.top;
        let left = line.parts[0].left;
        let right = line.parts.iter().map(|p| p.right).max().unwrap();
        let w = right - left;
        // 单字、角落图标及过大的标题不足以决定整片字幕的位置。
        if w < 2 * h
            || w * 14 < width
            || h * 6 > height
            || result
                .iter()
                .any(|r| line.top - 1 < r.bottom && line.bottom - 1 > r.top)
        {
            continue;
        }
        let mut ink = [0u32; 16];
        for part in line.parts {
            for run in &runs[part.runs.clone()] {
                let midpoint = run.start % (width + 2) - left + run.len() / 2;
                let bin = midpoint * ink.len() / w;
                ink[bin] += run.len() as u32;
            }
        }
        // 连通域的四周填了一圈零，还原回原图的半开行区间。
        result.push(Row {
            top: line.top - 1,
            bottom: line.bottom - 1,
            width: w,
            ink,
        });
        if result.len() == 4 {
            break;
        }
    }
    result
}

fn extract(image: &GrayImage, bright: bool) -> (usize, Vec<GrayImage>) {
    let (width, height) = (image.width() as usize, image.height() as usize);
    let stride = width + 2;
    let (parts, runs) = segment(image, bright);
    let mut score = 0;
    let mut result = Vec::new();
    for line in candidates(&parts, &runs, width, height) {
        if result
            .iter()
            .any(|&(a, b, _)| line.top < b && line.bottom > a)
        {
            continue;
        }
        let left = line.parts[0].left;
        let right = line.parts.iter().map(|p| p.right).max().unwrap();
        let h = line.bottom - line.top;
        // 单行模型统一缩放到固定字高，左右额外留出笔画边界，避免首尾偏旁贴边。
        let pad = (h / 5).max(2);
        let w = right - left + pad * 6;
        let height = h + 2 * pad;
        let mut crop = GrayImage::from_raw(w as u32, height as u32, vec![255; w * height]).unwrap();
        for part in line.parts {
            for run in &runs[part.runs.clone()] {
                let x = run.start % stride - left + pad * 3;
                let y = run.start / stride - line.top + pad;
                crop.as_mut()[y * w + x..][..run.len()].fill(0);
            }
        }
        score += line.score;
        result.push((line.top, line.bottom, crop));
        if result.len() == 2 {
            break;
        }
    }
    result.sort_unstable_by_key(|x| x.0);
    (score, result.into_iter().map(|(_, _, crop)| crop).collect())
}

pub(super) fn locate(image: &GrayImage) -> Vec<GrayImage> {
    if !(16..=1536).contains(&image.width()) || !(8..=1000).contains(&image.height()) {
        return Vec::new();
    }
    let dark = extract(image, false);
    let pixels = &image.as_raw()[..(image.width() * image.height()) as usize];
    // 二值化已统一为白底黑字，只有近乎纯黑的原画面还需要尝试反色。
    if pixels.iter().all(|&p| p == 0 || p == 255)
        && (!dark.1.is_empty() || pixels.iter().filter(|&&p| p == 255).count() * 10 > pixels.len())
    {
        return dark.1;
    }
    let bright = extract(image, true);
    // 同一短句的实心字与反色描边有时都能成行，选择被描边包住的较小字形。
    if dark.1.len() == bright.1.len() && !dark.1.is_empty() {
        let inside = |a: &GrayImage, b: &GrayImage| {
            b.width() > a.width()
                && b.height() > a.height()
                && b.width() - a.width() <= a.height() / 2
                && b.height() - a.height() <= a.height() / 3
        };
        if dark.1.iter().zip(&bright.1).all(|(a, b)| inside(a, b)) {
            return dark.1;
        }
        if dark.1.iter().zip(&bright.1).all(|(a, b)| inside(b, a)) {
            return bright.1;
        }
    }
    if bright.0 > dark.0 {
        bright.1
    } else {
        dark.1
    }
}

pub(super) fn same_caption(previous: &[GrayImage], current: &[GrayImage]) -> bool {
    previous.len() == current.len()
        && previous.iter().zip(current).all(|(a, b)| {
            if a == b {
                return true;
            }
            if a.width().abs_diff(b.width()) > 4 || a.height().abs_diff(b.height()) > 4 {
                return false;
            }
            // 每半个字单独比较，长句仅改一个字也不能沿用上一次推理。
            let (w, h) = (a.width() as usize, a.height() as usize);
            let (bw, bh) = (b.width() as usize, b.height() as usize);
            let chunk = (h / 2).max(8);
            let offsets = [0, -1, 1, -2, 2];
            offsets.into_iter().any(|dy| {
                offsets.into_iter().any(|dx| {
                    (0..w).step_by(chunk).all(|left| {
                        let mut changed = 0;
                        let mut ink = 0;
                        for y in 0..h {
                            let by = y.wrapping_add_signed(dy);
                            for x in left..(left + chunk).min(w) {
                                let bx = x.wrapping_add_signed(dx);
                                let p = a.as_raw()[y * w + x] == 0;
                                let q = by < bh && bx < bw && b.as_raw()[by * bw + bx] == 0;
                                ink += usize::from(p || q);
                                changed += usize::from(p != q);
                            }
                        }
                        changed <= (ink / 8).max(5)
                    })
                })
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn caption(rows: u32, ink: u8, paper: u8) -> GrayImage {
        let mut image = GrayImage::from_pixel(240, 88, image::Luma([paper]));
        for row in 0..rows {
            for i in 0..4 {
                for y in 0..22 {
                    for x in 0..18 {
                        if !(2..16).contains(&x) || !(2..20).contains(&y) || (10..12).contains(&y) {
                            image[(72 + i * 24 + x, 12 + row * 38 + y)][0] = ink;
                        }
                    }
                }
            }
        }
        image
    }

    #[test]
    fn a_descender_does_not_split_a_row_or_drop_its_prefix() {
        let mut image = caption(1, 0, 255);
        // 4 个字形之间的间隔小于行高。给第 2 个字形加一段低于基线的笔画。
        for y in 34..41 {
            image[(112, y)][0] = 0;
            image[(113, y)][0] = 0;
        }
        let rows = locate(&image);
        assert_eq!(rows.len(), 1);
        let line = &rows[0];
        let ink = |x| (0..line.height()).any(|y| line[(x, y)][0] == 0);
        let first = (0..line.width()).find(|&x| ink(x)).unwrap();
        let last = (0..line.width()).rev().find(|&x| ink(x)).unwrap();
        assert_eq!(last - first + 1, 90);
        assert_eq!(
            line.as_raw().iter().filter(|&&p| p == 0).count(),
            image.as_raw().iter().filter(|&&p| p == 0).count()
        );
    }

    #[test]
    fn retains_punctuation_and_excludes_side_glare() {
        let mut image = caption(2, 0, 255);
        for y in 0..88 {
            for x in 0..44 {
                image[(x, y)][0] = 0;
            }
        }
        for y in 30..34 {
            for x in 168..172 {
                image[(x, y)][0] = 0;
            }
        }
        let lines = locate(&image);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0].width(), lines[1].width() + 10);
        assert!(lines[0].width() < 130);
        assert!(lines.iter().all(|line| line[(0, 0)][0] == 255));
    }

    #[test]
    fn probe_reports_row_positions_without_padding_or_neighbor_ink() {
        let mut image = GrayImage::from_pixel(240, 160, image::Luma([30]));
        image.as_mut()[..240 * 88].copy_from_slice(caption(2, 212, 30).as_raw());
        let mut rows = probe(&image, true);
        rows.sort_by_key(|row| row.top);
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].top, rows[0].bottom, rows[0].width), (12, 34, 90));
        assert_eq!((rows[1].top, rows[1].bottom), (50, 72));
        assert_eq!(rows[0].ink, rows[1].ink);
        assert!(probe(&image, false).is_empty());
    }

    #[test]
    fn supports_both_polarities_and_empty_frames() {
        let dark = locate(&caption(1, 30, 212));
        let light = locate(&caption(1, 212, 30));
        assert_eq!(dark.len(), 1);
        assert_eq!(dark, light);
        assert_eq!(dark, locate(&caption(1, 255, 0)));
        assert!(locate(&caption(0, 0, 0)).is_empty());
        assert!(!same_caption(&dark, &[]));
    }

    #[test]
    fn accepts_minor_jitter_but_rechecks_a_different_stroke() {
        let original = caption(1, 0, 255);
        let mut moved = original.clone();
        moved.as_mut().rotate_right(1);
        let same =
            |b: &GrayImage| same_caption(std::slice::from_ref(&original), std::slice::from_ref(b));
        assert!(same(&moved));
        for y in 14..32 {
            for x in 80..83 {
                moved[(x, y)][0] = 0;
            }
        }
        assert!(!same(&moved));
    }
}
