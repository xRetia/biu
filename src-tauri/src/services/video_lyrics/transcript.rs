//! 把跟踪到的字幕读成文字：同一行的多份画面证据先合并，全片读完再统一核对。

use std::path::Path;

use image::GrayImage;
use serde::{Deserialize, Serialize};

use super::{
    captions::{Caption, Row},
    lines,
    model::{restore_word_gaps, Model},
    pack,
    reading::{self, Sheet, Text},
};

/// 平均把握低于此值的一行多半不是文字。
const MIN_CONFIDENCE: f32 = 0.60;
/// 每个字都不低于此值时，不再为这一行增加证据。
const CERTAIN: f32 = 0.95;
const LIKELY: f32 = 0.80;
/// 笔画图只为最后的跨句核对保留，长视频超出后不再留存。
const MAX_INK: usize = 32 * 1024 * 1024;
const MAX_LINES: usize = 8000;
/// 真正的一句歌词不会这么短。
const BLUR_MS: u64 = 500;
const STRAY_MS: u64 = 1000;
const MAX_TEXT: usize = 1024 * 1024;

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq)]
pub(super) struct Verse {
    pub start: u64,
    pub end: u64,
    pub lines: Vec<String>,
    /// 与 lines 对应，每行最没有把握的一个字的可信度。
    pub scores: Vec<f32>,
}

struct Entry {
    text: Text,
    ink: Option<GrayImage>,
    mid: f32,
    height: f32,
}

struct Draft {
    start: u64,
    end: u64,
    rows: Vec<Entry>,
}

impl Draft {
    /// 首尾相接、文字也相同的两段在画面上就是同一句，只是中途被背景干扰断开。不能合并时原样退回。
    fn join(&mut self, next: Draft) -> Option<Draft> {
        if next.start > self.end + 40 {
            return Some(next);
        }
        let better = if self.same_text(&next) {
            next.weakest() > self.weakest()
        } else if self.is_blur_of(&next) || self.is_start_of(&next) {
            true
        } else if next.is_blur_of(self) {
            false
        } else {
            return Some(next);
        };
        self.end = next.end;
        if better {
            self.rows = next.rows;
        }
        None
    }

    fn same_text(&self, next: &Self) -> bool {
        self.rows.len() == next.rows.len()
            && self
                .rows
                .iter()
                .zip(&next.rows)
                .all(|(a, b)| a.text.classes() == b.text.classes())
    }

    /// 淡入淡出的几百毫秒里字还很浅，可能单独成段，并且读错个别字。
    fn is_blur_of(&self, clear: &Self) -> bool {
        self.end < self.start + BLUR_MS
            && self.weakest() < LIKELY.min(clear.weakest())
            && self
                .rows
                .iter()
                .all(|row| clear.rows.iter().any(|r| r.text.resembles(&row.text)))
    }

    /// 字幕逐字出现时，最先露出的几个字会单独成段。它们在同一行的同一高度，并且原样包含在下一段里。
    fn is_start_of(&self, whole: &Self) -> bool {
        self.end < self.start + BLUR_MS
            && self.rows.iter().all(|row| {
                let part = row.text.classes();
                !part.is_empty()
                    && whole.rows.iter().any(|r| {
                        let all = r.text.classes();
                        (r.mid - row.mid).abs() < r.height * 0.5
                            && all.len() > part.len()
                            && all.windows(part.len()).any(|w| w == part)
                    })
            })
    }

    fn weakest(&self) -> f32 {
        self.rows
            .iter()
            .map(|r| r.text.weakest())
            .fold(1.0, f32::min)
    }
}

// 歌词在画面里的位置和字高基本固定。别处一闪而过、又读得没有把握的字，多半是背景里的形状。
fn without_strays(mut drafts: Vec<Draft>) -> Vec<Draft> {
    let spots: Vec<(f32, f32, u64)> = drafts
        .iter()
        .flat_map(|d| d.rows.iter().map(|r| (r.mid, r.height, d.end - d.start)))
        .collect();
    let total: u64 = spots.iter().map(|s| s.2).sum();
    for draft in &mut drafts {
        let short = draft.end - draft.start < STRAY_MS;
        draft.rows.retain(|row| {
            let near: u64 = spots
                .iter()
                .filter(|s| {
                    (s.0 - row.mid).abs() <= row.height.min(s.1) * 0.6
                        && s.1 <= row.height * 2.0
                        && row.height <= s.1 * 2.0
                })
                .map(|s| s.2)
                .sum();
            !short || row.text.weakest() >= LIKELY || near * 10 >= total
        });
    }
    drafts.retain(|d| !d.rows.is_empty());
    drafts
}

