//! 逐帧跟踪字幕笔画，得到每屏字幕真正出现和消失的画面时刻，并把多帧合成一张去掉背景的原灰度图。
//!
//! 分行只在找候选时做一次。之后每帧只核对几百对“笔画与旁边描边”的像素，背景移动、明暗变化和
//! 逐字变色都不会打断同一屏字幕，也就不会为同一句反复识别。

use std::{collections::VecDeque, ops::Range};

use image::GrayImage;

use super::{
    auto_region::Place,
    frames::{self, Contrast, Crop, Grid, Region},
    lines::{self, Band, Extent, Layout, Line},
};

/// 合成画面的间隔。相邻帧几乎相同，间隔更短只增加开销。
const FUSE_MS: u64 = 100;
/// 暂不并入合成图的帧数，约 0.3 秒。
const LAG: usize = 3;
/// 前后两句交叠淡变的时间。
const BLEND_MS: u64 = 300;
/// 没有字幕时的查找间隔。真正的出现时刻随后沿历史画面逐帧回溯，不受该间隔限制。
const PROBE_MS: u64 = 60;
const HISTORY: usize = 30;
const MAX_PAIRS: usize = 800;
/// 更短的候选几乎都是一闪而过的背景。
const GHOST_MS: u64 = 120;
/// 闪白等遮盖超过这段时间，就不再认为字幕仍在原处。
const MASK_MS: u64 = 500;
/// 屏幕上已有字幕时，新笔画要在原处停留这么久才算字幕。
const SETTLE_MS: u64 = 240;
/// 摇摆的字幕偶尔有几帧认不全，连续这么久对不上才算换了句。
const SWAY_MS: u64 = 200;
/// 不再挪动超过这段时间，就按静止的字幕处理。
const REST_MS: u64 = 600;
/// 摇摆时同一行连续这么久没认全，就当作换了句。
const MISS_MS: u64 = 2000;
/// 已有字幕中的个别字被替换时，要排除缓慢移动的背景，确认时间更长。
const REPLACE_MS: u64 = 400;
/// 合成过这么多帧，背景基本已经压掉。
const STEADY: u32 = 5;
/// 半个字至少有这么多笔画点，才能判断它是否离开。
const SOLID: u16 = 6;

/// 一行字幕的识别素材。三张图的尺寸和位置完全一致。
pub(super) struct Row {
    /// 多帧合成：字色稳定，移动的背景被压到最不像字的亮度。
    pub fused: GrayImage,
    /// 其中一帧原画面，提供独立于合成的证据。
    pub single: GrayImage,
    /// 笔画图，白底黑字。
    pub ink: GrayImage,
    /// 每一列有没有像笔画的亮处。几个字连成一片时笔画图里会缺字，要靠它区分缺字和空格。
    /// 竖排逐字摆正的为空。
    pub marks: Vec<bool>,
    /// 行中心、行高占选区高度的比例，用于剔除位置不符的画面文字。
    pub mid: f32,
    pub height: f32,
    /// 竖排逐字摆正时量出的每个字前面空没空一格。横排为空。
    pub spaced: Vec<bool>,
    /// 字幕都居中，这一行却短短一截偏在一边，另一边是空的。多半是画面里的字。
    pub astray: bool,
}

pub(super) struct Caption {
    pub start: u64,
    pub end: u64,
    pub rows: Vec<Row>,
}

// 一个笔画像素和它旁边的描边或背景像素。两者的反差消失才算这一笔不在了。
struct Pair {
    ink: u32,
    rim: u32,
    contrast: i16,
    /// 首次看到时笔画本身的亮度。
    level: u8,
    chunk: u16,
    missed: u8,
}

#[derive(Clone, Copy, PartialEq)]
enum Sight {
    Present,
    /// 笔画亮度没变，只是旁边的背景变得和它一样亮。画面闪白时大片出现，不代表字消失了。
    Masked,
    Lost,
}

#[derive(Clone, Copy, Default)]
struct Tally {
    total: u16,
    present: u16,
    masked: u16,
}

impl Tally {
    fn add(&mut self, sight: Sight) {
        self.total += 1;
        self.present += u16::from(sight == Sight::Present);
        self.masked += u16::from(sight == Sight::Masked);
    }

    // 看不见的笔画几乎都只是被同色背景盖住。换成另一句时，旧笔画会落到新字的描边上，亮度必然改变。
    fn washed_out(&self) -> bool {
        self.masked * 5 >= (self.total - self.present) * 4
    }

    /// 半个字的笔画大部分不见了。
    fn is_lost(&self) -> bool {
        self.total >= 6 && self.present * 10 < self.total * 3 && !self.washed_out()
    }
}

/// 一次分行的结果。
#[derive(Clone)]
struct Found {
    bright: bool,
    /// 白字压在同样明亮的背景上，只靠一圈浅色描边区分。
    faint: bool,
    /// 发光的字只有最亮的部分才是笔画时，区分笔画的阈值。
    strict: Option<u8>,
    lines: Vec<Line>,
    /// 每行左右居中。
    centred: bool,
    /// 已知的几处歌词在分行图里的位置。
    known: Vec<Band>,
    /// 分行图相对选区原像素的缩放。
    scale: f64,
}

impl Found {
    fn width(&self) -> usize {
        self.lines.iter().map(|l| l.right - l.left).sum()
    }
}

struct Patch {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
    width: usize,
    height: usize,
    /// 选区的竖直中线在这张图里的位置。
    centre: f64,
}

struct Held {
    start: u64,
    /// 最近一次出现新笔画的时刻，逐字出现的字幕要频繁核对。
    grown: u64,
    bright: bool,
    faint: bool,
    strict: Option<u8>,
    /// 刚看到时，区分笔画的阈值比字色暗多少。
    gap: f32,
    lines: Vec<Line>,
    /// 已知每一行歌词应有的上下边界，只认出半截字时用来补全。
    rooms: Vec<Option<(usize, usize)>>,
    grid: Grid,
    /// 分行图相对选区原像素的缩放。
    scale: f64,
    pairs: Vec<Pair>,
    chunks: Vec<Tally>,
    /// 每一行的第一个半字块。
    starts: Vec<usize>,
    patch: Patch,
    fused: Vec<u8>,
    single: Vec<u8>,
    /// 还没有并入合成图的最近几帧。
    recent: VecDeque<Vec<u8>>,
    /// 合成图里已经没有刚出现时的画面。
    clear: bool,
    ink_level: f32,
    rim_level: f32,
    /// 合成图里并进了几帧，其中字色最多比 ink_level 暗多少。
    merged: u32,
    dip: f32,
    /// 字幕出现之前的画面，用来分辨哪些图案本来就在。
    before: Option<Vec<u8>>,
    /// 每半个字原有的笔画点数。
    whole: Vec<u16>,
    /// 每半个字大部分笔画离开的时刻。
    left_at: Vec<Option<u64>>,
    /// 稳定显示过、后来才不见的笔画。逐字变成深色或擦除退场时，它们仍是这一句的字。
    passed: Vec<Pair>,
    /// 第一个字开始离开时的合成图和单帧，里面还没有混入离开之后的画面。
    intact: Option<(Vec<u8>, Vec<u8>)>,
    /// 整行在轻轻摇摆时，最初的位置。摇摆的画面叠在一起会糊，不合成。
    home: Option<Vec<usize>>,
    /// 最近一次挪动的时刻。
    moved_at: u64,
    /// 摇摆途中更清楚的一帧，输出时用它的图。
    best: Option<Box<Held>>,
    /// 从什么时候起一直没有认全。
    lacking: Option<u64>,
    /// 其中少了一整行的，从什么时候开始。
    missing: Option<u64>,
    /// 刚刚多认出一截，这是之前的字。下一帧没有再认出来就退回去，每句只退一次。
    sure: Option<Box<Held>>,
    doubted: bool,
    dying: Option<u64>,
    partial: Option<u64>,
    fuse_at: u64,
    look_at: u64,
    pending: Option<Box<Pending>>,
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    /// 同一行变长。
    Longer,
    /// 多出一行。
    More,
    /// 手里的字还在，却只在别处找到字。
    Elsewhere,
    /// 个别字换成了别的字。
    Replaced,
    /// 还是这些字，位置慢慢挪开了，合成图里已经看不清。
    Spread,
}

/// 屏幕上新出现、还没有确认的笔画。移动的背景偶尔也像字，但不会一直停在原来的像素上。
struct Pending {
    kind: Kind,
    /// 只含新笔画。
    fresh: Held,
    seen: u64,
}

enum State {
    Alive,
    /// 只有一帧异常，可能是闪白或压缩噪声，等下一帧确认。
    Unsure,
    Gone(u64),
    /// 大部分笔画仍在，但有一个字的位置变了。
    Changed(u64),
}

