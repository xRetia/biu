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
        self.shared(other) * 5 >= self.glyphs.len().max(other.glyphs.len()) * 3
    }

    /// 是同一句话，只差个别字，或者有一次两头多认出几个字。
    pub(super) fn repeats(&self, other: &Text) -> bool {
        let least = self.glyphs.len().min(other.glyphs.len());
        self.resembles(other) && self.shared(other) * 10 >= least * 9
    }

    /// 有多少个不同的字。
    pub(super) fn variety(&self) -> usize {
        let mut classes = self.classes();
        classes.sort_unstable();
        classes.dedup();
        classes.len()
    }

    /// 只是少了几个字，其余的字和顺序都一样。
    pub(super) fn is_part_of(&self, whole: &Text) -> bool {
        self.glyphs.len() < whole.glyphs.len() && self.shared(whole) == self.glyphs.len()
    }

    /// 两行里按顺序相同的字数。
    fn shared(&self, other: &Text) -> usize {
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
        row[b.len()]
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

/// 看图模型偶尔会按意思改词，同一张图每次的答案也不完全一样。它给出的字要比本机的候选概率高出这么多倍才改用。
const TRUST: f32 = 20.0;
/// 本机候选里没有的字按这个概率计。
const ABSENT: f32 = 0.01;
/// 两边字数对不上时，本机这一段的平均把握低于此值才改用看图模型的读数。
const SHAKY: f32 = 0.5;
/// 本机的把握低于此值时，请看图模型对着放大的局部再选一次。
const DOUBTFUL: f32 = 0.9;
/// 改用看图模型读数之后的把握。
const UNCHECKED: f32 = 0.8;

/// 核对时连同前后这么多个字一起截出来看。
const BESIDE: usize = 3;

/// 看图模型和本机读法不同的一处。
#[derive(Clone, Debug)]
pub(super) struct Dispute {
    pub own: String,
    pub other: String,
    /// 没有再问，或者没有得到明确回答时，是否改用看图模型的读数。
    pub change: bool,
    /// 要不要对着放大的局部再问一次。
    pub ask: bool,
    /// 本机对自己读数的把握。
    pub sure: f32,
    /// 连同前后几个字在裁图中的左右边界。
    pub span: (f32, f32),
}

#[derive(Clone, Debug)]
pub(super) enum Piece {
    Agreed(String),
    Differ(Dispute),
}

impl Piece {
    fn text(&self, change: Option<bool>) -> &str {
        match self {
            Piece::Agreed(text) => text,
            Piece::Differ(d) if change.unwrap_or(d.change) => &d.other,
            Piece::Differ(d) => &d.own,
        }
    }

    fn dispute(&self) -> Option<&Dispute> {
        match self {
            Piece::Agreed(_) => None,
            Piece::Differ(d) => Some(d),
        }
    }

    fn asks(&self) -> bool {
        self.dispute().is_some_and(|d| d.ask)
    }
}

/// 按每一处的取舍写出整行，以及其中最没有把握的一处。answers 依次对应各处不同，没有回答的按原来的判断。
pub(super) fn write(pieces: &[Piece], answers: &[Option<bool>]) -> (String, f32) {
    let mut answers = answers.iter();
    let mut text = String::new();
    let mut score = 1.0f32;
    for piece in pieces {
        let mut answer = None;
        if let Some(d) = piece.dispute() {
            answer = answers.next().copied().flatten();
            score = score.min(match answer {
                None if !d.change => d.sure,
                Some(false) => d.sure.max(UNCHECKED),
                _ => UNCHECKED,
            });
        }
        text.push_str(piece.text(answer));
    }
    (text, score)
}

/// 需要再问的各处，返回它们在 pieces 中的位置。靠得近的放在一起问：
/// 分开问时每一处的前后都还有另一处的错字，两种写法会都和图对不上。
pub(super) fn doubts(pieces: &[Piece]) -> Vec<Vec<usize>> {
    let mut groups: Vec<Vec<usize>> = Vec::new();
    let mut apart = BESIDE;
    for (i, piece) in pieces.iter().enumerate() {
        if !piece.asks() {
            let letters = piece.text(None).chars().filter(|c| c.is_alphanumeric());
            apart += letters.count();
            continue;
        }
        match groups.last_mut() {
            Some(group) if apart < BESIDE => group.push(i),
            _ => groups.push(vec![i]),
        }
        apart = 0;
    }
    groups
}

/// 一组可疑处连同前后几个字的两种写法，先本机、后看图模型，以及它们在裁图中的左右边界。
pub(super) fn excerpts(pieces: &[Piece], group: &[usize]) -> Option<([String; 2], (f32, f32))> {
    let (&first, &last) = (group.first()?, group.last()?);
    let span = (
        pieces[first].dispute()?.span.0,
        pieces[last].dispute()?.span.1,
    );
    let side = |part: &[Piece]| part.iter().map(|p| p.text(None)).collect::<String>();
    let (before, after) = (side(&pieces[..first]), side(&pieces[last + 1..]));
    let cut = |chars: &mut dyn Iterator<Item = char>| {
        let mut left = BESIDE;
        let near = |c: &char| {
            let keep = left > 0;
            left -= usize::from(keep && c.is_alphanumeric());
            keep
        };
        chars.take_while(near).collect::<Vec<_>>()
    };
    let before: String = cut(&mut before.chars().rev()).into_iter().rev().collect();
    let after: String = cut(&mut after.chars()).into_iter().collect();
    let options = [false, true].map(|other| {
        let middle: String = pieces[first..=last]
            .iter()
            .map(|p| p.text(p.asks().then_some(other)))
            .collect();
        format!("{before}{middle}{after}").trim().to_owned()
    });
    Some((options, span))
}

const OPEN: &str = "(（[【「『《〈";
const CLOSE: &str = ")）]】」』》〉";

/// 文字里的括号，不分全角半角。
fn brackets(text: &str) -> String {
    let only = text
        .chars()
        .filter(|&c| OPEN.contains(c) || CLOSE.contains(c));
    only.map(|c| match c {
        '（' => '(',
        '）' => ')',
        c => c,
    })
    .collect()
}

/// 文字里有没有缺少前一半、缺少后一半的括号。
fn unpaired(text: &str) -> (bool, bool) {
    let (mut early, mut open) = (false, 0);
    for c in text.chars() {
        if OPEN.contains(c) {
            open += 1;
        } else if CLOSE.contains(c) {
            early |= open == 0;
            open -= i32::from(open > 0);
        }
    }
    (early, open > 0)
}

// 按空格分词的文字，如英文。中文、日文和韩文的字母都排在后面。
fn spelled(symbol: &str) -> bool {
    symbol.chars().all(|c| c < '\u{1100}')
}

/// 两边对不上的一段：本机的第 from 到 to 个字，抄写的第 start 到 end 个字。
#[derive(Clone, Copy)]
struct Run {
    from: usize,
    to: usize,
    start: usize,
    end: usize,
}

/// 逐字核对看图模型的抄写。本机有把握的字保留，拿不准的字才参考它，不整行照搬。
/// 字数不同的一段连同两侧的空格和标点整段取舍，不会拼出两边都没有读到的写法。
/// knows 判断一个字在不在本机字表里；字表里没有的字（如韩文）本机无从判断，以看图模型为准。
/// width 是裁图的宽度。
pub(super) fn compare(
    text: &Text,
    copy: &str,
    width: f32,
    symbol: impl Fn(u16) -> String,
    knows: impl Fn(&str) -> bool,
    to_simplified: impl Fn(&str) -> String,
) -> Vec<Piece> {
    let letter = |s: &str| s.chars().any(char::is_alphanumeric);
    // 每个字在整行读数中的位置。
    let local: Vec<(usize, String)> = text
        .glyphs
        .iter()
        .enumerate()
        .map(|(i, g)| (i, symbol(g.options[0].0)))
        .filter(|(_, s)| letter(s))
        .collect();
    let glyph = |k: usize| &text.glyphs[local[k].0];
    let marks: Vec<String> = copy.chars().map(String::from).collect();
    let spots: Vec<usize> = (0..marks.len()).filter(|&i| letter(&marks[i])).collect();
    // 繁简和大小写不同仍是同一个位置上的字，对齐时视为相同，写法再单独比较。
    let fold = |s: &str| to_simplified(s).to_lowercase();
    let ours: Vec<String> = local.iter().map(|(_, s)| fold(s)).collect();
    let theirs: Vec<String> = spots.iter().map(|&i| fold(&marks[i])).collect();
    let (n, m) = (ours.len(), theirs.len());

    // 逐字对齐，代价相同时优先看作同一个位置的字读法不同。
    let mut cost = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..=n).rev() {
        for j in (0..=m).rev() {
            cost[i][j] = if i == n || j == m {
                n - i + m - j
            } else {
                let here = cost[i + 1][j + 1] + usize::from(ours[i] != theirs[j]);
                here.min(cost[i + 1][j] + 1).min(cost[i][j + 1] + 1)
            };
        }
    }
    let mut steps: Vec<f32> = (1..n).map(|k| glyph(k).at - glyph(k - 1).at).collect();
    steps.sort_by(f32::total_cmp);
    let step = steps.get(steps.len() / 2).copied().unwrap_or(f32::MAX);

    let span = |from: usize, to: usize| {
        let left = match from.checked_sub(BESIDE) {
            Some(first) => glyph(first).at - step * 0.7,
            None => 0.0,
        };
        let last = to + BESIDE - 1;
        let right = if last < n {
            glyph(last).at + step * 0.7
        } else {
            f32::MAX
        };
        (left.max(0.0), right)
    };

    // 两边在第 k（j）个字前面读到的空格和标点，到末尾时是最后一个字后面的。
    let apart = |k: usize| -> String {
        let from = k.checked_sub(1).map_or(0, |p| local[p].0 + 1);
        let to = local.get(k).map_or(text.glyphs.len(), |l| l.0);
        let marks = text.glyphs[from..to].iter();
        marks.map(|g| symbol(g.options[0].0)).collect()
    };
    let parted = |j: usize| -> String {
        let from = j.checked_sub(1).map_or(0, |p| spots[p] + 1);
        marks[from..spots.get(j).copied().unwrap_or(marks.len())].concat()
    };
    // 第 k（j）个字前面，两边的空格或标点不同。
    let split =
        |k: usize, j: usize| (1..n).contains(&k) && (1..m).contains(&j) && apart(k) != parted(j);
    // 不能只换字、不换旁边的标点：同一个英文词断开的位置不同，或者括号不同。
    let torn = |k: usize, j: usize| {
        brackets(&apart(k)) != brackets(&parted(j))
            || split(k, j) && spelled(&ours[k - 1]) && spelled(&ours[k])
    };

    // 第 k 个字前面最宽的一处空档。中间读出了空格或标点时分段计算，它们占去的位置不算漏字。
    let gap = |k: usize| {
        let from = k.checked_sub(1).map(|p| local[p].0);
        let to = (k < n).then(|| local[k].0);
        // 裁图两侧各留了约三分之一字高，折算成和字间相同的距离。
        let first = from.map_or(-0.2 * step, |p| text.glyphs[p].at);
        let last = to.map_or(width + 0.2 * step, |p| text.glyphs[p].at);
        let inner = from.map_or(0, |p| p + 1)..to.unwrap_or(text.glyphs.len());
        let (mut at, mut widest) = (first, 0.0f32);
        for next in text.glyphs[inner].iter().map(|g| g.at).chain([last]) {
            widest = widest.max(next - at);
            at = next;
        }
        widest
    };

    // 同一个位置上的两种读法。
    let judge = |k: usize, spot: usize| {
        let (own, other) = (&local[k].1, &marks[spots[spot]]);
        let options = &glyph(k).options;
        let sure = options[0].1;
        if own == other {
            return Piece::Agreed(own.clone());
        }
        if ours[k] == theirs[spot] {
            // 本机的繁简已尽量按整段视频统一，只有没把握时才参考抄写。大小写的形状相近，也是如此。
            if sure >= DOUBTFUL {
                return Piece::Agreed(own.clone());
            }
            if own.to_lowercase() == other.to_lowercase() {
                return Piece::Agreed(other.clone());
            }
        }
        let chance = options
            .iter()
            .filter(|o| symbol(o.0) == *other)
            .map(|o| o.1)
            .fold(ABSENT, f32::max);
        let likely = chance * TRUST > sure;
        Piece::Differ(Dispute {
            own: own.clone(),
            other: other.clone(),
            change: likely && sure < DOUBTFUL,
            ask: likely || sure < DOUBTFUL,
            sure,
            span: span(k, k + 1),
        })
    };

    let mut runs = Vec::new();
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        let (from, start) = (i, j);
        while (i < n || j < m) && !(i < n && j < m && ours[i] == theirs[j]) {
            if i < n && j < m && cost[i][j] == cost[i + 1][j + 1] + 1 {
                (i, j) = (i + 1, j + 1);
            } else if i < n && cost[i][j] == cost[i + 1][j] + 1 {
                i += 1;
            } else {
                j += 1;
            }
        }
        if (from, start) != (i, j) {
            runs.push(Run {
                from,
                to: i,
                start,
                end: j,
            });
        }
        (i, j) = (i + 1, j + 1);
    }

    // 整段取舍时用哪一边的读法。
    let weigh = |run: Run| {
        let (mine, count) = (run.to - run.from, run.end - run.start);
        if mine == count {
            let pieces: Vec<Piece> = (0..mine)
                .map(|d| judge(run.from + d, run.start + d))
                .collect();
            let places = || pieces.iter().filter_map(Piece::dispute);
            let sure = places().map(|d| d.sure).fold(1.0, f32::min);
            return (places().all(|d| d.change), places().any(|d| d.ask), sure);
        }
        if mine > 0 {
            let all = || (run.from..run.to).map(|k| glyph(k).options[0].1);
            let mean = all().sum::<f32>() / mine as f32;
            // 沿用本机读数时，把握按最没把握的那个字算，不能被旁边的字拉高。
            return (mean < SHAKY, mean < DOUBTFUL, all().fold(1.0, f32::min));
        }
        // 本机漏掉的字在画面上会留出空位，没有空位就是看图模型自己添的。连续两个相同的字
        // 容易并成一个，空位可能在它的另一侧。
        let from = run.from;
        let room = |k: usize| gap(k) > step * (count as f32 + 0.5);
        let twin = from > 0 && ours[from - 1] == theirs[run.start];
        let within = |k: usize| 0 < k && k < n && room(k);
        let edge = |k: usize| (k == 0 || k == n) && room(k);
        let change = within(from) || twin && within(from - 1);
        // 首尾的空位也可能是背景，不能只凭它就添字。
        let ask = change || edge(from) || twin && edge(from - 1);
        (change, ask, if ask { SHAKY } else { 1.0 })
    };
    // 本机不认识的文字单独处理，其余的或者逐字核对，或者连同断词不同的邻字整段取舍。
    let strange = |j: &usize| !knows(&marks[spots[*j]]);
    // 一段在两边各自的写法，连同两侧的空格和标点。
    let both = |run: &Run| {
        let own = (run.from..run.to).map(|k| apart(k) + &local[k].1);
        let other = (run.start..run.end).map(|k| parted(k) + &marks[spots[k]]);
        [
            own.collect::<String>() + &apart(run.to),
            other.collect::<String>() + &parted(run.end),
        ]
    };
    let whole_piece = |run: Run, (change, ask, sure): (bool, bool, f32)| {
        let [own, other] = both(&run);
        Piece::Differ(Dispute {
            own,
            other,
            change,
            ask,
            sure,
            span: span(run.from, run.to),
        })
    };
    // 整句只取一边。平均把握高也可能有个别字拿不准，那时仍要再问一次。
    let all = Run {
        from: 0,
        to: n,
        start: 0,
        end: m,
    };
    let entire = |open: bool| {
        let (change, ask, sure) = weigh(all);
        let doubtful = (0..n).any(|k| glyph(k).options[0].1 < DOUBTFUL);
        vec![whole_piece(all, (change && open, ask || doubtful, sure))]
    };
    let comparable = !(0..m).any(|j| strange(&j));
    // 字数不同、大半又对不上，多半不是同一句，不能东拼西凑。
    let alike = n - runs.iter().map(|r| r.to - r.from).sum::<usize>();
    if comparable && n != m && n >= 4 && alike * 2 < n {
        return entire(true);
    }

    let mut whole: Vec<(Run, (bool, bool, f32))> = Vec::new();
    for (at, &run) in runs.iter().enumerate() {
        if (run.start..run.end).any(|j| strange(&j)) {
            continue;
        }
        let first = at.checked_sub(1).map_or(0, |p| runs[p].to);
        let last = runs.get(at + 1).map_or(n, |next| next.from);
        // 字母和方块字不会是同一个字的两种读法。
        let odd = |(k, j): (usize, usize)| spelled(&ours[k]) != spelled(&theirs[j]);
        let level = run.to - run.from == run.end - run.start
            && !(run.from..run.to).zip(run.start..).any(odd)
            && !(run.from..=run.to)
                .zip(run.start..)
                .any(|(k, j)| torn(k, j))
            && !(run.from > first && run.start > 0 && torn(run.from - 1, run.start - 1))
            && !(run.to < last && run.end < m && torn(run.to + 1, run.end + 1));
        if level {
            continue;
        }
        let mut wide = run;
        while wide.from > first && wide.start > 0 && split(wide.from - 1, wide.start - 1) {
            (wide.from, wide.start) = (wide.from - 1, wide.start - 1);
        }
        while wide.to < last && split(wide.to + 1, wide.end + 1) {
            (wide.to, wide.end) = (wide.to + 1, wide.end + 1);
        }
        // 括号要成对取舍，只截到一半时把另一半也包括进来。
        let half = |run: &Run| both(run).map(|text| unpaired(&text));
        let mut paired = wide;
        while paired.from > first && paired.start > 0 && half(&paired).iter().any(|h| h.0) {
            (paired.from, paired.start) = (paired.from - 1, paired.start - 1);
        }
        while paired.to < last && paired.end < m && half(&paired).iter().any(|h| h.1) {
            (paired.to, paired.end) = (paired.to + 1, paired.end + 1);
        }
        if half(&paired) == [(false, false); 2] {
            wide = paired;
        }
        let (change, ask, sure) = weigh(run);
        match whole.last_mut() {
            Some((before, kept)) if wide.from <= before.to && wide.start <= before.end => {
                (before.to, before.end) = (wide.to, wide.end);
                *kept = (kept.0 && change, kept.1 || ask, kept.2.min(sure));
            }
            _ => whole.push((wide, (change, ask, sure))),
        }
    }

    let mut result = Vec::new();
    let mut whole = whole.into_iter().peekable();
    let (mut i, mut j) = (0, 0);
    // 前一段已经包含了它后面的空格和标点。
    let mut joined = false;
    while i < n || j < m {
        let here = |run: &Run| (run.from, run.start) == (i, j);
        if let Some((run, weight)) = whole.next_if(|w| here(&w.0)) {
            result.push(whole_piece(run, weight));
            (i, j) = (run.to, run.end);
            joined = true;
            continue;
        }
        let mut add = |j: usize, piece: Piece| {
            if !std::mem::take(&mut joined) {
                result.push(Piece::Agreed(parted(j)));
            }
            result.push(piece);
        };
        let unknown = |run: &&Run| here(run) && (run.start..run.end).any(|j| strange(&j));
        let Some(&run) = runs.iter().find(unknown) else {
            add(j, judge(i, j));
            (i, j) = (i + 1, j + 1);
            continue;
        };
        // 中间一段是本机不认识的文字，照抄。它两边认识的字仍与本机同一侧的字逐个核对。
        let first = (j..run.end).find(strange).unwrap_or(j);
        let last = (j..run.end).rfind(strange).unwrap_or(first);
        let head = (first - j).min(run.to - i);
        let tail = (run.end - 1 - last).min(run.to - i - head);
        for k in j..run.end {
            let beside = if k < j + head {
                Some(i + k - j)
            } else if k >= run.end - tail {
                Some(run.to - (run.end - k))
            } else {
                None
            };
            // 种类不同时，本机的那个是旁边生字的误读。英文词断开的位置不同时，整个词都照抄写。
            let paired = |own: &usize| {
                let own = *own;
                spelled(&ours[own]) == spelled(&theirs[k])
                    && !torn(own, k)
                    && !torn(own + 1, k + 1)
                    && !(own > 0 && k > 0 && torn(own - 1, k - 1))
            };
            add(
                k,
                match beside.filter(paired) {
                    Some(own) => judge(own, k),
                    None => Piece::Agreed(marks[spots[k]].clone()),
                },
            );
        }
        (i, j) = (run.to, run.end);
    }
    if !joined {
        result.push(Piece::Agreed(parted(m)));
    }
    // 一对括号隔着几处不同的字时，分段取舍可能只留下一半。
    let halved = |text: &str| unpaired(text) != (false, false);
    if comparable && halved(&write(&result, &[]).0) && !halved(&both(&all)[0]) {
        // 缺的那一半就是抄写漏掉的，没有再核对过就不采用抄写。
        return entire(false);
    }
    result
}

