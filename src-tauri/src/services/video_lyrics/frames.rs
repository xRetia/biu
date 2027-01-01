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

pub(super) struct Sampler {
    region: Region,
    contrast: Contrast,
    dimensions: (u32, u32),
    previous: Vec<u8>,
    current: Vec<u8>,
}

impl Sampler {
    pub(super) fn new(region: Region, contrast: Contrast) -> Result<Self, String> {
        let valid =
            |start: f64, size: f64| start >= 0.0 && size > 0.0 && start + size <= 100.0 + 1e-9;
        if !valid(region.x, region.width) || !valid(region.y, region.height) {
            return Err(BAD_REGION.into());
        }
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
        let (cutoff, expand) = crop.signature(self.contrast, width < 1280, &mut self.current)?;
        // 始终和最近一次送去识别的画面比较，逐帧淡入的字幕也能累计到变化阈值。
        if self.dimensions == (width, height) && same_edges(&self.previous, &self.current) {
            return Ok(None);
        }
        let image = crop.render(width, self.contrast, cutoff, expand)?;
        self.dimensions = (width, height);
        std::mem::swap(&mut self.previous, &mut self.current);
        Ok(Some(image))
    }
}

fn same_edges(previous: &[u8], current: &[u8]) -> bool {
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

struct Crop<'a> {
    data: &'a [u8],
    stride: usize,
    width: usize,
    height: usize,
}

impl<'a> Crop<'a> {
    fn new(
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

    fn signature(
        &self,
        contrast: Contrast,
        upscale: bool,
        out: &mut Vec<u8>,
    ) -> Result<(u8, bool), String> {
        // 固定小图的像素上限。两块缓冲交替使用，不跟随视频时长增长。
        let dx = self.width.div_ceil(640);
        let dy = self.height.div_ceil(192);
        let cols = self.width.div_ceil(dx);
        let rows = self.height.div_ceil(dy);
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
        // 取横、纵方向较强的笔画边缘，忽略背景缓慢明暗变化和微小压缩噪声。
        let floor = cutoff.saturating_sub(EDGE);
        for y in 0..rows {
            for x in 0..cols {
                let i = y * cols + x;
                let right = if x + 1 < cols { out[i + 1] } else { out[i] };
                let below = if y + 1 < rows { out[i + cols] } else { out[i] };
                out[i] = out[i]
                    .saturating_sub(right.min(below).max(floor))
                    .min(2 * EDGE);
            }
        }
        Ok((cutoff, expand))
    }

    fn render(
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
        .min(1000.0 / self.height as f64);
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

    fn resize(&self, width: usize, height: usize) -> Result<GrayImage, String> {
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