impl Held {
    fn new(time: u64, found: Found, crop: &Crop, luma: &[u8]) -> Result<Option<Self>, String> {
        let Found {
            bright,
            faint,
            strict,
            lines,
            centred,
            known,
            scale,
        } = found;
        let least = if faint { 24 } else { 36 };
        let grid = crop.grid();
        let mut pairs = Vec::new();
        let mut chunks = 0;
        let mut starts = Vec::new();
        for line in &lines {
            starts.push(chunks);
            let h = line.height();
            let unit = (h / 2).max(4);
            // 描边和抗锯齿边缘之外还要再跨一格，才能落到真正的背景上。
            let reach = ((h as f64 / scale / 5.0 / grid.dx as f64).ceil() as isize).clamp(2, 12);
            let at = |tx: isize, ty: isize| -> Option<(usize, bool)> {
                if tx < 0 || ty < 0 || tx >= grid.cols as isize || ty >= grid.rows as isize {
                    return None;
                }
                let (tx, ty) = (tx as usize, ty as usize);
                let x = ((tx * grid.dx) as f64 * scale) as usize;
                let y = ((ty * grid.dy) as f64 * scale) as usize;
                Some((ty * grid.cols + tx, line.covers(x, y)))
            };
            let span = |value: usize, step: usize| (value as f64 / scale / step as f64) as isize;
            for ty in span(line.top, grid.dy)..=span(line.bottom, grid.dy) {
                for tx in span(line.left, grid.dx)..=span(line.right, grid.dx) {
                    let Some((ink, true)) = at(tx, ty) else {
                        continue;
                    };
                    let mut best = (0, 0);
                    for (dx, dy) in [(1, 0), (-1, 0), (0, 1), (0, -1)] {
                        for step in 1..=reach {
                            let Some((rim, covered)) = at(tx + dx * step, ty + dy * step) else {
                                break;
                            };
                            if !covered {
                                let further = at(tx + dx * (step + 1), ty + dy * (step + 1))
                                    .filter(|p| !p.1)
                                    .map_or(rim, |p| p.0);
                                for rim in [rim, further] {
                                    let diff = signed(luma, ink, rim, bright);
                                    if diff > best.0 {
                                        best = (diff, rim);
                                    }
                                }
                                break;
                            }
                        }
                    }
                    if best.0 >= least {
                        let x = ((tx as usize * grid.dx) as f64 * scale) as usize;
                        let chunk = chunks + x.saturating_sub(line.left) / unit;
                        pairs.push(Pair {
                            ink: ink as u32,
                            rim: best.1 as u32,
                            contrast: best.0,
                            level: luma[ink],
                            chunk: chunk as u16,
                            missed: 0,
                        });
                    }
                }
            }
            chunks += (line.right - line.left) / unit + 2;
        }
        if pairs.len() < 12 {
            return Ok(None);
        }
        let step = pairs.len().div_ceil(MAX_PAIRS);
        let pairs: Vec<_> = pairs.into_iter().step_by(step).collect();
        let mut whole = vec![0; chunks];
        for p in &pairs {
            whole[p.chunk as usize] += 1;
        }
        let rooms = rooms(&lines, &known);
        let patch = Patch::around(&lines, &rooms, scale, crop, centred);
        let first = crop
            .part(patch.left, patch.top, patch.right, patch.bottom)
            .resize(patch.width, patch.height)?
            .into_raw();
        let mut held = Self {
            start: time,
            grown: time,
            bright,
            faint,
            strict,
            gap: 0.0,
            lines,
            rooms,
            grid,
            scale,
            pairs,
            chunks: vec![Tally::default(); chunks],
            starts,
            patch,
            single: first.clone(),
            fused: first,
            recent: VecDeque::new(),
            clear: false,
            ink_level: 0.0,
            rim_level: 0.0,
            merged: 0,
            dip: 0.0,
            before: None,
            whole,
            left_at: vec![None; chunks],
            passed: Vec::new(),
            intact: None,
            home: None,
            moved_at: time,
            best: None,
            lacking: None,
            missing: None,
            sure: None,
            doubted: false,
            dying: None,
            partial: None,
            fuse_at: time + FUSE_MS,
            look_at: time + FUSE_MS,
            pending: None,
        };
        (held.ink_level, held.rim_level) = held.levels(luma);
        if let Some(c) = strict {
            let cut = if bright { c } else { 255 - c };
            held.gap = (held.ink_level - f32::from(cut)).abs();
        }
        Ok(Some(held))
    }

    fn present(&self, luma: &[u8], pair: &Pair) -> bool {
        self.sight(luma, pair) == Sight::Present
    }

    fn sight(&self, luma: &[u8], pair: &Pair) -> Sight {
        let least = (pair.contrast * 2 / 5).max(18);
        if signed(luma, pair.ink as usize, pair.rim as usize, self.bright) >= least {
            return Sight::Present;
        }
        let ink = i16::from(luma[pair.ink as usize]);
        let faded = if self.bright {
            i16::from(pair.level) - ink
        } else {
            ink - i16::from(pair.level)
        };
        if faded < least {
            Sight::Masked
        } else {
            Sight::Lost
        }
    }

    fn score(&self, luma: &[u8]) -> f32 {
        let alive = self.pairs.iter().filter(|p| self.present(luma, p)).count();
        alive as f32 / self.pairs.len() as f32
    }

    // 仍可见的笔画和旁边背景的平均亮度，用来判断淡入淡出和变色。
    fn levels(&self, luma: &[u8]) -> (f32, f32) {
        let (mut ink, mut rim, mut n) = (0u32, 0u32, 0u32);
        for p in self.pairs.iter().filter(|p| self.present(luma, p)) {
            ink += u32::from(luma[p.ink as usize]);
            rim += u32::from(luma[p.rim as usize]);
            n += 1;
        }
        let n = n.max(1) as f32;
        (ink as f32 / n, rim as f32 / n)
    }

    fn check(&mut self, time: u64, luma: &[u8]) -> State {
        self.chunks.fill(Tally::default());
        let mut all = Tally::default();
        for i in 0..self.pairs.len() {
            let sight = self.sight(luma, &self.pairs[i]);
            self.chunks[self.pairs[i].chunk as usize].add(sight);
            all.add(sight);
        }
        self.note_departures(time);
        if all.present * 2 < all.total {
            let since = *self.dying.get_or_insert(time);
            return if since == time || (all.washed_out() && time - since < MASK_MS) {
                State::Unsure
            } else {
                State::Gone(since)
            };
        }
        self.dying = None;
        if self.chunks.iter().any(Tally::is_lost) {
            return match self.partial {
                Some(at) => State::Changed(at),
                None => {
                    self.partial = Some(time);
                    State::Unsure
                }
            };
        }
        self.partial = None;
        State::Alive
    }

    fn fuse(&mut self, time: u64, crop: &Crop, luma: &[u8]) -> Result<(), String> {
        if self.home.is_some() {
            return Ok(());
        }
        // 首帧常把一小块背景当成笔画。连续几次都不见的点不再参与判断。
        let gone: Vec<bool> = self.pairs.iter().map(|p| !self.present(luma, p)).collect();
        let mut gone = gone.into_iter();
        for p in &mut self.pairs {
            p.missed = if gone.next() == Some(true) {
                p.missed.saturating_add(1)
            } else {
                0
            };
        }
        self.drop_pairs(time, |p| p.missed >= 3);
        let (ink, rim) = self.levels(luma);
        let gain = if self.bright {
            ink - self.ink_level
        } else {
            self.ink_level - ink
        };
        // 淡出和逐字变色的画面不参与合成，否则会把已经清楚的笔画重新压暗。
        if gain < -14.0 {
            return Ok(());
        }
        let p = &self.patch;
        let next = crop
            .part(p.left, p.top, p.right, p.bottom)
            .resize(p.width, p.height)?
            .into_raw();
        let mut clear = !self.clear && time >= self.start + BLEND_MS;
        // 刚出现时背景更干净，就不重来。之后换成和字一样亮的背景，字会看不清。
        let worse = if self.bright {
            rim - self.rim_level
        } else {
            self.rim_level - rim
        };
        if clear && worse > 24.0 {
            (self.clear, clear) = (true, false);
        }
        if gain > 10.0 || clear {
            // 还在淡入，或者前一句刚刚淡完，它的描边会留在合成图里。以更清楚的画面重新开始。
            self.clear |= clear;
            (self.ink_level, self.rim_level) = (ink, rim);
            (self.merged, self.dip) = (0, 0.0);
            self.fused.copy_from_slice(&next);
            self.single = next;
            self.recent.clear();
            return Ok(());
        }
        // 下一句淡入时，这一句往往还看得清。最近几帧先放着，确认字幕没有马上结束再合成。
        self.recent.push_back(next);
        self.dip = self.dip.min(gain);
        if self.recent.len() <= LAG {
            return Ok(());
        }
        let Some(next) = self.recent.pop_front() else {
            return Ok(());
        };
        if self.bright {
            for (a, &b) in self.fused.iter_mut().zip(&next) {
                *a = (*a).min(b);
            }
        } else {
            for (a, &b) in self.fused.iter_mut().zip(&next) {
                *a = (*a).max(b);
            }
        }
        self.single = next;
        self.merged += 1;
        if self.merged >= STEADY {
            self.best = None;
        }
        Ok(())
    }

