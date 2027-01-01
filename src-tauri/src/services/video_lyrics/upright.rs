//! 竖排字幕。选区先转置成一行横躺的字，沿用横排的定位和跟踪；识别前再逐字摆正，排成普通的一行。

use image::{GrayImage, Luma};

use super::captions::{Caption, Row};

/// 一个字沿书写方向的长度最多是字宽的这么多倍。
const TALLEST: f32 = 1.35;

// 一列里相邻的墨迹段。韩文和左右不连的汉字会分成几段，空档大小也不一样。
fn runs(ink: &GrayImage) -> Vec<(usize, usize)> {
    let w = ink.width() as usize;
    let mut filled = vec![false; w];
    for row in ink.as_raw().chunks_exact(w) {
        for (f, &p) in filled.iter_mut().zip(row) {
            *f |= p == 0;
        }
    }
    let mut result = Vec::new();
    let mut start = None;
    for x in 0..=w {
        match (start, filled.get(x) == Some(&true)) {
            (None, true) => start = Some(x),
            (Some(from), false) => {
                result.push((from, x));
                start = None;
            }
            _ => {}
        }
    }
    result
}

/// 把墨迹段合并成一个个字。每个字都接近方形，字内的空档比字间的小。size 是字宽。
fn cells(runs: &[(usize, usize)], size: f32) -> Vec<(usize, usize)> {
    // 上下两字碰在一起时平均分开。
    let mut parts = Vec::new();
    for &(a, b) in runs {
        let n = (((b - a) as f32 / size / 1.1).round() as usize).max(1);
        parts.extend((0..n).map(|i| (a + (b - a) * i / n, a + (b - a) * (i + 1) / n)));
    }
    let mut best = vec![(0.0f32, 0usize); parts.len() + 1];
    for end in 1..=parts.len() {
        let mut choice = (f32::MAX, end - 1);
        let mut inner = 0;
        for start in (0..end).rev() {
            if start + 1 < end {
                inner = inner.max(parts[start + 1].0 - parts[start].1);
            }
            let long = (parts[end - 1].1 - parts[start].0) as f32 / size;
            if long > TALLEST && start + 1 < end {
                break;
            }
            let hole = inner as f32 / size * 2.0;
            let cost = best[start].0 + (long - 1.0).powi(2) + hole * hole + 0.1;
            if cost < choice.0 {
                choice = (cost, start);
            }
        }
        best[end] = choice;
    }
    let mut result = Vec::new();
    let mut end = parts.len();
    while end > 0 {
        let start = best[end].1;
        result.push((parts[start].0, parts[end - 1].1));
        end = start;
    }
    result.reverse();
    result
}

// 每个字的取样范围、中心，以及它前面要不要空一格。
struct Cell {
    from: usize,
    to: usize,
    middle: usize,
    spaced: bool,
}

fn layout(ink: &GrayImage) -> Option<(Vec<Cell>, usize, f32)> {
    let w = ink.width() as usize;
    let marked: Vec<usize> = ink
        .as_raw()
        .chunks_exact(w)
        .enumerate()
        .filter(|(_, row)| row.contains(&0))
        .map(|(y, _)| y)
        .collect();
    let size = (marked.last()? + 1 - marked.first()?) as f32;
    let found = cells(&runs(ink), size);
    // 按字的中心算间隔。「一」只有一道细笔画，上下的空白再大也不是空格。
    let middle = |c: &(usize, usize)| (c.0 + c.1) / 2;
    let mut steps: Vec<usize> = found
        .windows(2)
        .map(|p| middle(&p[1]) - middle(&p[0]))
        .collect();
    steps.sort_unstable();
    let usual = steps
        .get(steps.len().saturating_sub(1) / 2)
        .copied()
        .unwrap_or(0) as f32;
    let tall = found.iter().map(|c| c.1 - c.0).max()? + (size / 4.0) as usize;
    let cells = found
        .iter()
        .enumerate()
        .map(|(i, &(a, b))| {
            let before = i.checked_sub(1).map_or(0, |p| found[p].1);
            let after = found.get(i + 1).map_or(w, |n| n.0);
            Cell {
                // 只取到两字之间的中线，不带进相邻的字。
                from: if i == 0 { 0 } else { (before + a) / 2 },
                to: if i + 1 == found.len() {
                    w
                } else {
                    (b + after) / 2
                },
                middle: middle(&(a, b)),
                spaced: i > 0
                    && (middle(&(a, b)) - middle(&found[i - 1])) as f32 > usual + size * 0.3,
            }
        })
        .collect();
    Some((cells, tall, size))
}

