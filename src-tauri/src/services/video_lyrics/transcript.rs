//! 把跟踪到的字幕读成文字：同一行的多份画面证据先合并，全片读完再统一核对。

use std::path::Path;

use image::GrayImage;
use serde::{Deserialize, Serialize};

use super::{
    captions::{Caption, Row},
    lines,
    model::{restore_word_gaps, Model},
    pack,
    reading::{self, Piece, Sheet, Text},
    remote::{self, Client, Question, Report},
    upright,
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
/// 本机读不出、交给看图模型辨认的画面上限，避免背景复杂的视频产生大量无用请求。
const MAX_UNREAD: usize = 120;
const MAX_PICTURES: usize = 48 * 1024 * 1024;
/// 两边读法不同时，最多再问这么多处。
const MAX_QUESTIONS: usize = 60;
/// 本机完全没有读出、只有看图模型读到的文字，需要用户校对。
const UNSUPPORTED: f32 = 0.55;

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
    /// 竖排时每个字前面空没空一格。
    spaced: Vec<bool>,
    /// 不在字幕该在的正中间。
    astray: bool,
    /// 只在启用看图模型时保留。
    picture: Option<GrayImage>,
    /// 和看图模型的抄写逐字核对后的文字及把握，优先于本机读数。
    copied: Option<(String, f32)>,
}

struct Draft {
    start: u64,
    end: u64,
    rows: Vec<Entry>,
}

/// 本机读数相同、只需发送一张的各行。rows 里第一行是发出去的那一张。
struct Group {
    local: String,
    sure: bool,
    rows: Vec<(usize, usize)>,
}

impl Draft {
    /// 本机读出了文字的各行。启用看图模型时，同一屏里可能还有只留了画面的行。
    fn read(&self) -> impl Iterator<Item = &Entry> {
        self.rows.iter().filter(|r| !r.text.glyphs.is_empty())
    }

    /// 首尾相接、文字也相同的两段在画面上就是同一句，只是中途被背景干扰断开。不能合并时原样退回。
    fn join(&mut self, next: Draft) -> Option<Draft> {
        // 两段各有一行没读出的字时，无从判断是不是同一行，都要留给看图模型。
        if next.start > self.end + 40 || self.blank() && next.blank() {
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
        let dropped = if better {
            std::mem::replace(&mut self.rows, next.rows)
        } else {
            next.rows
        };
        // 没读出的那一行只在其中一段里，不能随着另一行的取舍丢掉。
        let unread = dropped.into_iter().filter(|r| r.text.glyphs.is_empty());
        let count = self.rows.len();
        self.rows.extend(unread);
        if self.rows.len() > count {
            self.rows.sort_by(|a, b| a.mid.total_cmp(&b.mid));
        }
        None
    }

    /// 有没有一行只留了画面，本机没有读出文字。
    fn blank(&self) -> bool {
        self.rows.iter().any(|r| r.text.glyphs.is_empty())
    }

    fn same_text(&self, next: &Self) -> bool {
        self.read()
            .map(|r| r.text.classes())
            .eq(next.read().map(|r| r.text.classes()))
    }

    /// 淡入淡出的几百毫秒里字还很浅，可能单独成段，并且读错个别字。
    fn is_blur_of(&self, clear: &Self) -> bool {
        self.end < self.start + BLUR_MS
            && self.weakest() < LIKELY.min(clear.weakest())
            && self
                .read()
                .all(|row| clear.read().any(|r| r.text.resembles(&row.text)))
    }

    /// 字幕逐字出现时，最先露出的几个字会单独成段。它们在同一行的同一高度，并且原样包含在下一段里。
    fn is_start_of(&self, whole: &Self) -> bool {
        self.end < self.start + BLUR_MS
            && self.read().all(|row| {
                let part = row.text.classes();
                whole.read().any(|r| {
                    let all = r.text.classes();
                    (r.mid - row.mid).abs() < r.height * 0.5
                        && all.len() > part.len()
                        && all.windows(part.len()).any(|w| w == part)
                })
            })
    }

    fn weakest(&self) -> f32 {
        self.read().map(|r| r.text.weakest()).fold(1.0, f32::min)
    }
}

// 歌词在画面里的位置和字高基本固定。别处一闪而过、又读得没有把握的字，多半是背景里的形状。
// 偏在一边的短短一截也一样，停留多久都不算。
fn without_strays(mut drafts: Vec<Draft>) -> Vec<Draft> {
    let spots: Vec<(f32, f32, u64)> = drafts
        .iter()
        .flat_map(|d| d.read().map(|r| (r.mid, r.height, d.end - d.start)))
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
            // 本机没读出来的一行留给看图模型，不在这里判断。
            let astray = row.astray && !row.text.glyphs.is_empty();
            row.text.weakest() >= LIKELY || !astray && (!short || near * 10 >= total)
        });
    }
    drafts.retain(|d| !d.rows.is_empty());
    drafts
}