    /// even 表示选区左右对称，它的中线就是画面的中线。
    /// after 是字幕消失之后的画面。前后两句有相同的字时没有意义，由调用方传 None。
    fn finish(
        mut self,
        end: u64,
        region_height: usize,
        layout: Layout,
        even: bool,
        after: Option<&[u8]>,
    ) -> Caption {
        self.restore_swept();
        let cores: Vec<_> = (0..self.lines.len()).map(|i| self.core(i)).collect();
        // 每一行的边界都要有把握，否则会把没算进来的那一行当成伸出边界的图案。
        let band = cores
            .iter()
            .copied()
            .collect::<Option<Vec<_>>>()
            .and_then(|c| {
                c.into_iter()
                    .map(|c| (c.top, c.bottom))
                    .reduce(|a, b| (a.0.min(b.0), a.1.max(b.1)))
            });
        let binary = self.wipe_backdrop(band, after);
        if self.faint {
            self.stretch();
        }
        let p = &self.patch;
        let raw = |data: Vec<u8>| {
            GrayImage::from_raw(p.width as u32, p.height as u32, data).expect("patch size")
        };
        let (fused, single) = (raw(self.fused), raw(self.single));
        let zoom = p.width as f64 / (p.right - p.left) as f64;
        // 合成后背景基本消失，重新定位能找回首帧漏掉的字，也能去掉混进来的背景。
        let known: Vec<Band> = self
            .lines
            .iter()
            .map(|line| {
                let map = |v: usize| (v as f64 / self.scale - p.top as f64) * zoom;
                let (top, bottom) = (map(line.top), map(line.bottom));
                Band {
                    mid: (top + bottom) / 2.0,
                    height: bottom - top,
                }
            })
            .collect();
        let mut found = lines::locate(&binary, &known, layout).lines;
        let mut rows = Vec::new();
        for (i, line) in self.lines.iter().enumerate() {
            let map = |v: usize, origin: usize| {
                ((v as f64 / self.scale - origin as f64) * zoom).max(0.0) as usize
            };
            let (top, bottom) = (map(line.top, p.top), map(line.bottom, p.top));
            let (left, right) = (map(line.left, p.left), map(line.right, p.left));
            let middle = (top + bottom) / 2;
            let better = found
                .iter()
                .position(|f| {
                    f.top <= middle && middle < f.bottom && f.left < right && f.right > left
                })
                .map(|i| found.swap_remove(i));
            let (mut l, mut t, mut r, mut b) =
                better.as_ref().map_or((left, top, right, bottom), |f| {
                    (f.left, f.top, f.right, f.bottom)
                });
            if let Some(core) = cores[i] {
                // 背景和字色接近时，合成图里可能认不出首尾的字，也可能把背景当成字。
                // 以逐帧核对过的笔画为准，首尾只多留一个偏旁的宽度。
                let tall = core.bottom - core.top;
                let mut reach = core.reach;
                // 强光里的字和旁边反差很小，逐帧核对不到；字距慢慢拉开时，两头的字一直在挪。
                // 首帧和合成图认出了同样的范围，又正好居中，就以它为准。白字压在同样明亮的
                // 背景上时，两边的背景也会像字，不能这样放宽。
                let both = (l.max(left), r.min(right));
                let centred = layout == Layout::Centred
                    && !self.faint
                    && (both.0 + both.1).abs_diff((p.centre * 2.0) as usize) * 5 <= tall * 3;
                if self.strict.is_some() || centred {
                    reach = (reach.0.min(both.0), reach.1.max(both.1));
                }
                l = l.max(reach.0.saturating_sub(tall / 3)).min(core.left);
                r = r.min(reach.1 + tall / 3).max(core.right);
                let slack = tall / 8;
                (t, b) = (
                    t.max(core.top.saturating_sub(slack)),
                    b.min(core.bottom + slack),
                );
            }
            // 发光的字上下粘连时，一行可能只认出半截，按整行字的高度裁图。
            let room = self.rooms[i].map(|(top, bottom)| (map(top, p.top), map(bottom, p.top)));
            if let Some((top, bottom)) = room.filter(|&room| partial(b.saturating_sub(t), room)) {
                // 字号本来就小的一行，上下是空的。
                if top < t && inked(&binary, l..r, top..t) > 0.03 {
                    t = top;
                }
                if bottom > b && inked(&binary, l..r, b..bottom) > 0.03 {
                    b = bottom;
                }
            }
            let h = b.saturating_sub(t).max(1);
            // 居中的一行偏在一边，缺的那一边多半还有字，只是和背景一样亮而没有认出来。
            // 偏得不多时也可能是标点或者排版造成的，那一边是暗的就不动。
            let around = (p.centre * 2.0) as usize;
            let lean = (l + r).abs_diff(around);
            let mut astray = false;
            if layout == Layout::Centred && lean * 5 > h * 3 {
                let (from, to) = (around.saturating_sub(r), around.saturating_sub(l));
                let empty = if from < l { from..l } else { r..to };
                let lit = inked(&binary, empty, t..b) > 0.2;
                let far = lean * 5 > h * 6;
                astray = even && far && !lit && lean * 2 > r - l;
                if far || lit {
                    (l, r) = (l.min(from), r.max(to));
                }
            }
            let (mx, my) = (h / 3, (h / 8).max(2));
            let (x0, y0) = (l.saturating_sub(mx), t.saturating_sub(my));
            let (x1, y1) = ((r + mx).min(p.width), (b + my).min(p.height));
            if x1 < x0 + 8 || y1 < y0 + 8 {
                continue;
            }
            let (w, tall) = ((x1 - x0) as u32, (y1 - y0) as u32);
            let cut = |image: &GrayImage| {
                image::imageops::crop_imm(image, x0 as u32, y0 as u32, w, tall).to_image()
            };
            let ink = GrayImage::from_fn(w, tall, |x, y| {
                let (x, y) = (x0 as u32 + x, y0 as u32 + y);
                let here = better
                    .as_ref()
                    .filter(|f| (f.left..f.right).contains(&(x as usize)))
                    .map_or(binary[(x, y)][0] == 0, |f| f.covers(x as usize, y as usize));
                image::Luma([if here { 0 } else { 255 }])
            });
            let marks = (x0..x1)
                .map(|x| {
                    // 一直亮到上下边缘的是背景，字不会碰到边缘。
                    let lit = |y: usize| binary[(x as u32, y as u32)][0] == 0;
                    !lit(y0) && !lit(y1 - 1) && (y0..y1).any(lit)
                })
                .collect();
            let part = |v: usize| (v as f64 / zoom + p.top as f64) / region_height as f64;
            rows.push(Row {
                fused: cut(&fused),
                single: cut(&single),
                ink,
                marks,
                mid: ((part(t) + part(b)) / 2.0) as f32,
                height: (part(b) - part(t)) as f32,
                spaced: Vec::new(),
                astray,
            });
        }
        Caption {
            start: self.start,
            end,
            rows,
        }
    }
}

/// 一行字幕在合成图里的可靠边界：笔画从头到尾都在，而且字幕出现之前没有。
#[derive(Clone, Copy)]
struct Core {
    left: usize,
    top: usize,
    right: usize,
    bottom: usize,
    /// 算上和前一句重合的笔画时，左右能到哪里。
    reach: (usize, usize),
}

impl Held {
    fn chunks_of(&self, line: usize) -> Range<usize> {
        let next = self.starts.get(line + 1).copied();
        self.starts[line]..next.unwrap_or(self.chunks.len())
    }

    fn note_departures(&mut self, time: u64) {
        for (i, chunk) in self.chunks.iter().enumerate() {
            let left = self.whole[i] >= SOLID && (chunk.present + chunk.masked) * 2 < self.whole[i];
            self.left_at[i] = left.then(|| self.left_at[i].unwrap_or(time));
        }
        if self.left_at.iter().all(Option::is_none) {
            self.intact = None;
        } else if self.intact.is_none() {
            self.intact = Some((self.fused.clone(), self.single.clone()));
        }
    }

    /// 不再核对这些笔画。首帧混进来的背景很快就会移开，不留；稳定显示过的先记着。
    fn drop_pairs(&mut self, time: u64, lost: impl Fn(&Pair) -> bool) {
        if self.pairs.iter().filter(|p| !lost(p)).count() < 12 {
            return;
        }
        let (gone, kept): (Vec<_>, Vec<_>) =
            std::mem::take(&mut self.pairs).into_iter().partition(lost);
        self.pairs = kept;
        if time >= self.grown + SETTLE_MS {
            self.passed.extend(gone);
        } else {
            for p in gone {
                self.whole[p.chunk as usize] -= 1;
            }
        }
    }

    /// 笔画从一端依次离开：逐字变成深色，或擦除退场。背景移开和整句消失都不是这样。
    fn swept(&self, line: usize) -> bool {
        let left: Vec<_> = self
            .chunks_of(line)
            .filter(|&i| self.whole[i] >= SOLID)
            .map(|i| self.left_at[i])
            .collect();
        let total = left.iter().flatten().count();
        let in_order = |run: Vec<u64>| {
            let steps = run.windows(2).filter(|w| w[0] < w[1]).count();
            run.len() == total && run.is_sorted() && steps >= 2
        };
        in_order(left.iter().map_while(|t| *t).collect())
            || in_order(left.iter().rev().map_while(|t| *t).collect())
    }

    fn restore_swept(&mut self) {
        let swept: Vec<_> = (0..self.lines.len())
            .filter(|&i| self.swept(i))
            .map(|i| self.chunks_of(i))
            .collect();
        if swept.is_empty() {
            return;
        }
        let passed = std::mem::take(&mut self.passed);
        let ours = |p: &Pair| swept.iter().any(|r| r.contains(&(p.chunk as usize)));
        self.pairs.extend(passed.into_iter().filter(ours));
        if let Some((fused, single)) = self.intact.take() {
            (self.fused, self.single) = (fused, single);
        }
    }

    fn core(&self, line: usize) -> Option<Core> {
        let Range {
            start: from,
            end: to,
        } = self.chunks_of(line);
        let mut chunks = vec![Vec::new(); to - from];
        let mut all = Vec::new();
        for p in &self.pairs {
            let chunk = p.chunk as usize;
            if !(from..to).contains(&chunk) {
                continue;
            }
            all.push(p.ink as usize);
            if !self.before.as_ref().is_some_and(|b| self.present(b, p)) {
                chunks[chunk - from].push(p.ink as usize);
            }
        }
        // 零星几个点不足以代表半个字。
        chunks.retain(|c| c.len() >= 6);
        let points: Vec<usize> = chunks.into_iter().flatten().collect();
        if points.len() < 40 {
            return None;
        }
        let (p, grid) = (&self.patch, self.grid);
        let x = |i: usize| ((i % grid.cols) * grid.dx).clamp(p.left, p.right) - p.left;
        let y = |i: usize| ((i / grid.cols) * grid.dy).clamp(p.top, p.bottom) - p.top;
        let xs = points.iter().map(|&i| x(i));
        let mut ys: Vec<usize> = points.iter().map(|&i| y(i)).collect();
        ys.sort_unstable();
        let trim = ys.len() / 100;
        let wide = |v: usize| v * p.width / (p.right - p.left);
        let tall = |v: usize| v * p.height / (p.bottom - p.top);
        Some(Core {
            left: wide(xs.clone().min()?),
            top: tall(ys[trim]),
            right: wide(xs.max()? + grid.dx),
            bottom: tall(ys[ys.len() - 1 - trim] + grid.dy),
            reach: (
                wide(all.iter().map(|&i| x(i)).min()?),
                wide(all.iter().map(|&i| x(i)).max()? + grid.dx),
            ),
        })
    }

    // 返回合成图的笔画图（白底黑字），并把字幕前后都在的画面图案从三张图里一起抹掉。
    fn wipe_backdrop(&mut self, band: Option<(usize, usize)>, after: Option<&[u8]>) -> GrayImage {
        let bright = self.bright;
        let beyond = |v: u8, limit: f32| {
            let v = f32::from(v);
            if bright {
                v > limit
            } else {
                v < limit
            }
        };
        let (w, h) = (self.patch.width, self.patch.height);
        let mask = |limit: f32| {
            GrayImage::from_fn(w as u32, h as u32, |x, y| {
                let ink = beyond(self.fused[y as usize * w + x as usize], limit);
                image::Luma([if ink { 0 } else { 255 }])
            })
        };
        // 用更严的阈值区分笔画，避免文字隔着柔和的描边与背后的图案粘连。
        let strict = self.rim_level + (self.ink_level - self.rim_level) * 0.75;
        let middle = (self.ink_level + self.rim_level) / 2.0;
        // 发光忽明忽暗，阈值跟着合成图里的字色走。
        let margin = self.gap - self.dip;
        let cut = match self.strict {
            Some(_) if bright => (self.ink_level - margin).max(middle),
            Some(_) => (self.ink_level + margin).min(middle),
            None if self.faint => strict,
            None => middle,
        };
        let binary = mask(cut);
        if self.faint {
            // 描边一断，字就会和同样明亮的背景连成一片，先把成片的背景抹掉。
            let size = self.lines.iter().map(Line::height).max().unwrap_or(1) as f64 / self.scale;
            let size = size * self.patch.width as f64 / (self.patch.right - self.patch.left) as f64;
            let slabs = lines::slabs(&binary, size as usize);
            return self.erase(&slabs, binary);
        }
        let others: Vec<&[u8]> = self.before.as_deref().into_iter().chain(after).collect();
        let Some(band) = band.filter(|_| !others.is_empty()) else {
            return binary;
        };
        let (p, grid) = (&self.patch, self.grid);
        let outside = |i: usize, x: usize, y: usize| {
            let tx = (p.left + x * (p.right - p.left) / w) / grid.dx;
            let ty = (p.top + y * (p.bottom - p.top) / h) / grid.dy;
            let at = ty.min(grid.rows - 1) * grid.cols + tx.min(grid.cols - 1);
            beyond(others[i][at], cut)
        };
        let solid = mask(strict);
        let Some(pattern) = lines::backdrop(&solid, band, others.len(), outside) else {
            return binary;
        };
        let text: Vec<bool> = solid
            .as_raw()
            .iter()
            .zip(&pattern)
            .map(|(&v, &p)| v == 0 && !p)
            .collect();
        self.clear(&pattern, &text, binary)
    }

