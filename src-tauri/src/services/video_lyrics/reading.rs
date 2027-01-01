//! 合并同一行字幕的多份画面证据。只在模型给出的候选字之间比较，不使用词典或语言模型补写。

use image::GrayImage;

/// 没有进入候选的字按这个概率计，避免一份画面完全否决其余证据。
const FLOOR: f32 = 1e-5;
/// 每个位置最多保留的候选字数。
const OPTIONS: usize = 12;

/// 模型对一张行图的读数。每一步保留概率靠前的字，类别 0 是空白。
pub(super) struct Reading {
    pub steps: Vec<Vec<(u16, f32)>>,
    /// 每一步对应的裁图宽度（像素）。
    pub pitch: f32,
}

/// 一个字的全部候选，按概率从高到低排列。
#[derive(Clone, Debug)]
pub(super) struct Glyph {
    pub options: Vec<(u16, f32)>,
    /// 字在裁图中的横坐标。
    pub at: f32,
}

#[derive(Clone, Default)]
pub(super) struct Text {
    pub glyphs: Vec<Glyph>,
}

impl Text {
    pub(super) fn classes(&self) -> Vec<u16> {
        self.glyphs.iter().map(|g| g.options[0].0).collect()
    }

    pub(super) fn confidence(&self) -> f32 {
        let sum: f32 = self.glyphs.iter().map(|g| g.options[0].1).sum();
        sum / self.glyphs.len().max(1) as f32
    }

    /// 大部分字按顺序相同。
    pub(super) fn resembles(&self, other: &Text) -> bool {
        let (a, b) = (self.classes(), other.classes());
        let mut row = vec![0usize; b.len() + 1];
        for x in &a {
            let mut diagonal = 0;
            for (j, y) in b.iter().enumerate() {
                let above = row[j + 1];
                row[j + 1] = if x == y {
                    diagonal + 1
                } else {
                    above.max(row[j])
                };
                diagonal = above;
            }
        }
        row[b.len()] * 5 >= a.len().max(b.len()) * 3
    }

    /// 最没有把握的一个字。
    pub(super) fn weakest(&self) -> f32 {
        self.glyphs
            .iter()
            .map(|g| g.options[0].1)
            .fold(if self.glyphs.is_empty() { 0.0 } else { 1.0 }, f32::min)
    }
}

fn chance(step: &[(u16, f32)], class: u16) -> f32 {
    step.iter()
        .find(|o| o.0 == class)
        .map_or(FLOOR, |o| o.1.max(FLOOR))
}

fn greedy(reading: &Reading) -> Vec<u16> {
    let mut text = Vec::new();
    let mut previous = 0;
    for step in &reading.steps {
        let class = step.first().map_or(0, |o| o.0);
        if class != 0 && class != previous {
            text.push(class);
        }
        previous = class;
    }
    text
}

// CTC 强制对齐：整行的对数概率，以及每个字最清楚的一步。
fn align(reading: &Reading, text: &[u16]) -> (f32, Vec<usize>) {
    let states = text.len() * 2 + 1;
    let label = |s: usize| if s % 2 == 1 { text[s / 2] } else { 0 };
    let Some(first) = reading.steps.first() else {
        return (f32::NEG_INFINITY, vec![0; text.len()]);
    };
    let mut score = vec![f32::NEG_INFINITY; states];
    for (s, v) in score.iter_mut().enumerate().take(2) {
        *v = chance(first, label(s)).ln();
    }
    let mut back = Vec::with_capacity(reading.steps.len());
    let mut next = score.clone();
    for step in &reading.steps[1..] {
        let mut from = vec![0u8; states];
        for s in 0..states {
            let mut best = (score[s], 0);
            if s > 0 && score[s - 1] > best.0 {
                best = (score[s - 1], 1);
            }
            // 两个相同的字之间必须隔着空白，否则会合成一个字。
            if s > 2 && s % 2 == 1 && label(s) != label(s - 2) && score[s - 2] > best.0 {
                best = (score[s - 2], 2);
            }
            next[s] = best.0 + chance(step, label(s)).ln();
            from[s] = best.1;
        }
        std::mem::swap(&mut score, &mut next);
        back.push(from);
    }
    let mut state = states - 1;
    if state > 0 && score[state - 1] > score[state] {
        state -= 1;
    }
    let total = score[state];
    let mut peaks = vec![(0.0, 0); text.len()];
    for t in (0..reading.steps.len()).rev() {
        if state % 2 == 1 {
            let p = chance(&reading.steps[t], label(state));
            let peak = &mut peaks[state / 2];
            if p >= peak.0 {
                *peak = (p, t);
            }
        }
        if t > 0 {
            state -= back[t - 1][state] as usize;
        }
    }
    (total, peaks.into_iter().map(|p| p.1).collect())
}

