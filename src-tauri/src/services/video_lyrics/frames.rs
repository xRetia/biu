//! 直接在解码器借出的亮度平面上比较字幕，只为变化的画面生成一张 OCR 灰度图。

use image::GrayImage;

const BAD_REGION: &str = "请框选字幕所在的区域";
const BAD_FRAME: &str = "视频帧数据损坏或尺寸过大";
const NO_MEMORY: &str = "无法分配字幕图内存，请缩小识别区域";
const EDGE: u8 = 40;
const STRONG_EDGE: u8 = 48;

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq)]
pub(super) struct Region {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Contrast {
    Light,
    Dark,
    Original,
}

// 自动定位仅需要一张灰度缩略图。使用和正式采样相同的步幅检查及双线性取样，
// 保留原亮度以便在同一张图上同时寻找浅字与深字。
pub(super) fn probe_image(
    width: u32,
    height: u32,
    stride: usize,
    y: &[u8],
) -> Result<GrayImage, String> {
    let full = Region {
        x: 0.0,
        y: 0.0,
        width: 100.0,
        height: 100.0,
    };
    let crop = Crop::new(full, width, height, stride, y)?;
    let scale = (1152.0 / width as f64).min(864.0 / height as f64).min(1.5);
    crop.resize(
        (width as f64 * scale).round() as usize,
        (height as f64 * scale).round() as usize,
    )
}

/// 一块画面里各处的底色，每隔 step 个像素记一个。
struct Ground {
    step: usize,
    cols: usize,
    luma: Vec<u8>,
}

impl Ground {
    // 在四周几个字宽的范围内取中间值。笔画只占一小部分，不影响结果。
    fn new(crop: &Crop, video_width: u32) -> Self {
        const REACH: usize = 4;
        let step = (video_width as usize / 144).max(4);
        let centre = |i: usize, size: usize| (i * step + step / 2).min(size - 1);
        let (cols, rows) = (crop.width.div_ceil(step), crop.height.div_ceil(step));
        let mut dots = Vec::with_capacity(cols * rows);
        for y in 0..rows {
            let row = crop.row(centre(y, crop.height));
            dots.extend((0..cols).map(|x| row[centre(x, crop.width)]));
        }
        let mut luma = Vec::with_capacity(cols * rows);
        let mut near = Vec::with_capacity((REACH * 2 + 1).pow(2));
        for y in 0..rows {
            for x in 0..cols {
                near.clear();
                for row in y.saturating_sub(REACH)..(y + REACH + 1).min(rows) {
                    let (from, to) = (x.saturating_sub(REACH), (x + REACH + 1).min(cols));
                    near.extend_from_slice(&dots[row * cols + from..row * cols + to]);
                }
                let middle = near.len() / 2;
                luma.push(*near.select_nth_unstable(middle).1);
            }
        }
        Self { step, cols, luma }
    }