    fn erase(&mut self, pattern: &[bool], binary: GrayImage) -> GrayImage {
        let text: Vec<bool> = binary
            .as_raw()
            .iter()
            .zip(pattern)
            .map(|(&v, &p)| v == 0 && !p)
            .collect();
        self.clear(pattern, &text, binary)
    }

    // 连同图案的柔和边缘一起抹掉，但不碰紧挨着的笔画。
    fn clear(&mut self, pattern: &[bool], text: &[bool], mut binary: GrayImage) -> GrayImage {
        let (w, h) = (self.patch.width, self.patch.height);
        let near = |x: usize, y: usize, r: usize, marks: &[bool]| {
            (y.saturating_sub(r)..(y + r + 1).min(h)).any(|y| {
                marks[y * w + x.saturating_sub(r)..y * w + (x + r + 1).min(w)].contains(&true)
            })
        };
        let blank = self.rim_level as u8;
        for y in 0..h {
            for x in 0..w {
                if near(x, y, 3, pattern) && !near(x, y, 1, text) {
                    let i = y * w + x;
                    (self.fused[i], self.single[i]) = (blank, blank);
                    binary.as_mut()[i] = 255;
                }
            }
        }
        binary
    }

    // 识别模型按常见的明暗反差训练。把描边到字色的一小段亮度拉开，不改变笔画形状。
    fn stretch(&mut self) {
        let range = (self.ink_level - self.rim_level).max(1.0);
        let low = self.rim_level - range;
        for v in self.fused.iter_mut().chain(&mut self.single) {
            *v = ((f32::from(*v) - low) * 127.5 / range).clamp(0.0, 255.0) as u8;
        }
    }
}

impl Patch {
    fn around(
        lines: &[Line],
        rooms: &[Option<(usize, usize)>],
        scale: f64,
        crop: &Crop,
        centred: bool,
    ) -> Self {
        let h = lines.iter().map(Line::height).max().unwrap_or(1);
        let small = lines.iter().map(Line::height).min().unwrap_or(1);
        let to = |v: usize| (v as f64 / scale) as usize;
        let edge = |v: usize| (v as f64 / scale).ceil() as usize;
        let left = lines.iter().map(|l| l.left).min().unwrap_or(0);
        let right = lines.iter().map(|l| l.right).max().unwrap_or(0);
        let top = lines.iter().map(|l| l.top).min().unwrap_or(0);
        let bottom = lines.iter().map(|l| l.bottom).max().unwrap_or(0);
        let (top, bottom) = lines
            .iter()
            .zip(rooms)
            .filter_map(|(line, room)| room.filter(|&room| partial(line.height(), room)))
            .fold((top, bottom), |(t, b), room| (t.min(room.0), b.max(room.1)));
        // 居中的字幕偏在一边，多半是另一边有字和背景分不开，两边取同样远。
        let whole = (crop.width as f64 * scale) as usize;
        let (left, right) = if centred && (left + right).abs_diff(whole) * 5 > h * 3 {
            (
                left.min(whole.saturating_sub(right)),
                right.max(whole.saturating_sub(left)),
            )
        } else {
            (left, right)
        };
        // 首尾各留一个半字，给首帧没认出的字和后来的重新定位留出余量。
        let (left, right) = (to(left.saturating_sub(h * 3 / 2)), edge(right + h * 3 / 2));
        let (top, bottom) = (to(top.saturating_sub(h / 2)), edge(bottom + h / 2));
        let (right, bottom) = (right.min(crop.width), bottom.min(crop.height));
        // 识别模型的输入字高为 48，原图更大的字没有必要保留全部像素。
        // 首帧可能把背景也算进行高，因此留出一倍余量。
        let zoom = scale * (100.0 / small as f64).min(1.0);
        Self {
            left,
            top,
            right,
            bottom,
            centre: (crop.width as f64 / 2.0 - left as f64) * zoom,
            width: (((right - left) as f64 * zoom).round() as usize).max(8),
            height: (((bottom - top) as f64 * zoom).round() as usize).max(8),
        }
    }
}

/// 一行的高度明显不到已知的行高，多半只认出了半截字。
fn partial(height: usize, room: (usize, usize)) -> bool {
    height * 4 < (room.1 - room.0) * 3
}

/// 一块区域里有多大比例和字一样亮。
fn inked(binary: &GrayImage, xs: Range<usize>, ys: Range<usize>) -> f64 {
    let (width, height) = (binary.width() as usize, binary.height() as usize);
    let (xs, ys) = (xs.start..xs.end.min(width), ys.start..ys.end.min(height));
    let area = xs.len() * ys.len();
    let dark = |y: usize| {
        let row = &binary.as_raw()[y * width..][..width];
        row[xs.clone()].iter().filter(|&&p| p == 0).count()
    };
    if area == 0 {
        return 0.0;
    }
    ys.map(dark).sum::<usize>() as f64 / area as f64
}

/// 每一行对应哪一处已知的歌词，返回那里的上下边界。
fn rooms(lines: &[Line], known: &[Band]) -> Vec<Option<(usize, usize)>> {
    let middle = |l: &Line| (l.top + l.bottom) as f64 / 2.0;
    lines
        .iter()
        .enumerate()
        .map(|(i, line)| {
            let free = |b: &&Band| {
                let (top, bottom) = (b.mid - b.height / 2.0, b.mid + b.height / 2.0);
                let clear = lines.iter().enumerate().all(|(k, other)| {
                    let shared = bottom.min(other.bottom as f64) - top.max(other.top as f64);
                    k == i || shared * 6.0 <= b.height
                });
                clear && (top..bottom).contains(&middle(line))
            };
            known
                .iter()
                .filter(free)
                .min_by(|a, b| {
                    let far = |b: &Band| (b.mid - middle(line)).abs();
                    far(a).total_cmp(&far(b))
                })
                .map(|b| {
                    let (top, bottom) = (b.mid - b.height / 2.0, b.mid + b.height / 2.0);
                    (top.max(0.0) as usize, bottom as usize)
                })
        })
        .collect()
}

fn signed(luma: &[u8], ink: usize, rim: usize, bright: bool) -> i16 {
    let diff = i16::from(luma[ink]) - i16::from(luma[rim]);
    if bright {
        diff
    } else {
        -diff
    }
}

// 沿历史画面回溯，找到这些笔画第一次出现的时刻。
fn appeared(held: &Held, history: &VecDeque<(u64, Vec<u8>)>, floor: u64) -> u64 {
    history
        .iter()
        .rev()
        .filter(|frame| frame.0 < held.start)
        .take_while(|frame| frame.0 >= floor && held.score(&frame.1) >= 0.5)
        .last()
        .map_or(held.start, |frame| frame.0)
}

fn overlaps(a: &Line, b: &Line) -> bool {
    let middle = (a.top + a.bottom) / 2;
    b.top <= middle && middle < b.bottom && a.left < b.right && b.left < a.right
}

pub(super) struct Tracker {
    region: Region,
    contrast: Contrast,
    rows: Vec<Place>,
    /// 横排字幕左右居中；竖排字幕转置后从固定位置写起。
    layout: Layout,
    size: (u32, u32),
    full: u32,
    grid: Option<Grid>,
    history: VecDeque<(u64, Vec<u8>)>,
    spare: Vec<u8>,
    outline: Vec<u8>,
    seen: Vec<u8>,
    held: Option<Held>,
    /// 新字幕的起点不能早于上一屏的终点。
    floor: u64,
    /// 刚被舍弃的短暂候选。逐字居中展开时，每个中间状态只存在很短时间。
    ghost: Option<(u64, u64, usize, usize)>,
    /// 摇摆的字幕对不上以后认出的是哪些字、从什么时候开始。
    coming: Option<(u64, Vec<Line>)>,
    probe_at: u64,
    /// 连续几次没有找到字幕。
    misses: u8,
    /// 各行歌词有没有亮到过平常的阈值。
    lit: Vec<bool>,
}

impl Tracker {
    /// rows 是事先探测到的歌词行，可以为空。
    pub(super) fn new(
        region: Region,
        contrast: Contrast,
        rows: Vec<Place>,
        layout: Layout,
    ) -> Self {
        let lit = vec![false; rows.len()];
        Self {
            region,
            contrast,
            rows,
            layout,
            size: (0, 0),
            full: 0,
            grid: None,
            history: VecDeque::with_capacity(HISTORY + 1),
            spare: Vec::new(),
            outline: Vec::new(),
            seen: Vec::new(),
            held: None,
            floor: 0,
            ghost: None,
            coming: None,
            probe_at: 0,
            misses: 0,
            lit,
        }
    }