pub(super) struct Transcript {
    model: Model,
    remote: bool,
    drafts: Vec<Draft>,
    /// 本机没有读出文字的整屏画面，只留给看图模型。
    unread: Vec<Draft>,
    /// 留给看图模型、本机没有读出文字的行数，包括同一屏里另一行已读出的。
    unseen: usize,
    /// 没读出的画面超过上限，后面的没有留下。
    overflow: bool,
    pictures: usize,
    ink: usize,
    bytes: usize,
    pub calls: u32,
}

impl Transcript {
    pub(super) fn open(dir: Option<&Path>, remote: bool) -> Result<Self, String> {
        let dir = dir.ok_or("请先安装中文增强包")?;
        let _lease = pack::verified(dir)?;
        Ok(Self {
            model: Model::load(dir)?,
            remote,
            drafts: Vec::new(),
            unread: Vec::new(),
            unseen: 0,
            overflow: false,
            pictures: 0,
            ink: 0,
            bytes: 0,
            calls: 0,
        })
    }

    /// 读一屏字幕，返回可以先行显示的草稿。没有文字时返回 None。
    pub(super) fn add(&mut self, caption: Caption) -> Result<Option<Verse>, String> {
        let mut rows = Vec::new();
        for row in caption.rows {
            let mut text = match self.known(&row.ink) {
                Some(text) => text,
                None => self.read(&row)?,
            };
            let clear = !text.glyphs.is_empty() && text.confidence() >= MIN_CONFIDENCE;
            let picture = (self.remote && self.pictures < MAX_PICTURES).then_some(row.fused);
            let mut ink = None;
            if clear {
                let size = row.ink.as_raw().len();
                if self.ink + size <= MAX_INK {
                    self.ink += size;
                    ink = Some(row.ink);
                }
                self.bytes += text.glyphs.len() * 4;
            } else if picture.is_some() {
                text = Text::default();
            } else {
                continue;
            }
            rows.push(Entry {
                text,
                ink,
                mid: row.mid,
                height: row.height,
                spaced: row.spaced,
                astray: row.astray,
                picture,
                copied: None,
            });
        }
        // 双语字幕里可能只有一行是本机字表之外的文字，这一行也要留给看图模型。
        let unseen = rows.iter().filter(|r| r.text.glyphs.is_empty()).count();
        let lasting = caption.end - caption.start >= BLUR_MS;
        if lasting && self.unseen + unseen <= MAX_UNREAD {
            self.unseen += unseen;
        } else {
            self.overflow |= lasting;
            rows.retain(|r| !r.text.glyphs.is_empty());
        }
        let kept = rows.iter().filter_map(|r| r.picture.as_ref());
        self.pictures += kept.map(|p| p.as_raw().len()).sum::<usize>();
        if rows.iter().all(|r| r.text.glyphs.is_empty()) {
            if !rows.is_empty() {
                self.unread.push(Draft {
                    start: caption.start,
                    end: caption.end,
                    rows,
                });
            }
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
        // 笔画图几乎是空白时，和哪一句比都像。
        let dark = ink.as_raw().iter().filter(|&&p| p == 0).count();
        if dark * 100 < ink.as_raw().len() {
            return None;
        }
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
            reading::settle_gaps(&mut text, &row.ink, &row.marks, self.model.space(), |c| {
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
            let local = self.spell(row);
            let (text, score) = match &row.copied {
                Some((text, score)) => (text, *score),
                None => (&local, row.text.weakest()),
            };
            if has_letters(text) {
                lines.push(text.clone());
                scores.push(score);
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

    /// 逐字对齐本机和看图模型的读数。本机只读出标点时和没有读出一样，以抄写为准。
    fn align(&self, text: &Text, local: &str, copy: &str, width: u32) -> Vec<Piece> {
        if !has_letters(local) {
            return vec![Piece::Agreed(copy.to_owned())];
        }
        let symbol = |class| self.model.symbol(class).to_owned();
        let knows = |s: &str| self.model.knows(s);
        reading::compare(text, copy, width as f32, symbol, knows, simplified)
    }

    /// 两份读数合成最后的文字，以及对它的把握。
    fn settle(
        &self,
        local: &str,
        ink: Option<&GrayImage>,
        pieces: &[Piece],
        answers: &[Option<bool>],
    ) -> (String, f32) {
        let (merged, score) = reading::write(pieces, answers);
        let merged = match ink {
            Some(ink) => restore_word_gaps(merged, ink),
            None => merged,
        };
        let merged = merged.trim().to_owned();
        if has_letters(local) && !merged.chars().any(|c| self.foreign(c)) {
            (merged, score)
        } else {
            (merged, UNSUPPORTED)
        }
    }

    /// 本机字表里没有的文字，如韩文。
    fn foreign(&self, c: char) -> bool {
        c.is_alphanumeric() && !self.model.knows(c.encode_utf8(&mut [0; 4]))
    }

    /// 把每句字幕的小图交给看图模型照抄。相同的字幕只发一次，没有读成的保留本机结果。
    fn copy(
        &self,
        drafts: &mut Vec<Draft>,
        unread: Vec<Draft>,
        client: &Client,
        progress: impl Fn(usize, usize) + Sync,
    ) -> Report {
        let known = drafts.len();
        // 紧挨着一句已读出的字幕、又停留很短的，是那一句淡入淡出时的残影，不必发送。
        let remnant = |d: &Draft| {
            let beside = |k: &Draft| d.start <= k.end + 40 && k.start <= d.end + 40;
            d.end < d.start + STRAY_MS && drafts.iter().any(beside)
        };
        let unread: Vec<Draft> = unread.into_iter().filter(|d| !remnant(d)).collect();
        drafts.extend(unread);
        let mut groups: Vec<Group> = Vec::new();
        for (i, draft) in drafts.iter().enumerate() {
            for (j, row) in draft.rows.iter().enumerate() {
                if row.picture.is_none() {
                    continue;
                }
                let local = self.spell(row);
                // 读得不清楚的两句可能碰巧读成同样的错字，要分别发送，也不能替清楚的那句作答。
                let sure = i < known && row.text.weakest() >= LIKELY;
                let same = |g: &&mut Group| sure && g.sure && g.local == local;
                match groups.iter_mut().find(same) {
                    Some(group) => group.rows.push((i, j)),
                    None => groups.push(Group {
                        local,
                        sure,
                        rows: vec![(i, j)],
                    }),
                }
            }
        }
        let pictures: Vec<GrayImage> = groups
            .iter()
            .filter_map(|g| drafts[g.rows[0].0].rows[g.rows[0].1].picture.take())
            .collect();
        let (answers, error) = client.read(&pictures, progress);
        let mut read = 0;
        let mut aligned = Vec::new();
        for (g, (group, answer)) in groups.iter().zip(&answers).enumerate() {
            let Some(copy) = answer else { continue };
            // 同一组的本机读数完全相同，按发出去的那一张核对一次即可。
            let (i, j) = group.rows[0];
            let Entry { text, spaced, .. } = &drafts[i].rows[j];
            let copy = &upright::respace(copy.clone(), spaced);
            let blank = text.glyphs.is_empty();
            // 同一屏里另一行已经读出，这一行却读不出：是别的文字才采用，否则多半是背景里的形状。
            if blank && i < known && !copy.chars().any(|c| self.foreign(c)) {
                continue;
            }
            if remote::accepts(copy, &group.local, text.weakest()) {
                let width = pictures[g].width();
                aligned.push((g, self.align(text, &group.local, copy, width)));
                // 空白的、和画面明显不符的答复没有用上，不算读到。
                read += 1;
            } else if copy.is_empty() && text.glyphs.iter().all(|g| g.options[0].1 < LIKELY) {
                // 两边都不认为这里有清楚的字，多半是背景里的形状。
                aligned.push((g, vec![Piece::Agreed(String::new())]));
            }
        }
        let mut questions = Vec::new();
        // 每一处不同对应的问题序号，靠得近的几处共用一个。
        let mut asked: Vec<Vec<Option<usize>>> = Vec::new();
        for (g, pieces) in &aligned {
            let mut numbers = vec![None; pieces.len()];
            for group in reading::doubts(pieces) {
                let Some((options, span)) = reading::excerpts(pieces, &group) else {
                    continue;
                };
                if questions.len() >= MAX_QUESTIONS {
                    break;
                }
                for i in group {
                    numbers[i] = Some(questions.len());
                }
                let picture = &pictures[*g];
                let left = (span.0 as u32).min(picture.width() - 1);
                let right = (span.1.ceil() as u32).clamp(left + 1, picture.width());
                let (width, height) = (right - left, picture.height());
                let image = image::imageops::crop_imm(picture, left, 0, width, height).to_image();
                questions.push(Question { image, options });
            }
            let differ = |(_, piece): &(_, &Piece)| matches!(piece, Piece::Differ(_));
            let places = numbers.into_iter().zip(pieces).filter(differ);
            asked.push(places.map(|(number, _)| number).collect());
        }
        let (picks, unanswered) = client.choose(&questions);
        let unanswered = unanswered.map(|e| format!("个别有分歧的字没能再次核对，{e}"));
        for ((g, pieces), asked) in aligned.iter().zip(&asked) {
            let Group { local, rows, .. } = &groups[*g];
            let answers: Vec<Option<bool>> =
                asked.iter().map(|q| Some(picks[(*q)?]? == 1)).collect();
            let (i, j) = rows[0];
            let ink = drafts[i].rows[j].ink.as_ref();
            let copied = self.settle(local, ink, pieces, &answers);
            for &(i, j) in rows {
                drafts[i].rows[j].copied = Some(copied.clone());
            }
        }
        let finished = error.is_none();
        let crowded = self.overflow || self.pictures >= MAX_PICTURES;
        let crowded = crowded.then(|| "字幕太多，超出的部分没有发送".to_owned());
        let error = error.or(crowded).or(unanswered);
        drafts.sort_by_key(|d| d.start);
        Report {
            name: client.name().into(),
            read,
            total: pictures.len() as u32,
            tokens: client.tokens(),
            finished,
            error,
        }
    }

    /// 全片读完后统一核对：同形字共用证据，再统一繁简。启用看图模型时最后由它照抄一遍。
    pub(super) fn finish(
        mut self,
        client: Option<&Client>,
        progress: impl Fn(usize, usize) + Sync,
    ) -> (Vec<Verse>, Option<Report>) {
        let mut drafts: Vec<Draft> = Vec::new();
        let kept = without_strays(std::mem::take(&mut self.drafts));
        let (kept, blank): (Vec<_>, Vec<_>) =
            kept.into_iter().partition(|d| d.read().next().is_some());
        // 画面里的杂字去掉以后，整屏都没有读出来。
        self.unread.extend(blank);
        for draft in kept {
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
            .filter(|text| !text.glyphs.is_empty())
            .collect();
        reading::settle_script(&mut texts, symbol, simplified, traditional);
        let unread = std::mem::take(&mut self.unread);
        let report = client.map(|client| self.copy(&mut drafts, unread, client, progress));
        let mut verses: Vec<Verse> = Vec::new();
        for verse in drafts.iter().filter_map(|d| self.verse(d)) {
            match verses.last_mut() {
                Some(last) if last.end + 40 >= verse.start && last.lines == verse.lines => {
                    last.end = verse.end;
                }
                _ => verses.push(verse),
            }
        }
        (verses, report)
    }
}

fn has_letters(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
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
                spaced: Vec::new(),
                astray: false,
                picture: None,
                copied: None,
            }],
        }
    }

    #[test]
    fn a_line_left_for_the_vision_model_does_not_change_how_screens_are_joined() {
        let with_unread = |mut draft: Draft| {
            draft.rows.insert(
                0,
                Entry {
                    text: Text::default(),
                    ink: None,
                    mid: 40.0,
                    height: 40.0,
                    spaced: Vec::new(),
                    astray: false,
                    picture: Some(GrayImage::new(8, 8)),
                    copied: None,
                },
            );
            draft
        };
        // 同一句中途断开，只有前一段带着没读出的那一行，仍是一句。
        let mut first = with_unread(draft(1_000, 2_000, 100.0, &[7, 8]));
        assert!(first.join(draft(2_000, 3_000, 100.0, &[7, 8])).is_none());
        assert_eq!((first.end, first.rows.len()), (3_000, 2));
        // 没读出的那一行后来才出现，也要留下，并按上下顺序排在前面。
        let mut late = draft(1_000, 2_000, 100.0, &[7, 8]);
        assert!(late
            .join(with_unread(draft(2_000, 3_000, 100.0, &[7, 8])))
            .is_none());
        assert!(late.rows.len() == 2 && late.rows[0].picture.is_some());
        // 两段各有一行没读出，可能是换了一句，分别留下。
        assert!(late
            .join(with_unread(draft(3_000, 4_000, 100.0, &[7, 8])))
            .is_some());
        assert!(first.join(draft(3_000, 4_000, 100.0, &[7, 9])).is_some());
        assert!(first.weakest() > 0.9);
        let kept = without_strays(vec![first]);
        assert_eq!(kept[0].rows.len(), 2);
        // 同一屏里的杂字去掉以后，没读出的那一行还在。
        let mut sign = with_unread(draft(5_000, 8_000, 100.0, &[7, 8]));
        sign.rows[1].astray = true;
        sign.rows[1].text.glyphs[0].options[0].1 = 0.7;
        let kept = without_strays(vec![sign]);
        assert!(kept[0].rows.len() == 1 && kept[0].rows[0].picture.is_some());
    }

    #[test]
    fn a_short_piece_off_to_one_side_needs_a_confident_reading() {
        let piece = |start: u64, score: f32, astray: bool| {
            let mut draft = draft(start, start + 3_000, 100.0, &[7, 8]);
            draft.rows[0].text.glyphs[0].options[0].1 = score;
            draft.rows[0].astray = astray;
            draft
        };
        let all = [
            piece(0, 0.6, true),
            piece(3_000, 0.9, true),
            piece(6_000, 0.6, false),
        ];
        let kept = without_strays(all.into());
        let starts: Vec<_> = kept.iter().map(|d| d.start).collect();
        assert_eq!(starts, [3_000, 6_000]);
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