    // 像素落在哪两个取样点之间，以及离后一个有多近，按 256 计。
    fn between(&self, at: usize, count: usize) -> (usize, usize, i32) {
        let at = at.saturating_sub(self.step / 2);
        let first = (at / self.step).min(count - 1);
        let near = if first + 1 < count {
            (at % self.step * 256 / self.step) as i32
        } else {
            0
        };
        (first, (first + 1).min(count - 1), near)
    }
}

/// 把选区沿对角线翻转，原来的上变成左。竖排的一列字因此变成一行，返回新的宽高。
/// 竖排常是画面边上的灰色细字，和底色相差不多，各个镜头的底色又不同。同时减去附近的底色，
/// 输出以中灰为底，字总是明显更深或更浅。
pub(super) fn transpose(
    region: Region,
    width: u32,
    height: u32,
    stride: usize,
    y: &[u8],
    out: &mut Vec<u8>,
) -> Result<(u32, u32), String> {
    let crop = Crop::new(region, width, height, stride, y)?;
    let (w, h) = (crop.width, crop.height);
    if out.len() != w * h {
        out.clear();
        out.try_reserve_exact(w * h).map_err(|_| NO_MEMORY)?;
        out.resize(w * h, 0);
    }
    let ground = Ground::new(&crop, width);
    let rows = ground.luma.len() / ground.cols;
    let across: Vec<_> = (0..w).map(|x| ground.between(x, ground.cols)).collect();
    for line in 0..h {
        let (above, below, down) = ground.between(line, rows);
        let [above, below] = [above, below].map(|y| &ground.luma[y * ground.cols..]);
        for ((x, &p), &(a, b, right)) in crop.row(line).iter().enumerate().zip(&across) {
            let mix = |row: &[u8]| row[a] as i32 * (256 - right) + row[b] as i32 * right;
            let paper = (mix(above) * (256 - down) + mix(below) * down) >> 16;
            out[x * h + line] = (128 + (p as i32 - paper) * 2).clamp(0, 255) as u8;
        }
    }
    Ok((h as u32, w as u32))
}

/// 画面大片和字一样亮时，字与背景只隔着一圈略暗的描边，常规阈值会把两者连成一片。
/// 返回只留下最亮笔画的几个阈值，由宽到严；画面不够亮时返回 None。
pub(super) fn faint_cutoffs(pixels: &[u8], regular: u8) -> Option<[u8; 3]> {
    let mut histogram = [0usize; 256];
    for &p in pixels {
        histogram[p as usize] += 1;
    }
    faint(&histogram, pixels.len(), regular)
}

fn faint(histogram: &[usize; 256], total: usize, regular: u8) -> Option<[u8; 3]> {
    let bright: usize = histogram[regular as usize + 1..].iter().sum();
    if bright * 4 < total {
        return None;
    }
    let mut count = 0;
    let peak = (0..=255u8).rev().find(|&n| {
        count += histogram[n as usize];
        count * 200 >= total
    })?;
    // 纯白的背景往往比白字还亮一点，压缩后笔画内部也有几级起伏。
    let cutoffs = [13, 19, 28].map(|n| peak - peak / n);
    (cutoffs[0] > regular).then_some(cutoffs)
}

/// 一次取样得到的二值化参数。
#[derive(Clone, Copy, Default, Debug)]
pub(super) struct Levels {
    pub cutoff: u8,
    pub expand: bool,
    /// 大片画面和字一样亮时，另需尝试的更严阈值。
    pub faint: Option<[u8; 3]>,
    /// 字周围有强光时，几个字会连成一片。这个阈值只留下最亮的笔画。
    pub strict: Option<u8>,
    /// 笔画很细的字在明亮的画面里达不到平常的阈值，另需尝试的更低阈值。
    pub loose: Option<u8>,
}

pub(super) struct Sampler {
    region: Region,
    contrast: Contrast,
    dimensions: (u32, u32),
    previous: Vec<u8>,
    current: Vec<u8>,
}

impl Region {
    /// 选区用百分比表示，必须完整落在画面内。
    pub(super) fn check(&self) -> Result<(), String> {
        let valid =
            |start: f64, size: f64| start >= 0.0 && size > 0.0 && start + size <= 100.0 + 1e-9;
        if valid(self.x, self.width) && valid(self.y, self.height) {
            Ok(())
        } else {
            Err(BAD_REGION.into())
        }
    }
}

impl Sampler {
    pub(super) fn new(region: Region, contrast: Contrast) -> Result<Self, String> {
        region.check()?;
        Ok(Self {
            region,
            contrast,
            dimensions: (0, 0),
            previous: Vec::new(),
            current: Vec::new(),
        })
    }

    pub(super) fn sample(
        &mut self,
        width: u32,
        height: u32,
        stride: usize,
        y: &[u8],
    ) -> Result<Option<GrayImage>, String> {
        let crop = Crop::new(self.region, width, height, stride, y)?;
        let levels = crop.signature(self.contrast, width < 1280, false, &mut self.current)?;
        // 始终和最近一次送去识别的画面比较，逐帧淡入的字幕也能累计到变化阈值。
        if self.dimensions == (width, height) && same_edges(&self.previous, &self.current) {
            return Ok(None);
        }
        let image = crop.render(width, self.contrast, levels.cutoff, levels.expand)?;
        self.dimensions = (width, height);
        std::mem::swap(&mut self.previous, &mut self.current);
        Ok(Some(image))
    }
}

pub(super) fn same_edges(previous: &[u8], current: &[u8]) -> bool {
    // 还没有可比的画面。
    if previous.len() != current.len() {
        return false;
    }
    let mut old_ink = 0;
    let mut ink = 0;
    let mut changes = 0;
    for (&a, &b) in previous.iter().zip(current) {
        old_ink += usize::from(a > STRONG_EDGE);
        ink += usize::from(b > STRONG_EDGE);
        changes += usize::from(a.abs_diff(b) >= EDGE);
    }
    // 忽略零散噪点。淡入淡出时，即使亮度变化不大，笔画出现或消失仍需重新识别。
    if old_ink <= 4 || ink <= 4 {
        return changes <= 4 && old_ink <= 4 && ink <= 4;
    }
    changes <= (ink / 40).max(4)
}

/// 从亮度平面借出的一块矩形，不复制像素。
#[derive(Clone, Copy)]
pub(super) struct Crop<'a> {
    data: &'a [u8],
    stride: usize,
    pub width: usize,
    pub height: usize,
}

