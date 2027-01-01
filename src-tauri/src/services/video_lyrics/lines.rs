//! 从字幕选区中分离一至两行，给单行文字识别器提供白底黑字的紧凑输入。

use image::GrayImage;
use std::ops::{Range, RangeInclusive};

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

    fn is_anchor(&self, sizes: &RangeInclusive<usize>) -> bool {
        let h = self.height();
        let w = self.right - self.left;
        sizes.contains(&h)
            && w * 6 >= h
            && w * 2 <= 3 * h
            && self.area * 10 >= w * h
            && self.area * 5 <= w * h * 4
            && self.runs.len() * 5 >= h * 6
    }
}

// 按横向像素段做四连通填充，防止透过细描边的斜角把字与背景连在一起。
fn components(mask: &mut [u8], stride: usize) -> (Vec<Part>, Vec<Range<usize>>) {
    let limit = mask.len() / stride;
    flood(mask, stride, |p| {
        p.area >= 3 && p.height() <= 144 && p.right - p.left <= 240 && p.height() + 2 < limit
    })
}

fn flood(
    mask: &mut [u8],
    stride: usize,
    keep: impl Fn(&Part) -> bool,
) -> (Vec<Part>, Vec<Range<usize>>) {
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
                for j in from..from + b - a {
                    if mask[j] != 0 && last == 0 {
                        stack.push(j);
                    }
                    last = mask[j];
                }
            }
        }
        let part = Part {
            left,
            right,
            top,
            bottom,
            area,
            runs: start..runs.len(),
        };
        if keep(&part) {
            parts.push(part);
        } else {
            runs.truncate(start);
        }
    }
    parts.sort_unstable_by_key(|p| p.left);
    (parts, runs)
}

struct Candidate<'a> {
    score: usize,
    top: usize,
    bottom: usize,
    parts: Vec<&'a Part>,
}

/// 一行里连续的几个部件，间隔不超过一个字。
struct Group {
    members: Range<usize>,
    left: usize,
    right: usize,
    aligned: usize,
}

/// 一行字在画面里怎么摆。
#[derive(Clone, Copy, PartialEq)]
pub(super) enum Layout {
    /// 横排，左右居中。
    Centred,
    /// 竖排转置后的一行，从哪里开始都可以。
    Column,
    /// 横排，不要求居中。
    Free,
}

fn merge(groups: &mut Vec<Group>, first: usize, last: usize) {
    let joined = Group {
        members: groups[first].members.start..groups[last].members.end,
        left: groups[first].left,
        right: groups[first..=last]
            .iter()
            .map(|g| g.right)
            .max()
            .unwrap_or(0),
        aligned: groups[first..=last].iter().map(|g| g.aligned).sum(),
    };
    groups.splice(first..=last, [joined]);
}

// 竖排的前后半句之间空一两个字，仍是同一列。中间可以隔着「一」这样对不上基线的笔画。
fn join_column(groups: &mut Vec<Group>, h: usize) {
    let mut first = 0;
    while first < groups.len() {
        let near = |k: usize| groups[k].left.saturating_sub(groups[k - 1].right) * 2 <= h * 5;
        let next = (first + 1..groups.len())
            .take_while(|&k| near(k))
            .find(|&k| groups[k].aligned > 0);
        match next {
            Some(last) if groups[first].aligned > 0 => merge(groups, first, last),
            _ => first += 1,
        }
    }
}

// 歌词里常用几个空格隔开前后半句。分开看时各自偏在一边，合起来正好居中，才是同一行。
fn join_centred(groups: &mut Vec<Group>, h: usize, width: usize) {
    let mut best: Option<(usize, usize)> = None;
    for first in 0..groups.len() {
        for last in first + 1..groups.len() {
            let gap = groups[last].left.saturating_sub(groups[last - 1].right);
            if gap > 4 * h || groups[last - 1].aligned == 0 || groups[last].aligned == 0 {
                break;
            }
            let centred = (groups[first].left + groups[last].right).abs_diff(width) <= h;
            if centred && best.is_none_or(|(a, b)| last - first > b - a) {
                best = Some((first, last));
            }
        }
    }
    let Some((first, last)) = best else {
        return;
    };
    merge(groups, first, last);
}