pub(super) struct Transcript {
    model: Model,
    drafts: Vec<Draft>,
    ink: usize,
    bytes: usize,
    pub calls: u32,
}

impl Transcript {
    pub(super) fn open(dir: Option<&Path>) -> Result<Self, String> {
        let dir = dir.ok_or("请先安装中文增强包")?;
        let _lease = pack::verified(dir)?;
        Ok(Self {
            model: Model::load(dir)?,
            drafts: Vec::new(),
            ink: 0,
            bytes: 0,
            calls: 0,
        })
    }

    /// 读一屏字幕，返回可以先行显示的草稿。没有文字时返回 None。
    pub(super) fn add(&mut self, caption: Caption) -> Result<Option<Verse>, String> {
        let mut rows = Vec::new();
        for row in caption.rows {
            let text = match self.known(&row.ink) {
                Some(text) => text,
                None => self.read(&row)?,
            };
            if text.glyphs.is_empty() || text.confidence() < MIN_CONFIDENCE {
                continue;
            }
            let size = row.ink.as_raw().len();
            let keep = self.ink + size <= MAX_INK;
            self.ink += if keep { size } else { 0 };
            self.bytes += text.glyphs.len() * 4;
            rows.push(Entry {
                text,
                ink: keep.then_some(row.ink),
                mid: row.mid,
                height: row.height,
            });
        }
        if rows.is_empty() {
            return Ok(None);
        }
        if self.drafts.len() >= MAX_LINES || self.bytes > MAX_TEXT {
            return Err("候选文字太多，请缩小选框，仅保留歌词区域".into());
        }
        let draft = Draft {
            start: caption.start,
            end: caption.end,
            rows,
        };
        if let Some(draft) = match self.drafts.last_mut() {
            Some(last) => last.join(draft),
            None => Some(draft),
        } {
            self.drafts.push(draft);
        }
        Ok(self.drafts.last().and_then(|d| self.verse(d)))
    }

    // 副歌等笔画完全相同、而且已经读得很清楚的字幕不必重新识别。
    fn known(&self, ink: &GrayImage) -> Option<Text> {
        let ink = std::slice::from_ref(ink);
        self.drafts
            .iter()
            .flat_map(|d| &d.rows)
            .find(|row| {
                row.text.weakest() >= LIKELY
                    && row
                        .ink
                        .as_ref()
                        .is_some_and(|old| lines::same_caption(std::slice::from_ref(old), ink))
            })
            .map(|row| row.text.clone())
    }

    fn read(&mut self, row: &Row) -> Result<Text, String> {
        // 合成图最干净。横向收窄能补偿字距很宽的艺术字；单帧提供独立于合成的证据。
        // 上下留白不同，字在模型输入里的大小也不同，读错的方式往往不一样。
        let views = [
            (&row.fused, 0.05, 1.0, CERTAIN),
            (&row.fused, 0.0, 0.7, LIKELY),
            (&row.single, 0.1, 0.7, LIKELY),
            (&row.fused, 0.05, 0.7, 0.0),
        ];
        let mut readings = Vec::new();
        let mut text = Text::default();
        for (image, trim, squeeze, enough) in views {
            self.calls += 1;
            let (w, h) = image.dimensions();
            let cut = (h as f32 * trim).round() as u32;
            let image = image::imageops::crop_imm(image, 0, cut, w, h - cut * 2).to_image();
            let Some(reading) = self.model.recognize(&image, squeeze)? else {
                break;
            };
            readings.push(reading);
            text = reading::combine(&readings);
            reading::settle_width(&mut text, |c| self.model.symbol(c).to_owned());
            reading::settle_gaps(&mut text, &row.ink, self.model.space(), |c| {
                reading::is_ideograph(self.model.symbol(c))
            });
            if text.glyphs.is_empty() || text.weakest() >= enough {
                break;
            }
        }
        Ok(text)
    }

    fn verse(&self, draft: &Draft) -> Option<Verse> {
        let mut lines = Vec::new();
        let mut scores = Vec::new();
        for row in &draft.rows {
            let text = self.spell(row);
            if text.chars().any(char::is_alphanumeric) {
                lines.push(text);
                scores.push(row.text.weakest());
            }
        }
        (!lines.is_empty()).then_some(Verse {
            start: draft.start,
            end: draft.end,
            lines,
            scores,
        })
    }