/// 逐帧比较用的稀疏取样网格，像素数有固定上限，不随视频分辨率增长。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Grid {
    pub dx: usize,
    pub dy: usize,
    pub cols: usize,
    pub rows: usize,
}

impl<'a> Crop<'a> {
    pub(super) fn new(
        region: Region,
        width: u32,
        height: u32,
        stride: usize,
        y: &'a [u8],
    ) -> Result<Self, String> {
        if width == 0 || height == 0 || width.max(height) > 8192 || width * height > 16_777_216 {
            return Err(BAD_FRAME.into());
        }
        let (w, h) = (width as usize, height as usize);
        let required = stride
            .checked_mul(h - 1)
            .and_then(|n| n.checked_add(w))
            .ok_or(BAD_FRAME)?;
        if stride < w || required > y.len() {
            return Err(BAD_FRAME.into());
        }
        let pixels = |n: usize, percent: f64| (n as f64 * percent / 100.0).round() as usize;
        let x = pixels(w, region.x);
        let top = pixels(h, region.y);
        let width = pixels(w, region.width).min(w - x);
        let height = pixels(h, region.height).min(h - top);
        if width < 16 || height < 8 {
            return Err(BAD_REGION.into());
        }
        Ok(Self {
            data: &y[top * stride + x..],
            stride,
            width,
            height,
        })
    }

    fn row(&self, y: usize) -> &[u8] {
        &self.data[y * self.stride..][..self.width]
    }