// 找高度和基线相近的一组偏旁，随后把同一行的一字横、点、标点也包含进来。
fn candidates<'a>(
    parts: &'a [Part],
    runs: &[Range<usize>],
    width: usize,
    height: usize,
    layout: Layout,
) -> Vec<Candidate<'a>> {
    let mut lines = Vec::new();
    // 横排一行至少放得下十来个字。竖排转置后的宽度是画面的高，不能用来推算字号。
    let most = match layout {
        Layout::Column => 128,
        _ => (width / 14).clamp(72, 128),
    };
    let sizes = (width / 88).max(9)..=most;
    let mut anchors: Vec<_> = parts.iter().filter(|p| p.is_anchor(&sizes)).collect();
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
        let mut groups = Vec::new();
        let mut start = 0;
        while start < band.len() {
            let mut end = start + 1;
            let left = band[start].left;
            let mut right = band[start].right;
            while end < band.len() && band[end].left <= right + h {
                right = right.max(band[end].right);
                end += 1;
            }
            let aligned = band[start..end]
                .iter()
                .filter(|p| {
                    p.is_anchor(&sizes)
                        && p.middle().abs_diff(y) * 6 <= h
                        && p.height().abs_diff(h) * 4 <= h
                })
                .count();
            groups.push(Group {
                members: start..end,
                left,
                right,
                aligned,
            });
            start = end;
        }
        match layout {
            Layout::Centred => join_centred(&mut groups, h, width),
            Layout::Column => join_column(&mut groups, h),
            Layout::Free => {}
        }
        for Group {
            members,
            left,
            right,
            aligned,
        } in groups
        {
            let group = &band[members];
            // 竖排字幕从上往下写，起点固定，不居中。
            let offset = if layout == Layout::Centred {
                (left + right).abs_diff(width)
            } else {
                0
            };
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
            lines.push(Candidate {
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

/// 哪些像素算笔画。
#[derive(Clone, Copy)]
pub(super) enum Tone {
    Bright(u8),
    Dark(u8),
}

impl Tone {
    pub(super) const BRIGHT: Self = Self::Bright(165);
    pub(super) const DARK: Self = Self::Dark(90);
}

fn segment(image: &GrayImage, tone: Tone) -> (Vec<Part>, Vec<Range<usize>>) {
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
            *out = u8::from(match tone {
                Tone::Bright(least) => p >= least,
                Tone::Dark(most) => p <= most,
            });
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

pub(super) fn probe(image: &GrayImage, tone: Tone, layout: Layout) -> Vec<Row> {
    let (width, height) = (image.width() as usize, image.height() as usize);
    if width < 16 || height < 8 {
        return Vec::new();
    }
    let (parts, runs) = segment(image, tone);
    let mut result: Vec<Row> = Vec::new();
    for line in candidates(&parts, &runs, width, height, layout) {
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

/// 找出字幕出现前后一直都在、并且明显超出字幕上下边界的画面图案。
///
/// outside 判断某个像素在字幕之外的每个画面里是否同样是笔画颜色。连续几句开头相同的字也会一直
/// 存在，但它们不会伸出 band 给出的字幕上下边界。返回属于图案的像素。
pub(super) fn backdrop(
    binary: &GrayImage,
    band: (usize, usize),
    others: usize,
    outside: impl Fn(usize, usize, usize) -> bool,
) -> Option<Vec<bool>> {
    let (width, height) = (binary.width() as usize, binary.height() as usize);
    let stride = width + 2;
    let mut mask = vec![0u8; stride * (height + 2)];
    for (y, row) in binary.as_raw().chunks_exact(width).enumerate() {
        for (x, &v) in row.iter().enumerate() {
            mask[(y + 1) * stride + x + 1] = u8::from(v == 0);
        }
    }
    let (parts, runs) = flood(&mut mask, stride, |p| p.area >= 3);
    let steady: Vec<bool> = parts
        .iter()
        .map(|part| {
            let mut covered = vec![0; others];
            let mut any = 0;
            for p in runs[part.runs.clone()].iter().flat_map(Range::clone) {
                let mut hit = false;
                for (i, n) in covered.iter_mut().enumerate() {
                    if outside(i, p % stride - 1, p / stride - 1) {
                        *n += 1;
                        hit = true;
                    }
                }
                any += usize::from(hit);
            }
            // 前后两句的描边会各自挡住一部分图案，合起来应当基本完整。
            if any * 20 < part.area * 17 || covered.iter().any(|n| n * 2 < part.area) {
                return false;
            }
            // 浅色背景上的白字，原处本来就是白的。只有连轮廓也早就存在，才是画面里的图案。
            let mut rim = 0;
            let mut filled = vec![0; others];
            let mut edge = |x: usize, y: usize| {
                if x < width && y < height && binary.as_raw()[y * width + x] != 0 {
                    rim += 1;
                    for (i, n) in filled.iter_mut().enumerate() {
                        *n += usize::from(outside(i, x, y));
                    }
                }
            };
            for run in &runs[part.runs.clone()] {
                let (x0, x1, y) = (
                    run.start % stride - 1,
                    run.end % stride - 1,
                    run.start / stride - 1,
                );
                edge(x0.wrapping_sub(3), y);
                edge(x1 + 2, y);
                for x in x0..x1 {
                    edge(x, y.wrapping_sub(3));
                    edge(x, y + 3);
                }
            }
            // 图案会轻微移动，轮廓处也会被前后的文字压到，不能要求轮廓完全干净。
            filled.iter().all(|n| n * 8 < rim * 7)
        })
        .collect();
    // 连通域四周填了一圈零。
    let (top, bottom) = (band.0 + 1, band.1 + 1);
    let slack = (bottom - top) / 8;
    let mut result = vec![false; width * height];
    let mut found = false;
    for (part, steady) in parts.iter().zip(steady) {
        if part.top + slack >= top && part.bottom <= bottom + slack {
            continue;
        }
        for p in runs[part.runs.clone()].iter().flat_map(Range::clone) {
            let (x, y) = (p % stride - 1, p / stride - 1);
            // 和文字粘在一起的图案只抹掉伸出边界的部分。
            let beyond = p / stride < top || p / stride >= bottom;
            if steady || (beyond && (0..others).any(|i| outside(i, x, y))) {
                found = true;
                result[y * width + x] = true;
            }
        }
    }
    found.then_some(result)
}

/// 和字色一样亮、但大小远超一个字的成片画面。浅色描边的白字常压在这样的背景上。
pub(super) fn slabs(binary: &GrayImage, size: usize) -> Vec<bool> {
    let (width, height) = (binary.width() as usize, binary.height() as usize);
    let stride = width + 2;
    let mut mask = vec![0u8; stride * (height + 2)];
    for (y, row) in binary.as_raw().chunks_exact(width).enumerate() {
        for (x, &v) in row.iter().enumerate() {
            mask[(y + 1) * stride + x + 1] = u8::from(v == 0);
        }
    }
    let (parts, runs) = flood(&mut mask, stride, |p| {
        p.height() * 2 > size * 3 || (p.right - p.left) > size * 2
    });
    let mut result = vec![false; width * height];
    for p in parts
        .iter()
        .flat_map(|part| runs[part.runs.clone()].iter())
        .flat_map(Range::clone)
    {
        result[(p / stride - 1) * width + p % stride - 1] = true;
    }
    result
}

/// 一行字幕在输入图中的位置（半开区间）和单独的笔画图（白底黑字，四周留白）。
#[derive(Clone)]
pub(super) struct Line {
    pub left: usize,
    pub top: usize,
    pub right: usize,
    pub bottom: usize,
    pub ink: GrayImage,
}

impl Line {
    pub(super) fn height(&self) -> usize {
        self.bottom - self.top
    }

    /// 原图坐标处是否属于这一行的笔画。
    pub(super) fn covers(&self, x: usize, y: usize) -> bool {
        let pad = margin(self.height());
        let (x, y) = (
            (x + pad * 3).wrapping_sub(self.left),
            (y + pad).wrapping_sub(self.top),
        );
        x < self.ink.width() as usize
            && y < self.ink.height() as usize
            && self.ink.as_raw()[y * self.ink.width() as usize + x] == 0
    }
}

// 单行模型统一缩放到固定字高，左右额外留出笔画边界，避免首尾偏旁贴边。
fn margin(height: usize) -> usize {
    (height / 5).max(2)
}

/// 预计有字幕的一行：中心和高度，单位是输入图像素。
#[derive(Clone, Copy, Debug)]
pub(super) struct Band {
    pub mid: f64,
    pub height: f64,
}

impl Band {
    pub(super) fn holds(&self, top: usize, bottom: usize) -> bool {
        let (mid, height) = ((top + bottom) as f64 / 2.0, (bottom - top) as f64);
        (mid - self.mid).abs() * 3.0 <= self.height
            && height <= self.height * 1.7
            && height * 1.7 >= self.height
    }
}

fn extract(image: &GrayImage, tone: Tone, expected: &[Band], layout: Layout) -> (usize, Vec<Line>) {
    let (width, height) = (image.width() as usize, image.height() as usize);
    let stride = width + 2;
    let (parts, runs) = segment(image, tone);
    let mut score = 0;
    let mut result: Vec<Line> = Vec::new();
    let mut found = candidates(&parts, &runs, width, height, layout);
    let expects = |top, bottom| expected.iter().any(|band| band.holds(top, bottom));
    for line in &mut found {
        // 其余画面里也会有像字的线条，已知歌词在哪一行时优先看那一行。
        if expects(line.top, line.bottom) {
            line.score *= 4;
        }
    }
    found.sort_by_key(|l| std::cmp::Reverse(l.score));
    for line in found {
        if result
            .iter()
            .any(|r| line.top - 1 < r.bottom && line.bottom - 1 > r.top)
        {
            continue;
        }
        // 同一屏的两行歌词总是相邻，远处的线条属于画面。
        if let Some(first) = result.first() {
            let apart = (line.top + line.bottom).abs_diff(first.top + first.bottom) / 2;
            if expects(first.top, first.bottom)
                && !expects(line.top, line.bottom)
                && apart * 2 > 5 * first.height()
            {
                continue;
            }
        }
        let left = line.parts[0].left;
        let right = line.parts.iter().map(|p| p.right).max().unwrap();
        let h = line.bottom - line.top;
        let pad = margin(h);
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
        // 连通域四周填了一圈零，还原到输入图的坐标。
        result.push(Line {
            left: left - 1,
            top: line.top - 1,
            right: right - 1,
            bottom: line.bottom - 1,
            ink: crop,
        });
        if result.len() == 2 {
            break;
        }
    }
    result.sort_unstable_by_key(|line| line.top);
    (score, result)
}

/// 找出最可能的一至两行字幕，同时返回这些字在输入图中是浅色还是深色。
/// 另外给出成行程度的评分，用来比较同一画面的两种二值化结果。layout 是字幕的排法。
pub(super) fn locate(
    image: &GrayImage,
    expected: &[Band],
    layout: Layout,
) -> (usize, bool, Vec<Line>) {
    if !(16..=1536).contains(&image.width()) || !(8..=1000).contains(&image.height()) {
        return (0, false, Vec::new());
    }
    let dark = extract(image, Tone::DARK, expected, layout);
    let pixels = &image.as_raw()[..(image.width() * image.height()) as usize];
    // 二值化已统一为白底黑字，只有近乎纯黑的原画面还需要尝试反色。
    if pixels.iter().all(|&p| p == 0 || p == 255)
        && (!dark.1.is_empty() || pixels.iter().filter(|&&p| p == 255).count() * 10 > pixels.len())
    {
        return (dark.0, false, dark.1);
    }
    let bright = extract(image, Tone::BRIGHT, expected, layout);
    // 同一短句的实心字与反色描边有时都能成行，选择被描边包住的较小字形。
    if dark.1.len() == bright.1.len() && !dark.1.is_empty() {
        let inside = |a: &Line, b: &Line| {
            let (a, b) = (&a.ink, &b.ink);
            b.width() > a.width()
                && b.height() > a.height()
                && b.width() - a.width() <= a.height() / 2
                && b.height() - a.height() <= a.height() / 3
        };
        if dark.1.iter().zip(&bright.1).all(|(a, b)| inside(a, b)) {
            return (dark.0, false, dark.1);
        }
        if dark.1.iter().zip(&bright.1).all(|(a, b)| inside(b, a)) {
            return (bright.0, true, bright.1);
        }
    }
    if bright.0 > dark.0 {
        (bright.0, true, bright.1)
    } else {
        (dark.0, false, dark.1)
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

    fn locate(image: &GrayImage) -> Vec<GrayImage> {
        let rows = super::locate(image, &[], Layout::Centred).2;
        rows.into_iter().map(|line| line.ink).collect()
    }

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
    fn a_column_keeps_both_halves_around_a_wide_space() {
        // 转置后的一列，后两个字前面空了一个字的位置。
        let mut image = GrayImage::from_pixel(240, 40, image::Luma([255]));
        for left in [8, 32, 56, 106, 130] {
            for (x, y, p) in caption(1, 0, 255).enumerate_pixels() {
                if p[0] == 0 && (72..90).contains(&x) {
                    image[(left + x - 72, y - 4)][0] = 0;
                }
            }
        }
        let column = super::locate(&image, &[], Layout::Column).2;
        assert_eq!(column.len(), 1);
        let ink = &column[0].ink;
        let marked = |x: &u32| (0..ink.height()).any(|y| ink[(*x, y)][0] == 0);
        let first = (0..ink.width()).find(marked).unwrap();
        let last = (0..ink.width()).rev().find(marked).unwrap();
        assert_eq!(last - first + 1, 140);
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
        let mut rows = probe(&image, Tone::BRIGHT, Layout::Centred);
        rows.sort_by_key(|row| row.top);
        assert_eq!(rows.len(), 2);
        assert_eq!((rows[0].top, rows[0].bottom, rows[0].width), (12, 34, 90));
        assert_eq!((rows[1].top, rows[1].bottom), (50, 72));
        assert_eq!(rows[0].ink, rows[1].ink);
        assert!(probe(&image, Tone::DARK, Layout::Centred).is_empty());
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