    /// full 是整幅画面的宽度，用来决定要不要放大。竖排时传进来的只是转置后的选区。
    pub(super) fn frame(
        &mut self,
        time: u64,
        (width, height): (u32, u32),
        stride: usize,
        y: &[u8],
        full: u32,
    ) -> Result<Option<Caption>, String> {
        let crop = Crop::new(self.region, width, height, stride, y)?;
        self.full = full;
        let mut closed = None;
        if self.size != (width, height) {
            closed = self.close(time, None);
            self.history.clear();
            self.seen.clear();
            self.size = (width, height);
            self.grid = Some(crop.grid());
        }
        let mut luma = std::mem::take(&mut self.spare);
        crop.thumb(&mut luma)?;
        let mut fresh = None;
        let mut since = None;
        if let Some(held) = &mut self.held {
            let state = held.check(time, &luma);
            if time >= held.moved_at + REST_MS {
                held.home = None;
            }
            // 有一行已经走了、另一行还在摇摆时，从少了一行的时候算起。
            let missing = held.missing;
            let first = |t: u64| missing.map_or(t, |since| since.min(t));
            match state {
                State::Alive => {
                    (held.lacking, held.missing, held.sure) = (None, None, None);
                    // 等待确认是否换了字时先不合成，避免把两个字叠在一起。
                    let settled = held
                        .pending
                        .as_ref()
                        .is_none_or(|p| p.kind != Kind::Replaced);
                    if settled && time >= held.fuse_at {
                        held.fuse_at = time + FUSE_MS;
                        held.fuse(time, &crop, &luma)?;
                    }
                    if time >= held.look_at {
                        // 刚出现或正在逐字展开时频繁核对，稳定以后放宽。
                        held.look_at = time + if time - held.grown < 2500 { 160 } else { 480 };
                        closed = self.look(time, &crop, &luma)?;
                    }
                }
                State::Unsure => {}
                State::Gone(end) => {
                    let end = first(end);
                    let mut found = self.find(&crop, true)?;
                    if self.follow(time, &crop, &luma, found.as_ref())? {
                        self.coming = None;
                    } else {
                        let swaying = self.swaying();
                        self.note_coming(time, end, found.as_ref());
                        if !swaying || found.is_none() || time >= end + SWAY_MS {
                            closed = self.close(end, Some(&luma));
                            let coming = self.coming.take();
                            since = coming.filter(|_| swaying).map(|c| c.0);
                            // 收紧的阈值是给刚才那一句的。下一句用平常的阈值也认得全，就不再收紧。
                            if let Some(narrow) = found.take_if(|f| f.strict.is_some()) {
                                let plain = self.find(&crop, true)?;
                                let fuller = |f: &Found| {
                                    narrow.width() > f.width() + narrow.lines[0].height() / 2
                                };
                                found = plain.filter(|f| !fuller(f)).or(Some(narrow));
                            }
                            fresh = Some(found);
                        }
                    }
                }
                State::Changed(at) => {
                    let at = first(at);
                    closed = self.suspect(time, &crop, &luma, at)?;
                }
            }
        }
        self.history.push_back((time, luma));
        if self.history.len() > HISTORY {
            self.spare = self.history.pop_front().map(|f| f.1).unwrap_or_default();
        }
        if self.held.is_none() && (fresh.is_some() || time >= self.probe_at) {
            self.probe_at = time + PROBE_MS;
            let found = match fresh {
                Some(found) => found,
                None => self.find(&crop, false)?,
            };
            if let Some(found) = found {
                self.open(time, &crop, found)?;
                // 摇摆的字幕没有停在原处，沿历史画面回溯不到真正的出现时刻。
                if let (Some(held), Some(since)) = (&mut self.held, since) {
                    held.start = held.start.min(since.max(self.floor));
                }
            }
        }
        Ok(closed)
    }

    fn swaying(&self) -> bool {
        self.held.as_ref().is_some_and(|h| h.home.is_some())
    }

    /// 摇摆的字幕离开后，要等一会儿才确认换了句。记下新的一句是从什么时候开始的。
    fn note_coming(&mut self, time: u64, end: u64, found: Option<&Found>) {
        let Some(found) = found else {
            self.coming = None;
            return;
        };
        let same = |lines: &[Line]| {
            let mut pairs = lines.iter().zip(&found.lines);
            lines.len() == found.lines.len() && pairs.all(|(a, b)| lines::drift(a, b).is_some())
        };
        if !self.coming.as_ref().is_some_and(|c| same(&c.1)) {
            // 前一句刚走就认出了它，中间没有空档。
            let at_once = self.history.back().is_none_or(|f| f.0 <= end);
            let from = if at_once { end } else { time };
            self.coming = Some((from, found.lines.clone()));
        }
    }

    /// 还是同一屏字、只是整行在轻轻摇摆时，换成新位置的笔画接着跟踪。
    fn follow(
        &mut self,
        time: u64,
        crop: &Crop,
        luma: &[u8],
        found: Option<&Found>,
    ) -> Result<bool, String> {
        let (Some(held), Some(found)) = (&mut self.held, found) else {
            return Ok(false);
        };
        let Some(mut same) = held.compare(time, found) else {
            return Ok(false);
        };
        let sure = held.sure.take().filter(|_| same.poorer && !same.fuller);
        let back = sure.and_then(|s| Some((s.compare(time, found).filter(|m| !m.poorer)?, s)));
        let reverted = back.is_some();
        if let Some((matched, sure)) = back {
            *held = *sure;
            held.doubted = true;
            same = matched;
        }
        // 一行不见了，又在别处多出一行，是换了字。
        let moved = same.fewer && same.fuller;
        // 没有挪动，是被画面遮住或者换了背景。
        if same.most < 2 && !reverted {
            if let Some(since) = held.lacking.filter(|_| same.poorer && !moved) {
                // 剩下的字一直都在，接着上一句开始。
                self.coming = Some((held.missing.unwrap_or(since), found.lines.clone()));
            }
            return Ok(false);
        }
        if same.poorer {
            // 少了一整行，多半是真的走了；同一行少认出几个字，多半是发光盖住了。
            let since = *held.lacking.get_or_insert(time);
            held.missing = held.missing.or(Some(time)).filter(|_| same.fewer);
            let patience = if same.fewer { REST_MS } else { MISS_MS };
            if moved {
                return Ok(false);
            }
            if time >= since + patience {
                self.coming = Some((held.missing.unwrap_or(since), found.lines.clone()));
                return Ok(false);
            }
            // 这一帧没认全，留着原来的字。
            held.home = Some(same.home);
            held.moved_at = time;
            held.dying = None;
            held.partial = Some(time);
            return Ok(true);
        }
        let Some(mut next) = Held::new(time, found.clone(), crop, luma)? else {
            return Ok(false);
        };
        let Some(mut held) = self.held.take() else {
            return Ok(false);
        };
        (next.start, next.grown) = (held.start, held.grown);
        next.home = Some(same.homes);
        next.doubted = held.doubted;
        next.before.clone_from(&held.before);
        if !same.fuller {
            // 发光时强时弱，留下字和背景反差最大的一帧。静止时合成的图已经压掉背景，
            // 反差相近时比单独一帧可靠。
            let best = held.best.take().unwrap_or_else(|| Box::new(held));
            let clearness = |h: &Held| (h.ink_level - h.rim_level).abs();
            let bonus = if best.merged >= STEADY { 1.3 } else { 1.0 };
            if clearness(&best) * bonus > clearness(&next) {
                next.best = Some(best);
            }
        } else if !held.doubted {
            next.sure = Some(Box::new(held));
        }
        self.held = Some(next);
        Ok(true)
    }

    pub(super) fn finish(&mut self, end: u64) -> Option<Caption> {
        self.close(end, None)
    }

    fn find(&mut self, crop: &Crop, force: bool) -> Result<Option<Found>, String> {
        let levels = crop.signature(self.contrast, self.full < 1280, true, &mut self.outline)?;
        // 和上次没找到字幕的画面相同，不必再分行。
        if !force && frames::same_edges(&self.seen, &self.outline) {
            return Ok(None);
        }
        let image = crop.render(self.full, self.contrast, levels.cutoff, levels.expand)?;
        let expected: Vec<Band> = self
            .rows
            .iter()
            .map(|row| {
                let unit = f64::from(image.height()) / self.region.height;
                Band {
                    mid: (row.mid - self.region.y) * unit,
                    height: row.height * unit,
                }
            })
            .collect();
        let mut best = lines::locate(&image, &expected, self.layout);
        for (lit, band) in self.lit.iter_mut().zip(&expected) {
            *lit |= best.lines.iter().any(|l| band.holds(l.top, l.bottom));
        }
        let bright = best.bright;
        let (mut faint, mut narrow) = (false, None);
        let placed = |lines: &[Line]| {
            expected.is_empty()
                || lines
                    .iter()
                    .any(|l| expected.iter().any(|b| b.holds(l.top, l.bottom)))
        };
        // 描边在哪个亮度断开因字而异，取成行最完整的一次。
        for cutoff in levels.faint.into_iter().flatten() {
            let strict = crop.render(self.full, self.contrast, cutoff, false)?;
            let found = lines::locate(&strict, &expected, self.layout);
            if !found.lines.is_empty()
                && placed(&found.lines)
                && (found.score > best.score || !placed(&best.lines))
            {
                (best, faint) = (found, true);
            }
        }
        // 字外面有强光，几个字连成一片时会漏掉。收紧阈值，认出的字明显更多才采用。
        // 已经这样认出来的一句继续用收紧的阈值，免得笔画一粗一细。
        let narrowed = self.held.as_ref().is_some_and(|h| h.strict.is_some());
        if let Some(cutoff) = levels
            .strict
            .filter(|_| (best.glued || narrowed) && !faint && !best.lines.is_empty())
        {
            let strict = crop.render(self.full, self.contrast, cutoff, false)?;
            let found = lines::locate(&strict, &expected, self.layout);
            let size = |lines: &[Line]| -> usize {
                lines.iter().map(|l| (l.right - l.left) * l.height()).sum()
            };
            if placed(&found.lines)
                && (found.score * 10 > best.score * 11
                    && size(&found.lines) * 10 > size(&best.lines) * 11
                    || narrowed
                        && found.lines.len() >= best.lines.len()
                        && size(&found.lines) * 10 > size(&best.lines) * 9)
            {
                (best, narrow) = (found, Some(cutoff));
            }
        }
        // 画面很亮时平常的阈值也高，很细的笔画会断得连不成行。已知的歌词行有空着的，就放宽再认一次。
        // 没有字幕的时候不必每次都试，出现的时刻随后会沿历史画面回溯。
        let filled = |lines: &[Line]| {
            let taken = |b: &&Band| lines.iter().any(|l| b.holds(l.top, l.bottom));
            expected.iter().filter(taken).count()
        };
        let idle = best.lines.is_empty() && !force && self.held.is_none();
        if idle {
            self.misses = (self.misses + 1) % 4;
        }
        let wanted = levels.loose.filter(|_| {
            // 按描边认出来的，只有另一行还空着时才再认。
            (!faint || filled(&best.lines) > 0)
                && narrow.is_none()
                && expected.len() <= 2
                && filled(&best.lines) < expected.len()
        });
        let later = idle && self.misses != 0 && wanted.is_some();
        if let Some(cutoff) = wanted.filter(|_| !later) {
            let loose = crop.render(self.full, self.contrast, cutoff, false)?;
            let mut found = lines::locate(&loose, &expected, self.layout);
            // 新认出的一行在平常的阈值下也该有不少笔画，只是断开了。整行都暗的是还没唱到的歌词。
            // 从来没有亮过的那一行，本来就是这么暗。两行都还没有的时候，多半只是画面里的东西。
            let begun = expected.len() == 1 || filled(&best.lines) > 0;
            let dim = |line: &Line| {
                let taken = |l: &Line| overlaps(line, l) || overlaps(l, line);
                let usual = expected
                    .iter()
                    .zip(&self.lit)
                    .any(|(b, lit)| !lit && b.holds(line.top, line.bottom));
                !(begun && usual) && !best.lines.iter().any(taken) && !line.is_inked(&image)
            };
            found.lines.retain(|line| !dim(line));
            if filled(&found.lines) > filled(&best.lines) {
                (best, faint) = (found, false);
            }
        }
        let lines = best.lines;
        if lines.is_empty() {
            std::mem::swap(&mut self.seen, &mut self.outline);
            if later {
                // 静止的画面也要留到放宽认过一次为止。
                self.seen.clear();
            }
            return Ok(None);
        }
        self.seen.clear();
        let bright = match self.contrast {
            Contrast::Light => true,
            Contrast::Dark => false,
            Contrast::Original => bright,
        };
        Ok(Some(Found {
            bright,
            faint,
            strict: narrow,
            lines,
            centred: self.layout == Layout::Centred,
            known: expected,
            scale: image.width() as f64 / crop.width as f64,
        }))
    }