fn relay(image: &GrayImage, cells: &[Cell], tall: usize, size: f32, blank: u8) -> GrayImage {
    let across = image.height() as usize;
    let space = (size * 0.5) as usize;
    let width: usize = cells
        .iter()
        .map(|c| across + if c.spaced { space } else { 0 })
        .sum();
    let mut page = GrayImage::from_pixel(width as u32, tall as u32, Luma([blank]));
    let mut left = 0;
    for cell in cells {
        left += if cell.spaced { space } else { 0 };
        for y in 0..tall {
            let along = (cell.middle + y).wrapping_sub(tall / 2);
            if !(cell.from..cell.to).contains(&along) {
                continue;
            }
            for x in 0..across {
                let p = *image.get_pixel(along as u32, x as u32);
                page.put_pixel((left + x) as u32, y as u32, p);
            }
        }
        left += across;
    }
    page
}

// 字之外的典型亮度，用来填补排版留出的空白。
fn paper(image: &GrayImage, ink: &GrayImage) -> u8 {
    let mut outside: Vec<u8> = image
        .as_raw()
        .iter()
        .zip(ink.as_raw())
        .filter(|(_, &i)| i != 0)
        .map(|(&p, _)| p)
        .collect();
    if outside.is_empty() {
        return 0;
    }
    let middle = outside.len() / 2;
    *outside.select_nth_unstable(middle).1
}

fn stand(row: Row) -> Row {
    let Some((cells, tall, size)) = layout(&row.ink) else {
        return row;
    };
    let turn = |image: &GrayImage| relay(image, &cells, tall, size, paper(image, &row.ink));
    Row {
        fused: turn(&row.fused),
        single: turn(&row.single),
        ink: relay(&row.ink, &cells, tall, size, 255),
        spaced: spacing(&cells, size),
        marks: Vec::new(),
        ..row
    }
}

/// 每个字前面空没空一格。字距有宽有窄、又分不出哪种是空格时返回空，空格按抄写的来。
fn spacing(cells: &[Cell], size: f32) -> Vec<bool> {
    let steps = || cells.windows(2).map(|p| p[1].middle - p[0].middle);
    let uneven = steps()
        .max()
        .zip(steps().min())
        .is_none_or(|(a, b)| (a - b) as f32 > size * 0.3);
    if cells.len() < 3 || uneven && !cells.iter().any(|c| c.spaced) {
        return Vec::new();
    }
    cells.iter().map(|c| c.spaced).collect()
}

// 位置也从右往左计，和横排一样，数值小的先读。
fn mirror(row: Row) -> Row {
    Row {
        mid: 1.0 - row.mid,
        ..row
    }
}