    /// 截取其中一小块。坐标使用当前矩形内的像素。
    pub(super) fn part(&self, left: usize, top: usize, right: usize, bottom: usize) -> Crop<'a> {
        let (right, bottom) = (right.min(self.width), bottom.min(self.height));
        let (left, top) = (left.min(right - 1), top.min(bottom - 1));
        Crop {
            data: &self.data[top * self.stride + left..],
            stride: self.stride,
            width: right - left,
            height: bottom - top,
        }
    }

    pub(super) fn grid(&self) -> Grid {
        let dx = self.width.div_ceil(640);
        let dy = self.height.div_ceil(192);
        Grid {
            dx,
            dy,
            cols: self.width.div_ceil(dx),
            rows: self.height.div_ceil(dy),
        }
    }

    /// 按网格取原始亮度，供逐帧核对笔画是否还在。
    pub(super) fn thumb(&self, out: &mut Vec<u8>) -> Result<(), String> {
        let grid = self.grid();
        out.clear();
        out.try_reserve_exact(grid.cols * grid.rows)
            .map_err(|_| NO_MEMORY)?;
        for y in (0..self.height).step_by(grid.dy) {
            out.extend(self.row(y).iter().step_by(grid.dx));
        }
        Ok(())
    }

    /// 估计字色阈值，同时返回笔画边缘图，供调用方跳过没有变化的画面。
    pub(super) fn signature(
        &self,
        contrast: Contrast,
        upscale: bool,
        fine: bool,
        out: &mut Vec<u8>,
    ) -> Result<Levels, String> {
        // 固定小图的像素上限。两块缓冲交替使用，不跟随视频时长增长。
        let Grid { dx, dy, cols, rows } = self.grid();
        out.clear();
        out.try_reserve_exact(cols * rows).map_err(|_| NO_MEMORY)?;
        let mut histogram = [0usize; 256];
        let invert = if matches!(contrast, Contrast::Dark) {
            255
        } else {
            0
        };
        for y in (0..self.height).step_by(dy) {
            for &p in self.row(y).iter().step_by(dx) {
                let luma = p ^ invert;
                histogram[luma as usize] += 1;
                out.push(luma);
            }
        }
        // 最亮的 0.5% 估计字色。保留逐字高亮的亮度余量，兼容电视和全范围 Y。
        let brightest = |fraction: usize| {
            let mut count = 0;
            (0..=255)
                .rev()
                .find(|&n| {
                    count += histogram[n];
                    count * fraction >= out.len()
                })
                .unwrap_or(0)
        };
        let peak = brightest(200);
        let cutoff = match contrast {
            Contrast::Original => 0,
            _ => {
                let regular = (peak * 82 + 50) / 100;
                let background = brightest(10);
                // 低清小字的逗号尾部和撇号可能只剩半亮的像素。仅在背景明显
                // 比文字暗时用两者的中点分割，避免把复杂画面中的高光当成笔画。
                if upscale && peak >= 190 && background * 3 <= peak {
                    ((peak + background) / 2).max(112) as u8
                } else if upscale {
                    ((peak * 70 + 50) / 100)
                        .max(background + 24)
                        .min(regular)
                        .clamp(152, 210) as u8
                } else {
                    regular.clamp(152, 210) as u8
                }
            }
        };
        // 缺少亮度范围元数据。仅在高光接近电视白且极少像素明显越界时还原显示灰度。
        let expand = matches!(contrast, Contrast::Original)
            && (220..=245).contains(&peak)
            && (histogram[..8].iter().sum::<usize>() + histogram[248..].iter().sum::<usize>())
                * 200
                < out.len();
        let faint = if fine && !matches!(contrast, Contrast::Original) {
            faint(&histogram, out.len(), cutoff)
        } else {
            None
        };
        // 取横、纵方向较强的笔画边缘，忽略背景缓慢明暗变化和微小压缩噪声。
        // 浅色描边与白字的反差只有深色描边的一半，相应放大后再比较。
        let floor = faint.map_or(cutoff, |c| c[0]).saturating_sub(EDGE);
        let gain = if faint.is_some() { 2 } else { 1 };
        for y in 0..rows {
            for x in 0..cols {
                let i = y * cols + x;
                let right = if x + 1 < cols { out[i + 1] } else { out[i] };
                let below = if y + 1 < rows { out[i + cols] } else { out[i] };
                out[i] = out[i]
                    .saturating_sub(right.min(below).max(floor))
                    .saturating_mul(gain)
                    .min(2 * EDGE);
            }
        }
        Ok(Levels {
            cutoff,
            expand,
            faint,
            strict: Some((peak - peak / 17) as u8)
                .filter(|&c| !matches!(contrast, Contrast::Original) && c > cutoff),
            loose: Some((cutoff - cutoff / 5).max(152))
                .filter(|&c| !matches!(contrast, Contrast::Original) && c + 16 <= cutoff),
        })
    }

    pub(super) fn render(
        &self,
        video_width: u32,
        contrast: Contrast,
        cutoff: u8,
        expand: bool,
    ) -> Result<GrayImage, String> {
        // 720p 附近优先使用原像素。高分辨率的局部小选框无须再按整片比例缩小。
        let target = 1536.0 / video_width as f64;
        let scale = if video_width < 1280 {
            target.min(3.0)
        } else {
            target.max(1024.0 / self.width as f64).min(1.0)
        }
        .min(1000.0 / self.height as f64)
        // 竖排的选区转置后可能比画面还宽。
        .min(1536.0 / self.width as f64);
        let width = (self.width as f64 * scale).round() as usize;
        let height = (self.height as f64 * scale).round() as usize;
        let mut image = self.resize(width, height)?;
        if expand {
            for p in image.as_mut() {
                *p = ((p.saturating_sub(16) as u32 * 255 + 109) / 219).min(255) as u8;
            }
        } else if !matches!(contrast, Contrast::Original) {
            for p in image.as_mut() {
                let luma = if matches!(contrast, Contrast::Dark) {
                    255 - *p
                } else {
                    *p
                };
                *p = if luma > cutoff { 0 } else { 255 };
            }
        }
        Ok(image)
    }

    pub(super) fn resize(&self, width: usize, height: usize) -> Result<GrayImage, String> {
        let mut pixels = Vec::new();
        pixels
            .try_reserve_exact(width * height)
            .map_err(|_| NO_MEMORY)?;
        if (width, height) == (self.width, self.height) {
            for y in 0..height {
                pixels.extend_from_slice(self.row(y));
            }
        } else {
            // 双线性重采样直接读原始行，避免为 4K 输入复制整幅裁剪区或创建浮点中间图。
            let mut xs = Vec::new();
            xs.try_reserve_exact(width).map_err(|_| NO_MEMORY)?;
            xs.extend((0..width).map(|x| position(x, self.width, width)));
            for y in 0..height {
                let (top, bottom, fy) = position(y, self.height, height);
                let (a, b) = (self.row(top), self.row(bottom));
                for &(left, right, fx) in &xs {
                    let mix =
                        |line: &[u8]| line[left] as usize * (256 - fx) + line[right] as usize * fx;
                    pixels.push(((mix(a) * (256 - fy) + mix(b) * fy + 32768) >> 16) as u8);
                }
            }
        }
        GrayImage::from_raw(width as u32, height as u32, pixels).ok_or_else(|| BAD_FRAME.into())
    }
}