fn ranked(mut options: Vec<(u16, f32)>) -> Vec<(u16, f32)> {
    options.sort_by(|a, b| b.1.total_cmp(&a.1));
    options.into_iter().take(OPTIONS).collect()
}

fn add(options: &mut Vec<(u16, f32)>, class: u16, p: f32) {
    match options.iter_mut().find(|o| o.0 == class) {
        Some(o) => o.1 += p,
        None => options.push((class, p)),
    }
}

/// 先选出对全部画面总体最可信的整行，再逐字平均各画面给出的候选概率。
pub(super) fn combine(readings: &[Reading]) -> Text {
    let mut lines: Vec<Vec<u16>> = readings.iter().map(greedy).collect();
    lines.sort();
    lines.dedup();
    let total = |text: &Vec<u16>| readings.iter().map(|r| align(r, text).0).sum::<f32>();
    let best = if lines.len() < 2 {
        lines.pop()
    } else {
        lines
            .into_iter()
            .map(|text| (total(&text), text))
            .max_by(|a, b| a.0.total_cmp(&b.0))
            .map(|v| v.1)
    };
    let text = best.unwrap_or_default();
    let empty = Glyph {
        options: Vec::new(),
        at: 0.0,
    };
    let mut glyphs = vec![empty; text.len()];
    for (n, reading) in readings.iter().enumerate() {
        for (glyph, t) in glyphs.iter_mut().zip(align(reading, &text).1) {
            if n == 0 {
                glyph.at = (t as f32 + 0.5) * reading.pitch;
            }
            for &(class, p) in reading.steps[t].iter().filter(|o| o.0 != 0) {
                add(&mut glyph.options, class, p / readings.len() as f32);
            }
        }
    }
    for (glyph, class) in glyphs.iter_mut().zip(text) {
        glyph.options = ranked(std::mem::take(&mut glyph.options));
        if glyph.options.is_empty() {
            glyph.options.push((class, FLOOR));
        }
    }
    Text { glyphs }
}

/// 一行已识别的字幕，以及和识别结果同一坐标的笔画图。
pub(super) struct Sheet<'a> {
    pub text: &'a mut Text,
    pub ink: &'a GrayImage,
}

struct Shape {
    line: usize,
    index: usize,
    width: usize,
    height: usize,
    ink: Vec<bool>,
}

pub(super) fn is_ideograph(symbol: &str) -> bool {
    symbol.chars().next().is_some_and(|c| {
        matches!(c, '\u{3400}'..='\u{9fff}' | '\u{f900}'..='\u{faff}' | '\u{20000}'..='\u{3ffff}')
    })
}