    fn open(&mut self, time: u64, crop: &Crop, found: Found) -> Result<(), String> {
        let Some((_, luma)) = self.history.back() else {
            return Ok(());
        };
        let Some(mut held) = Held::new(time, found, crop, luma)? else {
            return Ok(());
        };
        held.start = appeared(&held, &self.history, self.floor);
        // 淡入的前几帧已经有很浅的字，优先取更早一点的画面。
        let mut before = self.history.iter().rev().filter(|f| f.0 < held.start);
        held.before = before
            .clone()
            .find(|f| f.0 + 100 <= held.start)
            .or_else(|| before.next())
            .map(|f| f.1.clone());
        if let Some((start, end, top, bottom)) = self.ghost.take() {
            let (h, line) = (bottom - top, &held.lines[0]);
            // 同一位置紧接着的短暂候选是逐字展开的前半句。
            if held.start <= end + 50
                && line.top.abs_diff(top) * 4 <= h
                && line.bottom.abs_diff(bottom) * 4 <= h
            {
                held.start = held.start.min(start.max(self.floor));
            }
        }
        self.held = Some(held);
        Ok(())
    }

    // 有半个字的笔画不见了：可能只换了一个字，也可能是首帧混进来的背景移开了。
    fn suspect(
        &mut self,
        time: u64,
        crop: &Crop,
        luma: &[u8],
        at: u64,
    ) -> Result<Option<Caption>, String> {
        let found = self.find(crop, true)?;
        if self.follow(time, crop, luma, found.as_ref())? || (self.swaying() && time < at + SWAY_MS)
        {
            return Ok(None);
        }
        self.coming = None;
        let Some(held) = &mut self.held else {
            return Ok(None);
        };
        let next = match found {
            Some(found) => Held::new(time, found, crop, luma)?,
            None => None,
        };
        let Some(mut next) = next else {
            held.forget_lost_chunks(time);
            return Ok(None);
        };
        if held.lost_line() {
            let closed = self.close(at, None);
            next.start = at.max(self.floor);
            self.held = Some(next);
            return Ok(closed);
        }
        held.forget_lost_chunks(time);
        let before = self.history.iter().rev().find(|(t, _)| *t < at);
        if let Some((_, old)) = before.filter(|(_, old)| next.is_new_to(old)) {
            // 只留下刚出现的笔画。真正的新字会停在原处，移动的背景不会。
            let kept: Vec<bool> = next.pairs.iter().map(|p| !next.present(old, p)).collect();
            let mut kept = kept.into_iter();
            next.pairs.retain(|_| kept.next() == Some(true));
            next.start = at;
            held.look_at = time + 100;
            held.pending = Some(Box::new(Pending {
                kind: Kind::Replaced,
                fresh: next,
                seen: time,
            }));
        }
        Ok(None)
    }

    // 字幕仍在，核对是否逐字变长、多出一行，或已悄悄换成别的字。
    fn look(&mut self, time: u64, crop: &Crop, luma: &[u8]) -> Result<Option<Caption>, String> {
        let replaced = match self.held.as_mut().and_then(|h| h.pending.as_deref()) {
            Some(p) if p.kind == Kind::Replaced => Some((
                p.fresh.score(luma) >= 0.8,
                time >= p.seen + REPLACE_MS,
                p.fresh.start,
            )),
            _ => None,
        };
        match (replaced, &mut self.held) {
            (Some((true, false, _)), Some(held)) => {
                held.look_at = time + 100;
                return Ok(None);
            }
            (Some((false, ..)), Some(held)) => held.pending = None,
            _ => {}
        }
        let replaced = replaced.filter(|r| r.0).map(|r| r.2);
        let Some(found) = self.find(crop, replaced.is_some())? else {
            return Ok(None);
        };
        if let Some(at) = replaced {
            let Some(mut next) = Held::new(time, found, crop, luma)? else {
                return Ok(None);
            };
            let closed = self.close(at, None);
            next.start = at.max(self.floor);
            self.held = Some(next);
            return Ok(closed);
        }
        if self.swaying() {
            // 换句时原来的笔画会离开，由那时的核对来处理。
            self.follow(time, crop, luma, Some(&found))?;
            return Ok(None);
        }
        let Some(held) = &mut self.held else {
            return Ok(None);
        };
        let h = held.lines[0].height();
        let known = held
            .lines
            .iter()
            .all(|line| found.lines.iter().any(|f| overlaps(line, f)));
        let more = found.lines.len() > held.lines.len();
        let longer = found.lines.len() == held.lines.len()
            && found
                .lines
                .iter()
                .zip(&held.lines)
                .any(|(f, line)| f.right > line.right + h / 2 || f.left + h / 2 < line.left);
        let kind = match (known, more, longer) {
            (false, ..) => Kind::Elsewhere,
            (_, true, _) => Kind::More,
            (.., true) => Kind::Longer,
            _ if held.smeared(&found, luma) => Kind::Spread,
            _ => {
                held.pending = None;
                return Ok(None);
            }
        };
        let Some(mut next) = Held::new(time, found.clone(), crop, luma)? else {
            return Ok(None);
        };
        let confirmed = held
            .pending
            .take()
            .filter(|p| p.kind == kind && p.fresh.score(luma) >= 0.8);
        let pending = match confirmed {
            Some(pending) => pending,
            None => {
                let Some(mut fresh) = Held::new(time, found, crop, luma)? else {
                    return Ok(None);
                };
                if kind == Kind::Spread {
                    // 只看挪到了新位置的笔画，一闪而过的图案不会一直停在那里。
                    let cols = held.grid.cols;
                    fresh.pairs.retain(|p| {
                        let at = p.ink as usize;
                        held.faded(at % cols, at / cols, luma)
                    });
                } else {
                    fresh.keep_new_strokes(&held.lines);
                }
                fresh.start = appeared(&fresh, &self.history, held.start);
                Box::new(Pending {
                    kind,
                    fresh,
                    seen: time,
                })
            }
        };
        if pending.fresh.pairs.len() < 12 {
            return Ok(None);
        }
        if time < pending.seen + SETTLE_MS {
            held.look_at = held.look_at.min(time + 100);
            held.pending = Some(pending);
            return Ok(None);
        }
        let since = pending.fresh.start;
        if matches!(kind, Kind::Longer | Kind::Spread)
            || (kind == Kind::More && since <= held.start)
        {
            // 逐字出现、字距拉开，或首帧漏掉的一行。仍是同一屏字幕。
            next.start = held.start;
            next.before = held.before.take();
            self.held = Some(next);
            return Ok(None);
        }
        let closed = self.close(since, None);
        next.start = since.max(self.floor);
        self.held = Some(next);
        Ok(closed)
    }

    fn close(&mut self, end: u64, after: Option<&[u8]>) -> Option<Caption> {
        let mut held = self.held.take()?;
        let grid = self.grid?;
        if end < held.start + GHOST_MS {
            let line = &held.lines[0];
            let start = match self.ghost {
                Some((start, last, ..)) if held.start <= last + 50 => start,
                _ => held.start,
            };
            self.ghost = Some((start, end, line.top, line.bottom));
            return None;
        }
        self.ghost = None;
        self.floor = end;
        if let Some(best) = held.best.take() {
            held = Held {
                start: held.start,
                ..*best
            };
        }
        // 手动框选的区域可能偏在一边，字幕不在它的正中。
        let even = (self.region.x * 2.0 + self.region.width - 100.0).abs() <= 2.0;
        Some(held.finish(end, grid.dy * grid.rows, self.layout, even, after))
    }
}

/// 同一屏字在两个画面里的对应关系。
struct Match {
    /// 挪动最多的半个字挪了多远。
    most: usize,
    /// 新画面里认出的更多，或者没认全。两种可能同时出现。
    fuller: bool,
    poorer: bool,
    /// 少了一整行。
    fewer: bool,
    /// 手里各行最初的位置，以及新画面里各行最初的位置。
    home: Vec<usize>,
    homes: Vec<usize>,
}

impl Held {
    /// 新画面里是不是还是这一屏字。
    fn compare(&self, time: u64, found: &Found) -> Option<Match> {
        if self.scale != found.scale {
            return None;
        }
        let middle = |l: &Line| (l.top + l.bottom) / 2;
        let home = match &self.home {
            Some(home) => home.clone(),
            None => self.lines.iter().map(middle).collect(),
        };
        // 离最初的位置不超过四成行高才算摇摆，一直往一个方向移动的是滚动的歌词。
        let stays = |new: &Line, old: &Line, home: usize| {
            middle(new).abs_diff(home) * 5 <= old.height().max(new.height()) * 2
        };
        let (mut most, mut seen) = (0, 0);
        let (mut fuller, mut poorer) = (false, false);
        let mut homes = Vec::new();
        for new in &found.lines {
            let same = self
                .lines
                .iter()
                .zip(&home)
                .find(|(old, home)| stays(new, old, **home));
            let Some((old, &home)) = same else {
                // 晃动时上下两行偶尔碰在一起，只认出其中一行，随后才认出另一行。
                if time > self.start + 1000 {
                    return None;
                }
                fuller = true;
                homes.push(middle(new));
                continue;
            };
            let drift = lines::drift(old, new)?;
            most = most.max(drift.most);
            fuller |= drift.extent == Extent::Longer;
            poorer |= drift.extent == Extent::Shorter;
            homes.push(home);
            seen += 1;
        }
        let fewer = seen < self.lines.len();
        Some(Match {
            most,
            fuller,
            poorer: poorer || fewer,
            fewer,
            home,
            homes,
        })
    }

    /// 画面里这一点是笔画，在合成图里却早已不是。
    fn faded(&self, tx: usize, ty: usize, luma: &[u8]) -> bool {
        let (p, grid) = (&self.patch, self.grid);
        let zoom = p.width as f64 / (p.right - p.left) as f64;
        let map = |v: usize, origin: usize| (v as f64 - origin as f64) * zoom;
        let (x, y) = (map(tx * grid.dx, p.left), map(ty * grid.dy, p.top));
        if x < 0.0 || y < 0.0 || x as usize >= p.width || y as usize >= p.height {
            return false;
        }
        let merged = f32::from(self.fused[y as usize * p.width + x as usize]);
        let middle = (self.ink_level + self.rim_level) / 2.0;
        // 比别的字暗一些的字一直都在，合成前后一样亮。
        let change = (f32::from(luma[ty * grid.cols + tx]) - merged).abs();
        (merged > middle) != self.bright && change * 2.0 > (self.ink_level - self.rim_level).abs()
    }