    fn spell(&self, row: &Entry) -> String {
        let classes = row.text.classes();
        let text: String = classes.iter().map(|&c| self.model.symbol(c)).collect();
        let text = match &row.ink {
            Some(ink) => restore_word_gaps(text, ink),
            None => text,
        };
        text.trim().to_owned()
    }

    /// 全片读完后统一核对：同形字共用证据，再统一繁简。
    pub(super) fn finish(mut self) -> Vec<Verse> {
        let mut drafts: Vec<Draft> = Vec::new();
        for draft in without_strays(std::mem::take(&mut self.drafts)) {
            if let Some(draft) = match drafts.last_mut() {
                Some(last) => last.join(draft),
                None => Some(draft),
            } {
                drafts.push(draft);
            }
        }
        let symbol = |class| self.model.symbol(class).to_owned();
        let mut sheets: Vec<Sheet> = drafts
            .iter_mut()
            .flat_map(|d| &mut d.rows)
            .filter_map(|row| {
                Some(Sheet {
                    text: &mut row.text,
                    ink: row.ink.as_ref()?,
                })
            })
            .collect();
        reading::share_shapes(&mut sheets, symbol);
        let mut texts: Vec<&mut Text> = drafts
            .iter_mut()
            .flat_map(|d| &mut d.rows)
            .map(|row| &mut row.text)
            .collect();
        reading::settle_script(&mut texts, symbol, simplified, traditional);
        let mut verses: Vec<Verse> = Vec::new();
        for verse in drafts.iter().filter_map(|d| self.verse(d)) {
            match verses.last_mut() {
                Some(last) if last.end + 40 >= verse.start && last.lines == verse.lines => {
                    last.end = verse.end;
                }
                _ => verses.push(verse),
            }
        }
        verses
    }
}

fn convert(text: &str, flag: u32) -> String {
    use windows::{core::w, Win32::Globalization::LCMapStringEx};
    let src: Vec<u16> = text.encode_utf16().collect();
    if src.is_empty() {
        return String::new();
    }
    let mut out = vec![0u16; src.len() * 2];
    // 独立的输入输出缓冲，失败时保留原始字形。
    let n = unsafe {
        LCMapStringEx(
            w!("zh-CN"),
            flag,
            &src,
            Some(&mut out),
            None,
            None,
            Default::default(),
        )
    };
    if n > 0 {
        String::from_utf16_lossy(&out[..n as usize])
    } else {
        text.into()
    }
}

pub(super) fn simplified(text: &str) -> String {
    convert(
        text,
        windows::Win32::Globalization::LCMAP_SIMPLIFIED_CHINESE,
    )
}

fn traditional(text: &str) -> String {
    convert(
        text,
        windows::Win32::Globalization::LCMAP_TRADITIONAL_CHINESE,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::video_lyrics::reading::Glyph;

    fn draft(start: u64, end: u64, mid: f32, classes: &[u16]) -> Draft {
        let glyph = |&c: &u16| Glyph {
            options: vec![(c, 0.97)],
            at: 0.0,
        };
        Draft {
            start,
            end,
            rows: vec![Entry {
                text: Text {
                    glyphs: classes.iter().map(glyph).collect(),
                },
                ink: None,
                mid,
                height: 40.0,
            }],
        }
    }

    #[test]
    fn letters_shown_before_the_rest_of_a_line_belong_to_that_line() {
        let whole = || draft(1_300, 3_000, 100.0, &[7, 8, 9, 5, 6]);
        let mut first = draft(1_000, 1_300, 104.0, &[9, 5]);
        assert!(first.join(whole()).is_none());
        assert_eq!((first.start, first.end), (1_000, 3_000));
        assert_eq!(first.rows[0].text.classes(), [7, 8, 9, 5, 6]);
        // 停留较久、不在同一行、中间有间隔，或后一句没有这些字时，各自成句。
        for mut other in [
            draft(700, 1_300, 100.0, &[9, 5]),
            draft(1_000, 1_300, 180.0, &[9, 5]),
            draft(1_000, 1_200, 100.0, &[9, 5]),
            draft(1_000, 1_300, 100.0, &[9, 6]),
        ] {
            assert!(other.join(whole()).is_some());
        }
    }
}