// 按相邻两字之间笔画最少的一列切开。
fn shapes(line: usize, sheet: &Sheet, wanted: impl Fn(&Glyph) -> bool) -> Vec<Shape> {
    let (w, h) = (sheet.ink.width() as usize, sheet.ink.height() as usize);
    let raw = sheet.ink.as_raw();
    let mut columns = vec![0u32; w];
    for row in raw.chunks_exact(w) {
        for (n, &p) in columns.iter_mut().zip(row) {
            *n += u32::from(p == 0);
        }
    }
    let glyphs = &sheet.text.glyphs;
    let mut cuts = vec![0];
    for pair in glyphs.windows(2) {
        let (a, gap) = (pair[0].at, pair[1].at - pair[0].at);
        let low = ((a + gap * 0.2) as usize).min(w - 1);
        let high = ((a + gap * 0.9) as usize).clamp(low + 1, w);
        let least = columns[low..high].iter().min().copied().unwrap_or(0);
        let quiet: Vec<_> = (low..high).filter(|&x| columns[x] == least).collect();
        let previous = cuts.last().copied().unwrap_or(0);
        cuts.push(quiet[quiet.len() / 2].max(previous));
    }
    cuts.push(w);
    let mut result = Vec::new();
    for (index, glyph) in glyphs.iter().enumerate() {
        if !wanted(glyph) {
            continue;
        }
        let (a, b) = (cuts[index], cuts[index + 1]);
        let (mut left, mut right, mut top, mut bottom) = (w, 0, h, 0);
        for y in 0..h {
            for x in a..b {
                if raw[y * w + x] == 0 {
                    left = left.min(x);
                    right = right.max(x + 1);
                    top = top.min(y);
                    bottom = y + 1;
                }
            }
        }
        if right < left + 6 || bottom < top + 6 {
            continue;
        }
        let ink = (top..bottom)
            .flat_map(|y| (left..right).map(move |x| raw[y * w + x] == 0))
            .collect();
        result.push(Shape {
            line,
            index,
            width: right - left,
            height: bottom - top,
            ink,
        });
    }
    result
}

// 同一字体、同一字号的同一个字，笔画图几乎可以重合。己和已只差一小段笔画，因此每一小块都要对得上。
fn same_shape(a: &Shape, b: &Shape) -> bool {
    let slack = (a.height / 16).max(3);
    if a.width.abs_diff(b.width) > slack || a.height.abs_diff(b.height) > slack {
        return false;
    }
    let on = |s: &Shape, x: isize, y: isize| {
        x >= 0
            && y >= 0
            && (x as usize) < s.width
            && (y as usize) < s.height
            && s.ink[y as usize * s.width + x as usize]
    };
    let (wide, tall) = (a.width.max(b.width), a.height.max(b.height));
    let mut best = (0, 1, (0, 0));
    for dy in -2isize..=2 {
        for dx in -2isize..=2 {
            let (mut both, mut either) = (0usize, 0usize);
            for y in -2..(tall + 2) as isize {
                for x in -2..(wide + 2) as isize {
                    let (p, q) = (on(a, x, y), on(b, x + dx, y + dy));
                    both += usize::from(p && q);
                    either += usize::from(p || q);
                }
            }
            if both * best.1 > best.0 * either {
                best = (both, either, (dx, dy));
            }
        }
    }
    let (both, either, (dx, dy)) = best;
    if both * 100 < either * 82 {
        return false;
    }
    let block = (tall / 4).max(4);
    (0..tall).step_by(block).all(|top| {
        (0..wide).step_by(block).all(|left| {
            let (mut changed, mut either) = (0, 0);
            for y in top..(top + block).min(tall) {
                for x in left..(left + block).min(wide) {
                    let (x, y) = (x as isize, y as isize);
                    let (p, q) = (on(a, x, y), on(b, x + dx, y + dy));
                    changed += usize::from(p != q);
                    either += usize::from(p || q);
                }
            }
            // 边缘的锯齿每次不同，整段笔画多出来或少掉才算不一样。
            changed * 2 <= either || changed * 5 <= block * block
        })
    })
}