/// 竖排字距大，看图模型有时在每个字之间都写空格，有时又漏掉真的空格。
/// 字数和画面上量到的一样时，空格照画面写。
pub(super) fn respace(text: String, spaced: &[bool]) -> String {
    let letters = || text.chars().filter(|c| !c.is_whitespace());
    if spaced.is_empty() || letters().count() != spaced.len() {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    for (c, &spaced) in letters().zip(spaced) {
        if spaced {
            out.push(' ');
        }
        out.push(c);
    }
    out
}

/// 把横躺的一屏字幕逐字摆正。竖排从右往左读，转置后靠下的一行在前。
pub(super) fn upright(caption: Caption) -> Caption {
    Caption {
        rows: caption
            .rows
            .into_iter()
            .rev()
            .map(stand)
            .map(mirror)
            .collect(),
        ..caption
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_letters_are_grouped_by_shape_and_touching_ones_are_divided() {
        // 依次是整块的字、上下三段的字、上下两段的字、两个粘在一起的字。
        let runs = [
            (0, 20),
            (26, 32),
            (34, 37),
            (39, 46),
            (54, 64),
            (68, 74),
            (80, 122),
        ];
        assert_eq!(
            cells(&runs, 20.0),
            [(0, 20), (26, 46), (54, 74), (80, 101), (101, 122)]
        );
        assert!(cells(&[], 20.0).is_empty());
    }

    #[test]
    fn a_sideways_column_becomes_one_upright_row_with_its_space() {
        // 转置后的竖排：第一个字是「└」形，隔一个正常字距是方块，再隔一个空格又是方块。
        let mut ink = GrayImage::from_pixel(130, 24, Luma([255]));
        let mut mark = |x: std::ops::Range<u32>, y: std::ops::Range<u32>| {
            for x in x {
                for y in y.clone() {
                    ink.put_pixel(x, y, Luma([0]));
                }
            }
        };
        mark(4..24, 2..5);
        mark(21..24, 2..22);
        mark(30..50, 2..22);
        mark(56..76, 2..22);
        mark(96..116, 2..22);
        let row = stand(Row {
            fused: ink.clone(),
            single: ink.clone(),
            ink,
            mid: 0.5,
            height: 0.2,
            marks: Vec::new(),
            spaced: Vec::new(),
            astray: false,
        });
        assert_eq!(row.spaced, [false, false, false, true]);
        let (w, h) = row.ink.dimensions();
        assert_eq!((w, h), (24 * 4 + 10, 25));
        let dark = |x: u32, y: u32| row.ink.get_pixel(x, y)[0] == 0;
        // 竖笔在左、横笔在下。
        assert!(dark(3, 6) && dark(18, h - 5) && !dark(18, 6));
        // 第三、第四个字之间留出空格。
        assert!((24 * 3..24 * 3 + 10).all(|x| (0..h).all(|y| !dark(x, y))));
        assert!(dark(24 * 3 + 10 + 12, h / 2));
    }

    #[test]
    fn spaces_in_a_column_are_taken_from_the_picture() {
        let spaced = [false, false, false, true, false];
        let written = |text: &str| respace(text.into(), &spaced);
        assert_eq!(written("돌 아 서 서 요"), "돌아서 서요");
        assert_eq!(written("돌아서서요"), "돌아서 서요");
        // 字数不同，对不上位置，照抄写的来。
        assert_eq!(written("돌아 서서"), "돌아 서서");
        assert_eq!(respace("돌아 서서".into(), &[]), "돌아 서서");
    }

    #[test]
    fn a_thin_stroke_in_the_middle_of_its_square_is_not_a_space() {
        let spaced = |column: &[(u32, u32)]| {
            let mut ink = GrayImage::from_pixel(column[column.len() - 1].1 + 4, 24, Luma([255]));
            for x in column.iter().flat_map(|&(a, b)| a..b) {
                for y in 2..22 {
                    ink.put_pixel(x + 2, y, Luma([0]));
                }
            }
            let (cells, _, size) = layout(&ink).unwrap();
            spacing(&cells, size)
        };
        // 「一」上下的空白比别的字大得多，但字的中心仍然等距。
        let column = [(0, 20), (22, 42), (53, 55), (66, 86), (88, 108), (130, 150)];
        assert_eq!(spaced(&column), [false, false, false, false, false, true]);
        // 短句里空格和字距各占一半。
        let column = [(0, 20), (26, 46), (66, 86), (106, 126), (132, 152)];
        assert_eq!(spaced(&column), [false, false, true, true, false]);
        // 空格比字距还多，或者只有两个字，都分不出来。
        assert!(spaced(&[(0, 20), (40, 60), (80, 100), (106, 126)]).is_empty());
        assert!(spaced(&[(0, 20), (40, 60)]).is_empty());
    }
}