// 输出像素中心在原图中的左右邻点和 8 位小数权重。
fn position(index: usize, source: usize, target: usize) -> (usize, usize, usize) {
    let fixed = ((2 * index + 1) * source * 128 / target).saturating_sub(128);
    let left = fixed >> 8;
    (left, (left + 1).min(source - 1), fixed & 255)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL: Region = Region {
        x: 0.0,
        y: 0.0,
        width: 100.0,
        height: 100.0,
    };

    #[test]
    fn turning_a_picture_sets_grey_writing_apart_from_any_paper() {
        // 左半是浅色的纸，右半是暗处，两边都有一列只比底色深 30 的细字，中间是渐变。
        let (w, h) = (640usize, 360usize);
        let paper = |x: usize| 220 - (x.clamp(160, 480) - 160) * 150 / 320;
        let ink = |x: usize, y: usize| (x % 320).abs_diff(80) < 2 && y % 12 < 9;
        let picture: Vec<u8> = (0..w * h)
            .map(|i| (i % w, i / w))
            .map(|(x, y)| (paper(x) - 30 * ink(x, y) as usize) as u8)
            .collect();
        let mut out = Vec::new();
        let size = transpose(FULL, w as u32, h as u32, w, &picture, &mut out).unwrap();
        assert_eq!(size, (h as u32, w as u32));
        for (x, y) in (0..w * h).map(|i| (i % w, i / w)) {
            let seen = out[x * h + y];
            if ink(x, y) {
                assert!(seen < 90, "{x},{y} {seen}");
            } else {
                assert!((110..=146).contains(&seen), "{x},{y} {seen}");
            }
        }
    }

    #[test]
    fn rejects_invalid_rectangles_and_planes() {
        for r in [
            Region {
                x: f64::NAN,
                ..FULL
            },
            Region { y: -0.01, ..FULL },
            Region { width: 0.0, ..FULL },
            Region {
                height: 101.0,
                ..FULL
            },
        ] {
            assert!(Sampler::new(r, Contrast::Light).is_err());
        }
        let mut sampler = Sampler::new(FULL, Contrast::Original).unwrap();
        for (w, h, stride) in [
            (15, 8, 16),
            (16, 0, 16),
            (16, 8, 15),
            (16, 9, 16),
            (16, 8, usize::MAX),
            (u32::MAX, u32::MAX, 1),
        ] {
            assert!(sampler.sample(w, h, stride, &[0; 128]).is_err());
        }
    }

    #[test]
    fn respects_crop_padding_and_both_y_ranges() {
        let region = Region {
            x: 50.0,
            y: 50.0,
            width: 50.0,
            height: 50.0,
        };
        for (black, white, middle) in [(0, 255, 126), (16, 235, 128)] {
            let mut data = vec![33; 1296 * 15 + 1280];
            for row in data.chunks_mut(1296).skip(8) {
                row[640..1280].fill(126);
                row[640..660].fill(black);
                row[1260..1280].fill(white);
            }
            let mut sampler = Sampler::new(region, Contrast::Original).unwrap();
            let image = sampler.sample(1280, 16, 1296, &data).unwrap().unwrap();
            assert_eq!(image.dimensions(), (640, 8));
            assert_eq!(image[(0, 0)][0], 0);
            assert_eq!(image[(320, 5)][0], middle);
            assert_eq!(image[(639, 7)][0], 255);
            data[0] = 255;
            assert!(sampler.sample(1280, 16, 1296, &data).unwrap().is_none());
        }
    }

    #[test]
    fn tracks_text_color_changes_and_blank_gaps() {
        for contrast in [Contrast::Light, Contrast::Dark] {
            let mut sampler = Sampler::new(FULL, contrast).unwrap();
            let mut sample = |background, ink| {
                let mut data = [background; 64 * 24];
                for row in data.chunks_mut(64).skip(4).take(16) {
                    row[20..25].fill(ink);
                }
                if matches!(contrast, Contrast::Dark) {
                    data.iter_mut().for_each(|p| *p = 255 - *p);
                }
                sampler.sample(64, 24, 64, &data).unwrap()
            };
            assert!(sample(16, 16).is_some());
            assert!(sample(60, 150).is_none());
            let text = sample(70, 235).unwrap();
            assert_eq!(text[(65, 30)][0], 0);
            assert_eq!(text[(10, 30)][0], 255);
            assert!(sample(115, 203).is_none());
            assert!(sample(80, 80).unwrap().as_raw().iter().all(|&p| p == 255));
            assert!(sample(75, 75).is_none());
            assert!(sample(120, 160).is_some());
            assert!(sample(120, 120).is_some());
            assert!(sample(75, 235).is_some());
        }
    }

    #[test]
    fn a_turned_crop_is_scaled_by_the_whole_picture_not_by_its_own_size() {
        let size = |w: u32, h: u32, full: u32| {
            let pixels = vec![16; (w * h) as usize];
            let all = Region {
                x: 0.0,
                y: 0.0,
                width: 100.0,
                height: 100.0,
            };
            let crop = Crop::new(all, w, h, w as usize, &pixels).unwrap();
            let image = crop.render(full, Contrast::Light, 165, false).unwrap();
            image.dimensions()
        };
        // 1080p 里只框住一列八个字，不能放大到认不出字形的尺寸。
        assert_eq!(size(540, 115, 1920), (540, 115));
        // 竖屏视频的一列可能比画面的宽度还长。
        assert_eq!(size(1843, 120, 1080).0, 1536);
    }

    #[test]
    fn low_resolution_keeps_antialiased_strokes_on_clean_backgrounds() {
        // 低清画面中，逗号尾部或撇号可能只有一个像素，比字干灰很多。
        for contrast in [Contrast::Light, Contrast::Dark] {
            let render = |background| {
                let mut pixels = [background; 80 * 24];
                for row in pixels.chunks_mut(80).skip(4).take(14) {
                    row[14..18].fill(234);
                }
                pixels[18 * 80 + 24] = 146;
                if contrast == Contrast::Dark {
                    pixels.iter_mut().for_each(|p| *p = 255 - *p);
                }
                Sampler::new(FULL, contrast)
                    .unwrap()
                    .sample(80, 24, 80, &pixels)
                    .unwrap()
                    .unwrap()
            };
            let clear = render(16);
            assert_eq!(clear[(73, 55)][0], 0);
            assert_eq!(clear[(70, 55)][0], 255);
            // 复杂或明亮背景沿用较高阈值，不把背景亮点也并入文字。
            assert_eq!(render(136)[(73, 55)][0], 255);
        }
    }

    #[test]
    fn bounds_probe_images_and_preserves_both_text_colors() {
        let mut frame = vec![180; 1284 * 720];
        for row in frame.as_chunks_mut::<1284>().0 {
            row[640..1280].fill(25);
            row[1280..].fill(255);
        }
        let probe = probe_image(1280, 720, 1284, &frame).unwrap();
        assert_eq!(probe.dimensions(), (1152, 648));
        assert_eq!(probe[(0, 0)][0], 180);
        assert_eq!(probe[(1151, 647)][0], 25);
        assert!(probe_image(1280, 720, 1284, &frame[..2048]).is_err());
    }

    #[test]
    fn scales_down_large_frames_and_invalidates_cache_on_resize() {
        let mut sampler = Sampler::new(FULL, Contrast::Original).unwrap();
        let data = vec![123; 3840 * 2160];
        let image = sampler.sample(3840, 2160, 3840, &data).unwrap().unwrap();
        assert_eq!(image.dimensions(), (1536, 864));
        assert_eq!(image[(1535, 863)][0], 123);
        assert!(sampler.previous.len() <= 640 * 192);
        assert!(sampler.sample(1920, 1080, 1920, &data).unwrap().is_some());
    }
}