/// 整段视频内，形状相同的字共用全部证据。只比较读法有争议的字，
/// 且新读法必须本来就在这个字的候选中。
pub(super) fn share_shapes(sheets: &mut [Sheet], symbol: impl Fn(u16) -> String) {
    let doubtful = |g: &Glyph| g.options[0].1 < 0.9;
    // 没有争议的字只有出现在别人的候选里才需要参与，先收集这些候选。
    let mut rivals: Vec<u16> = sheets
        .iter()
        .flat_map(|s| s.text.glyphs.iter())
        .filter(|g| doubtful(g))
        .flat_map(|g| g.options.iter().filter(|o| o.1 >= 0.01).map(|o| o.0))
        .collect();
    rivals.sort_unstable();
    rivals.dedup();
    let mut all = Vec::new();
    for (i, sheet) in sheets.iter().enumerate() {
        all.extend(shapes(i, sheet, |g| {
            let class = g.options[0].0;
            rivals.binary_search(&class).is_ok() && is_ideograph(&symbol(class))
        }));
    }
    let options = |s: &Shape| &sheets[s.line].text.glyphs[s.index].options;
    let related = |a: &Shape, b: &Shape| {
        let known = |class| options(b).iter().any(|o| o.0 == class && o.1 >= 0.01);
        options(a).iter().any(|o| o.1 >= 0.01 && known(o.0))
    };
    let mut clusters: Vec<Vec<usize>> = Vec::new();
    for (i, shape) in all.iter().enumerate() {
        // 候选完全没有交集的两个字不必逐像素比较。
        let home = clusters
            .iter_mut()
            .find(|c| related(shape, &all[c[0]]) && same_shape(&all[c[0]], shape));
        match home {
            Some(c) => c.push(i),
            None => clusters.push(vec![i]),
        }
    }
    let mut changes = Vec::new();
    for cluster in clusters.iter().filter(|c| c.len() > 1) {
        let mut pool = Vec::new();
        for &i in cluster {
            for &(class, p) in options(&all[i]) {
                add(&mut pool, class, p / cluster.len() as f32);
            }
        }
        let pool = ranked(pool);
        for &i in cluster {
            if options(&all[i]).iter().any(|o| o.0 == pool[0].0) {
                changes.push((all[i].line, all[i].index, pool.clone()));
            }
        }
    }
    for (line, index, pool) in changes {
        sheets[line].text.glyphs[index].options = pool;
    }
}

/// 模型会在同一套字体里混读繁简。视频以其中一种为主时，零星的另一种改用候选中对应的字；
/// 候选里没有对应的字，或两种都常见时，保持画面读数不变。日文的新字体与繁简都有重合，不作处理。
pub(super) fn settle_script(
    texts: &mut [&mut Text],
    symbol: impl Fn(u16) -> String,
    to_simplified: impl Fn(&str) -> String,
    to_traditional: impl Fn(&str) -> String,
) {
    // 1 为简体专用字，2 为繁体专用字，0 为两者通用。
    let side = |class: u16| {
        let s = symbol(class);
        if !is_ideograph(&s) {
            0
        } else if to_simplified(&s) != s {
            2
        } else if to_traditional(&s) != s {
            1
        } else {
            0
        }
    };
    let kana = |t: &&mut Text| {
        let is_kana = |c| matches!(c, '\u{3041}'..='\u{3096}' | '\u{30a1}'..='\u{30fa}');
        t.glyphs
            .iter()
            .any(|g| symbol(g.options[0].0).chars().any(is_kana))
    };
    if texts.iter().filter(|t| kana(t)).count() * 5 >= texts.len() {
        return;
    }
    let mut count = [0usize; 3];
    for g in texts.iter().flat_map(|t| &t.glyphs) {
        count[side(g.options[0].0)] += 1;
    }
    let main = if count[1] >= 4 && count[1] >= count[2] * 4 {
        1
    } else if count[2] >= 4 && count[2] >= count[1] * 4 {
        2
    } else {
        return;
    };
    for g in texts.iter_mut().flat_map(|t| &mut t.glyphs) {
        let class = g.options[0].0;
        if side(class) == 0 {
            continue;
        }
        let base = to_simplified(&symbol(class));
        let twin = g
            .options
            .iter()
            .position(|&(c, _)| c != class && to_simplified(&symbol(c)) == base);
        let Some(i) = twin else {
            continue;
        };
        // 两种字形的概率来自同一个字，合并后才是对这个字的把握。
        let total = g.options[0].1 + g.options[i].1;
        if side(class) != main && side(g.options[i].0) != 3 - main {
            g.options.swap(0, i);
        }
        (g.options[0].1, g.options[i].1) = (total, 0.0);
        g.options = ranked(std::mem::take(&mut g.options));
    }
}