    /// 画面里清清楚楚的字，在合成图里有没有一个字以上已经不见了。
    fn smeared(&self, found: &Found, luma: &[u8]) -> bool {
        if self.faint || found.faint || found.bright != self.bright || self.merged == 0 {
            return false;
        }
        let (grid, scale) = (self.grid, self.scale);
        let span = |from: usize, to: usize, step: usize, count: usize| {
            let at = |v: usize| (v as f64 / scale / step as f64) as usize;
            at(from)..(at(to) + 1).min(count)
        };
        found.lines.iter().any(|line| {
            let unit = (line.height() / 2).max(4);
            let mut chunks = vec![(0, 0); (line.right - line.left) / unit + 2];
            for ty in span(line.top, line.bottom, grid.dy, grid.rows) {
                for tx in span(line.left, line.right, grid.dx, grid.cols) {
                    let x = ((tx * grid.dx) as f64 * scale) as usize;
                    let y = ((ty * grid.dy) as f64 * scale) as usize;
                    if line.covers(x, y) {
                        let (all, gone) = &mut chunks[x.saturating_sub(line.left) / unit];
                        *all += 1;
                        *gone += u16::from(self.faded(tx, ty, luma));
                    }
                }
            }
            // 字和字之间的空隙里没有笔画。
            chunks.retain(|c| c.0 >= SOLID);
            chunks
                .windows(2)
                .any(|pair| pair.iter().all(|&(all, gone)| gone * 2 > all))
        })
    }

    fn keep_new_strokes(&mut self, old: &[Line]) {
        let (grid, scale) = (self.grid, self.scale);
        self.pairs.retain(|p| {
            let (tx, ty) = (p.ink as usize % grid.cols, p.ink as usize / grid.cols);
            let x = ((tx * grid.dx) as f64 * scale) as usize;
            let y = ((ty * grid.dy) as f64 * scale) as usize;
            !old.iter().any(|line| {
                let h = line.height();
                x < line.right + h / 8 && x + h / 8 >= line.left && y >= line.top && y < line.bottom
            })
        });
    }

    // 有没有半个字以上的笔画在这帧画面里还不存在。
    fn is_new_to(&self, luma: &[u8]) -> bool {
        let mut chunks = vec![Tally::default(); self.chunks.len()];
        for p in &self.pairs {
            chunks[p.chunk as usize].add(self.sight(luma, p));
        }
        chunks
            .iter()
            .any(|c| c.total >= 6 && c.present * 2 < c.total && !c.washed_out())
    }

    // 两行中的一行整行消失。
    fn lost_line(&self) -> bool {
        self.lines.len() > 1
            && self.starts.iter().enumerate().any(|(i, &from)| {
                let to = self.starts.get(i + 1).copied().unwrap_or(self.chunks.len());
                let (mut total, mut present) = (0, 0);
                for c in &self.chunks[from..to] {
                    total += c.total;
                    present += c.present;
                }
                total >= 12 && present * 4 < total
            })
    }