/// 汉字之间的空格按画面上的空档决定。模型经常漏掉明显的空档，也会在正常字距处多读一个空格。
/// 笔画图里空着、marks 却说那里像有笔画时，可能只是缺了字，以模型读到的为准。
pub(super) fn settle_gaps(
    text: &mut Text,
    ink: &GrayImage,
    marks: &[bool],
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
        let between = (g.at as usize).min(to)..to;
        let widest = |empty: &dyn Fn(usize) -> bool| {
            let (mut run, mut most) = (0, 0);
            for x in between.clone() {
                run = if empty(x) { run + 1 } else { 0 };
                most = most.max(run);
            }
            most as f32
        };
        let bare = widest(&|x| empty[x] && !marks.get(x).is_some_and(|m| *m));
        gaps.push((i, next, n.at - g.at, widest(&|x| empty[x]), bare));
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
    let wide = |gap: f32| gap >= usual + pitch * 0.2 && gap >= pitch * 0.3;
    for &(i, next, _, widest, bare) in gaps.iter().rev() {
        if wide(widest) && !wide(bare) {
            continue;
        }
        if wide(widest) {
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

#[cfg(test)]
mod reconcile_tests {
    use super::*;

    type GlyphSpec<'a> = (&'a str, f32, &'a [(char, f32)]);

    // 每个字写成「字＋把握」，后面可以跟其他候选；类别就是字的编码。
    fn text(glyphs: &[GlyphSpec<'_>]) -> Text {
        let glyph = |(i, (own, p, rest)): (usize, &GlyphSpec<'_>)| Glyph {
            options: std::iter::once((own.chars().next().unwrap(), *p))
                .chain(rest.iter().copied())
                .map(|(c, p)| (c as u32 as u16, p))
                .collect(),
            at: 32.0 + i as f32 * 40.0,
        };
        Text {
            glyphs: glyphs.iter().enumerate().map(glyph).collect(),
        }
    }

    fn sure(line: &str) -> Text {
        let glyphs: Vec<String> = line.chars().map(String::from).collect();
        let glyphs: Vec<_> = glyphs.iter().map(|c| (c.as_str(), 0.97, &[][..])).collect();
        text(&glyphs)
    }

    fn shifted(line: &str, from: usize, by: f32) -> Text {
        let mut line = sure(line);
        for glyph in &mut line.glyphs[from..] {
            glyph.at += by;
        }
        line
    }

    // 裁图右边和左边留的一样多。
    fn compared(text: &Text, copy: &str) -> Vec<Piece> {
        let width = text.glyphs.last().unwrap().at + 32.0;
        compared_in(text, copy, width)
    }

    fn compared_in(text: &Text, copy: &str, width: f32) -> Vec<Piece> {
        let symbol = |class: u16| char::from_u32(class.into()).unwrap().to_string();
        let known = |s: &str| !s.chars().any(|c| ('가'..='힣').contains(&c));
        let simple = |s: &str| s.replace('薩', "萨").replace('會', "会");
        compare(text, copy, width, symbol, known, simple)
    }

    fn merged(text: &Text, copy: &str) -> String {
        write(&compared(text, copy), &[]).0
    }

    fn disputes(pieces: &[Piece]) -> Vec<&Dispute> {
        pieces.iter().filter_map(Piece::dispute).collect()
    }

    #[test]
    fn confident_local_letters_survive_a_rewritten_copy() {
        assert_eq!(
            merged(&sure("今天的风很大"), "今天的雨很大"),
            "今天的风很大"
        );
        // 漏字、添字和整段改词都不采用。
        assert_eq!(merged(&sure("今天的风很大"), "今天风很大"), "今天的风很大");
        assert_eq!(
            merged(&sure("今天的风很大"), "今天的风真的很大"),
            "今天的风很大"
        );
        assert_eq!(merged(&sure("今天的风很大"), "今天的雪"), "今天的风很大");
        assert_eq!(merged(&sure("今天的风很大"), "的风很大"), "今天的风很大");
        assert_eq!(merged(&sure("拉萨的风"), "拉薩 的风！"), "拉萨 的风！");
        // 大小写以有把握的本机读数为准，没把握时看抄写。
        assert_eq!(merged(&sure("Love You"), "Love you"), "Love You");
        let line = text(&[("o", 0.6, &[]), ("K", 0.97, &[])]);
        assert_eq!(merged(&line, "Ok"), "OK");
    }

    #[test]
    fn doubtful_letters_follow_the_copy_when_the_picture_allows_it() {
        let line = text(&[
            ("大", 0.98, &[]),
            ("凤", 0.55, &[('风', 0.4)]),
            ("來", 0.96, &[('束', 0.001)]),
            ("了", 0.3, &[('子', 0.1)]),
        ]);
        // 「风」是本机的第二候选，改用；「束」几乎不可能，不改；「丁」不在候选里，也不改。
        let pieces = compared(&line, "大风束丁");
        // 改了一个字，不能掩盖另一个字仍没有把握。
        assert_eq!(write(&pieces, &[]), ("大风來了".into(), 0.3));
        assert_eq!(
            write(&pieces, &[Some(true), None, Some(false)]),
            ("大风來了".into(), 0.8)
        );
        // 本机字表里没有韩文，读出来的只是形状相近的别的字。
        assert_eq!(merged(&sure("口卜스01"), "다시 이"), "다시 이");
        let noisy = text(&[
            ("月", 0.95, &[]),
            ("L", 0.2, &[]),
            ("O", 0.3, &[]),
            ("L", 0.2, &[]),
        ]);
        assert_eq!(merged(&noisy, "月はい"), "月はい");
    }

    #[test]
    fn a_confident_letter_is_replaced_only_after_a_second_look() {
        let line = text(&[("等", 0.97, &[]), ("他", 0.93, &[('她', 0.05)])]);
        let pieces = compared(&line, "等她");
        assert!(disputes(&pieces)[0].ask);
        assert_eq!(write(&pieces, &[]).0, "等他");
        assert_eq!(write(&pieces, &[Some(true)]), ("等她".into(), 0.8));
        // 韩文旁边有把握的字不跟着抄写改，两边字数不同时也是。
        assert_eq!(merged(&sure("人居我爱你"), "사랑 找爱你"), "사랑 我爱你");
        assert_eq!(
            merged(&sure("人居我爱你"), "사랑해 找爱你"),
            "사랑해 我爱你"
        );
        assert_eq!(merged(&sure("我爱人居"), "找爱사랑해요"), "我爱사랑해요");
    }

    #[test]
    fn a_doubtful_variant_is_asked_about_but_a_clear_one_is_kept() {
        let line = |p| text(&[("会", 0.97, &[]), ("會", p, &[('会', 0.45)])]);
        let pieces = compared(&line(0.5), "会会");
        assert_eq!(disputes(&pieces).len(), 1);
        assert_eq!(write(&pieces, &[]).0, "会会");
        assert!(disputes(&compared(&line(0.95), "会会")).is_empty());
    }

    #[test]
    fn a_missing_letter_is_added_only_where_the_picture_has_room() {
        let line = shifted("月光照大地", 3, 40.0);
        assert_eq!(merged(&line, "月光照在大地"), "月光照在大地");
        assert_eq!(merged(&line, "月光啊照大地"), "月光照大地");
        // 空出来的位置已经读成空格，就不再是漏字。
        assert_eq!(merged(&sure("今天 风大啊"), "今天的风大啊"), "今天 风大啊");
        // 连续两个相同的字并成一个时，空位可能在它的前面。
        let line = shifted("我们慢走吧", 2, 40.0);
        assert_eq!(merged(&line, "我们慢慢走吧"), "我们慢慢走吧");
    }

    #[test]
    fn a_letter_missing_at_either_end_is_asked_about_when_there_is_room() {
        let line = sure("我想说谢");
        let pieces = compared_in(&line, "我想说谢谢", 32.0 + 3.0 * 40.0 + 72.0);
        assert!(disputes(&pieces)[0].ask);
        assert_eq!(write(&pieces, &[]), ("我想说谢".into(), SHAKY));
        assert_eq!(write(&pieces, &[Some(true)]).0, "我想说谢谢");
        assert!(!disputes(&compared(&line, "我想说谢谢"))[0].ask);
        let pieces = compared(&shifted("想说谢谢", 0, 40.0), "我想说谢谢");
        assert!(disputes(&pieces)[0].ask);
    }

    #[test]
    fn kept_letters_and_rejected_ones_leave_the_punctuation_in_place() {
        // 不采用抄写的一段时，它两侧的空格和标点也以本机为准。
        assert_eq!(merged(&sure("风很大我走了"), "风很 我走了"), "风很大我走了");
        assert_eq!(
            merged(&sure("今天的风很大"), "今天的风很！"),
            "今天的风很大"
        );
        assert_eq!(merged(&sure("风很 大我"), "风很 我"), "风很 大我");
        // 不采用添上的字时，它带来的标点也不留下。
        assert_eq!(merged(&sure("永遠に"), "永遠（とわ）に"), "永遠に");
        assert_eq!(merged(&sure("月光"), "月光，月光"), "月光");
        assert_eq!(merged(&sure("今天"), "今天！真的！"), "今天");
        assert_eq!(merged(&sure("今天下雨"), "今天啊 下雨"), "今天下雨");
    }

    #[test]
    fn kept_words_keep_the_spaces_around_them() {
        for (local, copy) in [
            ("oh oh oh baby", "oh oh baby"),
            ("let it go now", "let go now"),
            ("I really love you", "I love you"),
            ("I really love you", "I reallove you"),
            // 看图模型常把缩写展开，或者换一种断词。
            ("I'm here", "I am here"),
            ("I will go", "I'll go"),
            ("You are my", "You're my"),
            ("I do not know", "I don't know"),
            ("It's alright", "It's all right"),
            ("I gotta plan", "I got a plan"),
            ("I gotta go", "I got to go"),
            ("I got to go", "I gotta go"),
            ("oh baby (oh yeah)", "oh baby"),
            ("(oh yeah) oh baby", "oh baby"),
            ("oh baby", "(oh yeah) oh baby"),
            ("oh baby", "oh baby (oh yeah)"),
            ("（我爱你）我爱你", "我爱你"),
            ("我爱你（我爱你）", "我爱你"),
            ("(ooh yeah) baby", "oh yea baby"),
            ("ooh yeah baby", "(oh yea) baby"),
            ("我爱你 你爱我", "我爱 你爱我"),
            ("会いたい いつか", "会いた いつか"),
            ("爱 爱", "（啊） 爱"),
            // 大半对不上时不从抄写里零碎取用。
            ("I am 我爱你", "爱 gotta"),
            ("I am oh", "（啊） all right (oh)"),
            ("风很大 我走了", "风很大"),
            ("我走了 风很大", "风很大"),
            ("我爱你 啊", "我爱啊"),
            ("我爱 你啊", "我爱啊"),
        ] {
            assert_eq!(merged(&sure(local), copy), local, "{copy}");
        }
        assert_eq!(merged(&sure("风很大 我走了"), "风很大。"), "风很大 我走了");
        // 只是断词不同，没有字不同时，仍以抄写为准。
        assert_eq!(
            merged(&sure("Im here tonight"), "I'm here to night"),
            "I'm here to night"
        );
        // 没把握的一段整段改用抄写。
        let line: Vec<_> = "I gotla go".chars().map(String::from).collect();
        let line: Vec<_> = line
            .iter()
            .map(|c| (c.as_str(), if c == "l" { 0.3 } else { 0.97 }, &[][..]))
            .collect();
        let pieces = compared(&text(&line), "I got to go");
        assert_eq!(write(&pieces, &[Some(true)]).0, "I got to go");
        assert_eq!(write(&pieces, &[Some(false)]).0, "I gotla go");
        // 韩文旁边的英文断词不同时，韩文不受影响。
        assert_eq!(
            merged(&sure("I'm here 人"), "I am here 사랑"),
            "I'm here 사랑"
        );
        // 韩文被本机误读成的字不留在抄写旁边。
        assert_eq!(merged(&sure("lov人居"), "love 사랑"), "love 사랑");
        assert_eq!(merged(&sure("got to 人"), "gotta 너"), "gotta 너");
        // 抄写只漏了半个括号时，保留本机的整句。
        let own = "(oh yeah) baby";
        assert_eq!(merged(&sure(own), "(oh yeah baby"), own);
        // 整句对不上、又没能再核对时，最没把握的字仍要标出来。
        let mut line = sure("这个冬天很安静");
        line.glyphs[6].options[0].1 = 0.3;
        let pieces = compared(&line, "我们一起去看海吧");
        assert_eq!(write(&pieces, &[None]), ("这个冬天很安静".into(), 0.3));
    }

    #[test]
    fn however_the_copy_differs_sure_words_stay_whole() {
        const WORDS: [&str; 12] = [
            "I'm",
            "I am",
            "gotta",
            "got to",
            "oh",
            "(oh)",
            "alright",
            "all right",
            "我爱你",
            "（啊）",
            "爱",
            "you, you",
        ];
        let pairs = || WORDS.iter().flat_map(|a| WORDS.map(|b| format!("{a} {b}")));
        let words = |line: &str| -> Vec<String> { line.split(' ').map(str::to_owned).collect() };
        let letters =
            |line: &str| -> String { line.chars().filter(|c| c.is_alphanumeric()).collect() };
        let mut wrong = Vec::new();
        for local in pairs() {
            let text = sure(&local);
            for copy in pairs().chain(
                pairs()
                    .step_by(5)
                    .flat_map(|p| WORDS.map(|w| format!("{p} {w}"))),
            ) {
                let line = merged(&text, &copy);
                let known = [words(&local), words(&copy)].concat();
                let whole = words(line.trim()).iter().all(|w| known.contains(w));
                if letters(&line) != letters(&local) || !whole || unpaired(&line) != (false, false)
                {
                    wrong.push(format!("{local} | {copy} -> {line}"));
                }
            }
        }
        // 同一个字两边都重复几次时，对齐不止一种，极少数句子的空格会跟着抄写。
        assert!(
            wrong.len() <= 1,
            "{} {:#?}",
            wrong.len(),
            &wrong[..wrong.len().min(60)]
        );
    }

    #[test]
    fn nearby_differences_are_one_question_and_distant_ones_are_settled_alone() {
        let line = text(&[
            ("今", 0.98, &[]),
            ("空", 0.97, &[]),
            ("毛", 0.62, &[]),
            ("青", 0.6, &[]),
            ("く", 0.97, &[]),
            ("長", 0.97, &[]),
            ("い", 0.97, &[]),
            ("3", 0.55, &[]),
        ]);
        let pieces = compared(&line, "今 空も書く長いる");
        let groups = doubts(&pieces);
        assert_eq!(groups.iter().map(Vec::len).collect::<Vec<_>>(), [2, 1]);
        // 第三、四个字连同前后各三个：从头到第七个字右边。
        let (options, span) = excerpts(&pieces, &groups[0]).unwrap();
        assert_eq!(options, ["今 空毛青く長い", "今 空も書く長い"]);
        assert_eq!(span, (0.0, 32.0 + 6.0 * 40.0 + 28.0));
        let (options, span) = excerpts(&pieces, &groups[1]).unwrap();
        assert_eq!(options, ["く長い3", "く長いる"]);
        assert_eq!(span, (32.0 + 4.0 * 40.0 - 28.0, f32::MAX));
        assert_eq!(write(&pieces, &[]).0, "今 空毛青く長い3");
        assert_eq!(
            write(&pieces, &[Some(true), Some(true), None]).0,
            "今 空も書く長い3"
        );
    }

    #[test]
    fn a_segment_of_another_length_is_one_question() {
        let line = text(&[
            ("自", 0.97, &[]),
            ("由", 0.97, &[]),
            ("L", 0.6, &[]),
            ("O", 0.6, &[]),
            ("L", 0.6, &[]),
            ("だ", 0.97, &[]),
        ]);
        let pieces = compared(&line, "自由い いだ");
        assert_eq!(write(&pieces, &[]).0, "自由LOLだ");
        assert_eq!(write(&pieces, &[Some(true)]).0, "自由い いだ");
        let groups = doubts(&pieces);
        let (options, _) = excerpts(&pieces, &groups[0]).unwrap();
        assert_eq!(options, ["自由LOLだ", "自由い いだ"]);
        // 看图模型添了字，画面上又没有空位，不必再问。
        assert!(doubts(&compared(&line, "自由LOLのだ")).is_empty());
    }
}