/// 全角与半角标点在画面上是同一个形状，模型只能猜。两种都在候选中时，跟随前一个字：
/// 汉字后用全角，西文后用半角。
pub(super) fn settle_width(text: &mut Text, symbol: impl Fn(u16) -> String) {
    let single = |class: u16| {
        let s = symbol(class);
        let mut chars = s.chars();
        chars.next().filter(|_| chars.next().is_none())
    };
    let narrow = |c: char| match c {
        '\u{ff01}'..='\u{ff5e}' => char::from_u32(c as u32 - 0xfee0).unwrap_or(c),
        _ => c,
    };
    for i in 1..text.glyphs.len() {
        let after_han = is_ideograph(&symbol(text.glyphs[i - 1].options[0].0));
        let after_latin =
            single(text.glyphs[i - 1].options[0].0).is_some_and(|c| c.is_ascii_alphanumeric());
        let options = &mut text.glyphs[i].options;
        let Some(mark) = single(options[0].0) else {
            continue;
        };
        if !(after_han || after_latin) || !narrow(mark).is_ascii_punctuation() {
            continue;
        }
        let twin = options
            .iter()
            .position(|o| single(o.0).is_some_and(|c| c != mark && narrow(c) == narrow(mark)));
        let Some(j) = twin else {
            continue;
        };
        let total = options[0].1 + options[j].1;
        let wants_twin = if after_han {
            mark.is_ascii()
        } else {
            !mark.is_ascii()
        };
        if wants_twin {
            options.swap(0, j);
        }
        (options[0].1, options[j].1) = (total, 0.0);
        *options = ranked(std::mem::take(options));
    }
}

/// 汉字之间的空格按画面上的空档决定。模型经常漏掉明显的空档，也会在正常字距处多读一个空格。
pub(super) fn settle_gaps(
    text: &mut Text,
    ink: &GrayImage,
    space: u16,
    is_han: impl Fn(u16) -> bool,
) {
    let han = |g: &Glyph| is_han(g.options[0].0);
    let blank = |g: &Glyph| g.options[0].0 == space;
    let w = ink.width() as usize;
    let mut empty = vec![true; w];
    for row in ink.as_raw().chunks_exact(w) {
        for (e, &p) in empty.iter_mut().zip(row) {
            *e &= p != 0;
        }
    }
    // 每一对相邻汉字的中心距和两字之间最宽的空白，中间最多隔一个读出来的空格。
    let mut gaps = Vec::new();
    for (i, g) in text.glyphs.iter().enumerate().filter(|(_, g)| han(g)) {
        let next = i + 1 + usize::from(text.glyphs.get(i + 1).is_some_and(blank));
        let Some(n) = text.glyphs.get(next).filter(|n| han(n)) else {
            continue;
        };
        let to = (n.at as usize).min(w);
        let between = &empty[(g.at as usize).min(to)..to];
        let widest = between
            .split(|e| !e)
            .map(<[bool]>::len)
            .max()
            .unwrap_or_default();
        gaps.push((i, next, n.at - g.at, widest as f32));
    }
    if gaps.len() < 4 {
        return;
    }
    let median = |mut v: Vec<f32>| {
        v.sort_by(f32::total_cmp);
        v[(v.len() - 1) / 2]
    };
    let pitch = median(gaps.iter().map(|g| g.2).collect());
    let usual = median(gaps.iter().map(|g| g.3).collect());
    for &(i, next, _, widest) in gaps.iter().rev() {
        let wide = widest >= usual + pitch * 0.2 && widest >= pitch * 0.3;
        if wide {
            // 有没有空格由画面确认，不影响整行的可信度。
            let at = (text.glyphs[i].at + text.glyphs[next].at) / 2.0;
            let options = vec![(space, 1.0)];
            text.glyphs.splice(i + 1..next, [Glyph { options, at }]);
        } else if next == i + 2 {
            text.glyphs.remove(i + 1);
        }
    }
}