    fn forget_lost_chunks(&mut self, time: u64) {
        let lost: Vec<bool> = self.chunks.iter().map(Tally::is_lost).collect();
        self.drop_pairs(time, |p| lost[p.chunk as usize]);
        self.partial = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const W: usize = 640;
    const H: usize = 360;
    const CHARS: usize = 10;
    const SIZE: usize = 40;
    const LEFT: usize = (W - CHARS * (SIZE + 8)) / 2;

    // 十个笔画各不相同的方块字，深色描边。swept 左边的部分变成深红色或直接擦掉。
    fn frame(swept: usize, sung: Option<u8>) -> Vec<u8> {
        let stroke = |x: usize, y: usize| {
            let Some(x) = x.checked_sub(LEFT) else {
                return false;
            };
            let (n, x) = (x / (SIZE + 8), x % (SIZE + 8));
            let Some(y) = y.checked_sub(290).filter(|&y| y < SIZE) else {
                return false;
            };
            if n >= CHARS || x >= SIZE {
                return false;
            }
            let bar = |v: usize, at: usize| v >= at && v < at + 5;
            bar(y, 2) || bar(y, 33) || bar(x, 2 + n * 3) || bar(x, 32) || bar(y, 14 + n % 3 * 3)
        };
        let mut data = vec![110; W * H];
        for y in 280..340 {
            for x in 4..W - 4 {
                let inside = stroke(x, y);
                let edge = (-2isize..=2).any(|dy| {
                    (-2isize..=2)
                        .any(|dx| stroke(x.wrapping_add_signed(dx), y.wrapping_add_signed(dy)))
                });
                data[y * W + x] = match (inside, edge, x < LEFT + swept) {
                    (true, _, false) => 235,
                    (true, _, true) => sung.unwrap_or(110),
                    (_, true, false) => 16,
                    (_, true, true) if sung.is_some() => 16,
                    _ => 110,
                };
            }
        }
        data
    }

    // 显示 1.2 秒后，在 length 毫秒内从左到右扫过整句。
    fn track(length: u64, sung: Option<u8>) -> Vec<Caption> {
        let region = Region {
            x: 0.0,
            y: 70.0,
            width: 100.0,
            height: 30.0,
        };
        let mut tracker = Tracker::new(region, Contrast::Light, Vec::new(), Layout::Centred);
        let blank = vec![110; W * H];
        let mut captions = Vec::new();
        for time in (0..6000).step_by(40) {
            let wide = CHARS * (SIZE + 8);
            let image = match time {
                0..400 => blank.clone(),
                400..1600 => frame(0, sung),
                _ if time < 1600 + length => {
                    frame(wide * (time - 1600) as usize / length as usize, sung)
                }
                _ => blank.clone(),
            };
            captions.extend(
                tracker
                    .frame(time, (W as u32, H as u32), W, &image, W as u32)
                    .unwrap(),
            );
        }
        captions.extend(tracker.finish(6000));
        captions
    }

    // 整行绕中点来回转动，两端上下挪动 reach 个像素。
    fn tilt(image: &[u8], reach: f64) -> Vec<u8> {
        let mut out = image.to_vec();
        for x in 0..W {
            let by = (reach * (x as f64 / W as f64 * 2.0 - 1.0)).round() as isize;
            for y in 250..352 {
                out[y * W + x] = image[y.wrapping_add_signed(by) * W + x];
            }
        }
        out
    }

    fn sway(image: impl Fn(u64) -> Vec<u8>, reach: impl Fn(u64) -> f64) -> Vec<Caption> {
        sway_until(4000, image, reach)
    }

    fn sway_until(
        end: u64,
        image: impl Fn(u64) -> Vec<u8>,
        reach: impl Fn(u64) -> f64,
    ) -> Vec<Caption> {
        let region = Region {
            x: 0.0,
            y: 70.0,
            width: 100.0,
            height: 30.0,
        };
        let mut tracker = Tracker::new(region, Contrast::Light, Vec::new(), Layout::Centred);
        let mut captions = Vec::new();
        for time in (0..end).step_by(40) {
            let image = tilt(&image(time), reach(time));
            let size = (W as u32, H as u32);
            captions.extend(tracker.frame(time, size, W, &image, W as u32).unwrap());
        }
        captions.extend(tracker.finish(end));
        captions
    }

    #[test]
    fn a_line_rocking_to_and_fro_stays_one_caption() {
        let rocking = |time: u64| (time as f64 / 160.0).sin() * 8.0;
        let still = sway(|_| frame(0, None), |_| 0.0);
        let rocked = sway(|_| frame(0, None), rocking);
        assert_eq!((still.len(), rocked.len()), (1, 1));
        assert_eq!((rocked[0].start, rocked[0].end), (0, 4000));
        // 摇摆的画面没有叠在一起，笔画和静止时一样粗。
        let ink = |c: &Caption| {
            let image = &c.rows[0].fused;
            let bright = image.as_raw().iter().filter(|&&p| p > 200).count();
            bright as f64 / f64::from(image.width()).powi(2)
        };
        let ratio = ink(&rocked[0]) / ink(&still[0]);
        assert!((0.85..1.15).contains(&ratio), "{ratio}");

        // 摇摆途中换成另一句，仍要分开。
        let mirrored = |time: u64| {
            let image = frame(0, None);
            if time < 2000 {
                image
            } else {
                mirror(&image)
            }
        };
        near(&sway(mirrored, rocking), &[(0, 2000), (2000, 4000)]);
    }

    // 左右翻转，当作另一句。
    fn mirror(image: &[u8]) -> Vec<u8> {
        let (rows, _) = image.as_chunks::<W>();
        rows.iter().flat_map(|row| row.iter().rev().copied()).collect()
    }

    fn times(captions: &[Caption]) -> Vec<(u64, u64)> {
        captions.iter().map(|c| (c.start, c.end)).collect()
    }

    fn near(found: &[Caption], expected: &[(u64, u64)]) {
        let found = times(found);
        let close =
            |(a, b): (&(u64, u64), &(u64, u64))| a.0.abs_diff(b.0) <= 80 && a.1.abs_diff(b.1) <= 80;
        let same = found.len() == expected.len() && found.iter().zip(expected).all(close);
        assert!(same, "{found:?} {expected:?}");
    }

    #[test]
    fn a_line_replaced_just_after_the_rocking_stops_is_noticed() {
        // 上下两行，下面一行换了字，上面一行不变。
        let pair = |lower: &[u8]| {
            let mut image = vec![110; W * H];
            image[262 * W..306 * W].copy_from_slice(&frame(0, None)[288 * W..332 * W]);
            image[306 * W..350 * W].copy_from_slice(&lower[288 * W..332 * W]);
            image
        };
        let mut flipped = vec![110; W * H];
        for y in 288..332 {
            flipped[y * W..][..W].copy_from_slice(&frame(0, None)[(619 - y) * W..][..W]);
        }
        let (first, second) = (pair(&mirror(&frame(0, None))), pair(&flipped));
        let rest = 1508;
        let reach = |time: u64| (time.min(rest) as f64 / 160.0).sin() * 4.0;
        for change in [1600, 1720, 2000, 2600] {
            let image = |time| if time < change { &first } else { &second };
            let found = sway(|time| image(time).clone(), reach);
            near(&found, &[(0, change), (change, 4000)]);
            assert!(found.iter().all(|c| c.rows.len() == 2));
        }
    }

    #[test]
    fn a_flash_beside_a_rocking_line_is_not_taken_for_a_letter() {
        for at in [320, 480, 600] {
            let image = |time: u64| {
                let mut image = frame(0, None);
                if time == at {
                    for y in 288..332 {
                        let row = &mut image[y * W..][..W];
                        row.copy_within(LEFT - 2..LEFT + SIZE + 2, LEFT + CHARS * (SIZE + 8) - 2);
                    }
                }
                image
            };
            let found = sway_until(880, image, |time| (time as f64 / 160.0).sin() * 8.0);
            near(&found, &[(0, 880)]);
            // 十个字，每个字左右连成一片。
            let ink = &found[0].rows[0].ink;
            let dark = |x: u32| (0..ink.height()).any(|y| ink[(x, y)][0] == 0);
            let letters = (1..ink.width()).filter(|&x| dark(x) && !dark(x - 1));
            assert_eq!(letters.count(), CHARS, "{at}");
        }
    }

    #[test]
    fn a_pause_after_a_rocking_line_is_kept() {
        let image = |time: u64| match time {
            0..2000 => frame(0, None),
            2000..2160 => vec![110; W * H],
            _ => mirror(&frame(0, None)),
        };
        let found = sway(image, |time| (time as f64 / 160.0).sin() * 8.0);
        near(&found, &[(0, 2000), (2160, 4000)]);
    }

    #[test]
    fn a_line_that_settles_slightly_smaller_is_kept_to_its_end() {
        // 出现时略宽、略低，随即缩到原样，不再动。
        let image = |time: u64| {
            let full = frame(0, None);
            if time >= 1600 {
                return vec![110; W * H];
            }
            let k = 1.0 + 0.03 * (1.0 - time as f64 / 80.0).max(0.0);
            let drop = (6.0 * (1.0 - time as f64 / 80.0)).max(0.0).round() as usize;
            let mut out = vec![110; W * H];
            for y in 250..352 {
                for x in 0..W {
                    let from = W as f64 / 2.0 + (x as f64 - W as f64 / 2.0) / k;
                    out[y * W + x] = full[(y - drop) * W + from as usize];
                }
            }
            out
        };
        near(&sway(image, |_| 0.0), &[(0, 1600)]);
    }

    #[test]
    fn the_row_left_behind_by_a_rocking_pair_has_no_gap_before_it() {
        // 两行一起上下浮动，较长的一行先走。
        let image = |time: u64| {
            let full = frame(0, None);
            let mut out = vec![110; W * H];
            for y in 288..332 {
                let (from, to) = (LEFT + 2 * (SIZE + 8) - 4, W - LEFT - 2 * (SIZE + 8) - 4);
                out[(y - 26) * W..][from..to].copy_from_slice(&full[y * W..][from..to]);
                if time < 2000 {
                    out[(y + 18) * W..][..W].copy_from_slice(&mirror(&full)[y * W..][..W]);
                }
            }
            let by = ((time as f64 / 160.0).sin() * 4.0).round() as isize;
            (0..W * H)
                .map(|i| {
                    *out.get(i.wrapping_add_signed(by * W as isize))
                        .unwrap_or(&110)
                })
                .collect()
        };
        let found = sway(image, |_| 0.0);
        near(&found, &[(0, 2000), (2000, 4000)]);
        let rows: Vec<usize> = found.iter().map(|c| c.rows.len()).collect();
        assert_eq!(rows, [2, 1]);
    }

    // 每个字从画面里取一段，算出笔画和旁边背景的反差。
    fn contrasts(row: &Row) -> Vec<u8> {
        let (w, h) = row.fused.dimensions();
        (0..CHARS as u32)
            .map(|n| {
                let (from, to) = (w * n / CHARS as u32, w * (n + 1) / CHARS as u32);
                let values = (from..to).flat_map(|x| (h / 4..h * 3 / 4).map(move |y| (x, y)));
                let mut lumas: Vec<u8> = values.map(|p| row.fused[p][0]).collect();
                lumas.sort_unstable();
                lumas[lumas.len() * 9 / 10] - lumas[lumas.len() / 5]
            })
            .collect()
    }

    #[test]
    fn letters_seen_clearly_at_first_survive_a_background_as_bright_as_they_are() {
        // 白字先出现在深色画面上，随后两端的背景变得和字一样白。
        let image = |time: u64| {
            let mut image = frame(0, None);
            for p in image.iter_mut().filter(|p| **p != 235) {
                *p = 24;
            }
            if time >= 200 {
                for row in image.as_chunks_mut::<W>().0 {
                    row[..LEFT + 2 * (SIZE + 8)].fill(235);
                    row[W - LEFT - 2 * (SIZE + 8)..].fill(235);
                }
            }
            image
        };
        let found = sway(image, |_| 0.0);
        assert_eq!(found.len(), 1);
        let clear = contrasts(&found[0].rows[0]);
        assert!(clear.iter().all(|&c| c > 150), "{clear:?}");
    }

    #[test]
    fn letters_drawn_apart_while_they_appear_are_all_kept() {
        // 刚出现时挤在一起，半秒多以后才拉开到最后的位置。
        let image = |time: u64| {
            let still = frame(0, None);
            let squeeze = 24.0 * (1.0 - time as f64 / 640.0).max(0.0);
            let mut image = vec![110; W * H];
            for n in 0..CHARS {
                let by = squeeze * (1.0 - n as f64 / (CHARS - 1) as f64 * 2.0);
                let from = LEFT + n * (SIZE + 8) - 4;
                let to = from.wrapping_add_signed(by.round() as isize);
                for y in 280..340 {
                    for x in 0..SIZE + 8 {
                        let p = still[y * W + from + x];
                        if p != 110 {
                            image[y * W + to + x] = p;
                        }
                    }
                }
            }
            image
        };
        let found = sway(image, |_| 0.0);
        let row = &found.last().unwrap().rows[0];
        let clear = contrasts(row);
        assert!(clear.iter().all(|&c| c > 100), "{clear:?}");
        let still = sway(|_| frame(0, None), |_| 0.0);
        let width = still[0].rows[0].fused.width();
        assert!(row.fused.width().abs_diff(width) <= 12);
    }

    #[test]
    fn a_grey_row_is_read_unless_it_has_been_bright_before() {
        // 上下两行，下面一行可以调暗。
        let screen = |grey: bool| {
            let bright = frame(0, None);
            let mut image = bright.clone();
            image.copy_within(280 * W..340 * W, 210 * W);
            for p in &mut image[280 * W..] {
                if grey && *p > 180 {
                    *p = 180;
                }
            }
            image
        };
        let place = |top: usize| Place {
            mid: (top + SIZE / 2) as f64 / H as f64 * 100.0,
            height: SIZE as f64 / H as f64 * 100.0,
        };
        let rows = |image: &dyn Fn(u64) -> Option<bool>| -> Vec<usize> {
            let region = Region {
                x: 0.0,
                y: 50.0,
                width: 100.0,
                height: 50.0,
            };
            let places = vec![place(220), place(290)];
            let mut tracker = Tracker::new(region, Contrast::Light, places, Layout::Centred);
            let mut found = Vec::new();
            for time in (0..4000).step_by(40) {
                let image = image(time).map_or_else(|| vec![110; W * H], screen);
                let size = (W as u32, H as u32);
                found.extend(tracker.frame(time, size, W, &image, 1920).unwrap());
            }
            found.extend(tracker.finish(4000));
            found.iter().map(|c| c.rows.len()).collect()
        };
        // 译文一直是灰的。
        assert_eq!(rows(&|_| Some(true)), [2]);
        // 唱到时会变亮，灰的是还没唱到的下一句。
        let sung = |time: u64| match time {
            0..1600 => Some(false),
            1600..2200 => None,
            _ => Some(true),
        };
        assert_eq!(rows(&sung), [2, 1]);
    }

    #[test]
    fn a_short_piece_off_to_one_side_is_marked() {
        // 只留下其中几个字。
        let only = |keep: Range<usize>| {
            sway(
                move |_| {
                    let mut image = frame(0, None);
                    for (i, p) in image.iter_mut().enumerate() {
                        let n = (i % W).saturating_sub(LEFT - 4) / (SIZE + 8);
                        if !keep.contains(&n) {
                            *p = 110;
                        }
                    }
                    image
                },
                |_| 0.0,
            )
        };
        let marks =
            |found: Vec<Caption>| -> Vec<bool> { found.iter().map(|c| c.rows[0].astray).collect() };
        assert_eq!(marks(only(0..CHARS)), [false]);
        assert_eq!(marks(only(3..7)), [false]);
        assert_eq!(marks(only(3..6)), [false]);
        assert_eq!(marks(only(3..5)), [true]);
    }

    #[test]
    fn letters_run_together_by_a_strong_glow_are_all_kept() {
        // 首尾各两个字之间被强光填满，只比笔画略暗。
        let image = |_| {
            let mut image = frame(0, None);
            for (i, p) in image.iter_mut().enumerate() {
                let (x, y) = (i % W, i / W);
                let end = LEFT - 4..LEFT + 2 * (SIZE + 8) - 4;
                let lit =
                    (end.contains(&x) || end.contains(&(W - 1 - x))) && (288..332).contains(&y);
                if *p != 235 {
                    *p = if lit { 206 } else { 24 };
                }
            }
            image
        };
        let plain = sway(|_| frame(0, None), |_| 0.0);
        let found = sway(image, |_| 0.0);
        assert_eq!(found.len(), 1);
        let width = |c: &Caption| c.rows[0].fused.width();
        assert!(
            width(&found[0]).abs_diff(width(&plain[0])) <= 12,
            "{} {}",
            width(&found[0]),
            width(&plain[0])
        );
    }

    #[test]
    fn a_line_swept_to_a_dark_colour_or_wiped_away_keeps_every_character() {
        let still = track(0, None);
        assert_eq!(still.len(), 1);
        let full = still[0].rows[0].fused.width();
        assert!(full as usize >= CHARS * (SIZE + 8) - 8, "{full}");
        for (length, sung) in [(3000, Some(60)), (1200, Some(35)), (400, None), (800, None)] {
            let swept = track(length, sung);
            let row = &swept[0].rows[0];
            assert!(
                row.fused.width().abs_diff(full) <= 8,
                "{length} {}",
                row.fused.width()
            );
            assert_eq!(swept[0].start, still[0].start);
            // 每个字的笔画都还是亮的。
            let (w, h) = row.fused.dimensions();
            for part in 0..CHARS as u32 {
                let (from, to) = (w * part / CHARS as u32, w * (part + 1) / CHARS as u32);
                let bright = (from..to).any(|x| (0..h).any(|y| row.fused[(x, y)][0] > 200));
                assert!(bright, "{length} {part}");
            }
        }
    }
}