#[cfg(test)]
mod shape_tests {
    use super::*;

    // 按笔画拼出一个字，jitter 模拟两次渲染的边缘差异。
    fn shape(strokes: &[(usize, usize, usize, usize)], jitter: usize) -> Shape {
        let (width, height) = (40, 44);
        let mut ink = vec![false; width * height];
        for &(x0, y0, x1, y1) in strokes {
            for y in y0..y1 {
                for x in x0..(x1 + (y * 7 + x0) % (jitter + 1)).min(width) {
                    ink[y * width + x] = true;
                }
            }
        }
        Shape {
            line: 0,
            index: 0,
            width,
            height,
            ink,
        }
    }

    #[test]
    fn one_short_stroke_makes_another_character() {
        // 己和已：左边的竖画是否伸过中间的横画。
        let ji = [
            (0, 0, 36, 5),
            (31, 0, 36, 22),
            (4, 18, 36, 23),
            (4, 18, 9, 44),
            (4, 39, 40, 44),
        ];
        let mut yi = ji.to_vec();
        yi.push((4, 9, 9, 18));
        assert!(same_shape(&shape(&ji, 0), &shape(&ji, 1)));
        assert!(same_shape(&shape(&yi, 1), &shape(&yi, 0)));
        assert!(!same_shape(&shape(&ji, 0), &shape(&yi, 0)));
        assert!(!same_shape(&shape(&yi, 1), &shape(&ji, 0)));
    }

    fn settled(lines: &[&str]) -> Vec<String> {
        let convert = |from: &'static str, to: &'static str| {
            move |s: &str| {
                let swap = |c| {
                    from.chars()
                        .position(|f| f == c)
                        .and_then(|i| to.chars().nth(i))
                };
                s.chars().map(|c| swap(c).unwrap_or(c)).collect::<String>()
            }
        };
        let (simple, full) = ("梦爱时来见", "夢愛時來見");
        let symbol = |class: u16| char::from_u32(class.into()).unwrap().to_string();
        let mut texts: Vec<Text> = lines
            .iter()
            .map(|line| Text {
                glyphs: line
                    .chars()
                    .map(|c| Glyph {
                        options: match c {
                            '来' => vec![('来' as u16, 0.9), ('來' as u16, 0.05)],
                            _ => vec![(c as u32 as u16, 0.95)],
                        },
                        at: 0.0,
                    })
                    .collect(),
            })
            .collect();
        let mut refs: Vec<&mut Text> = texts.iter_mut().collect();
        settle_script(
            &mut refs,
            symbol,
            convert(full, simple),
            convert(simple, full),
        );
        let read = |t: &Text| t.glyphs.iter().map(|g| symbol(g.options[0].0)).collect();
        texts.iter().map(read).collect()
    }

    #[test]
    fn japanese_kanji_are_left_as_read() {
        assert_eq!(settled(&["夢愛時", "夢見", "未来"])[2], "未來");
        assert_eq!(settled(&["夢の愛", "時を見る", "未来"])[2], "未来");
    }
}
