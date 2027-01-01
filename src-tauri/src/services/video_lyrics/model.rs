//! 可选的本地单行识别。只接收上层已校验的官方模型目录，使用系统 WinML CPU 会话。

use std::io::Read;
use std::marker::PhantomData;
use std::path::Path;
use std::rc::Rc;
use windows::core::{interface, IUnknown, IUnknown_Vtbl, Interface, HRESULT, HSTRING};
use windows::Win32::System::WinRT::{
    IMemoryBufferByteAccess, RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED,
};
use windows::AI::MachineLearning::{
    LearningModel, LearningModelBinding, LearningModelDevice, LearningModelDeviceKind,
    LearningModelSession, LearningModelSessionOptions, TensorFeatureDescriptor, TensorFloat,
};

use super::reading::Reading;

const HEIGHT: u32 = 48;
const MAX_WIDTH: u32 = 3200;
const THREADS: u32 = 1;
const CLASSES: usize = 18_710; // PP-OCRv6_small_rec 的 18,708 个字表项、CTC blank 和空格。
const BAD_MODEL: &str = "字幕模型或字表不匹配，请重新安装增强包";
const UNAVAILABLE: &str = "系统 WinML 无法加载字幕模型，请使用系统文字识别";
const FAILED: &str = "本地字幕模型推理失败";

// SDK 的 windows.ai.machinelearning.native.idl 中这两个 IUnknown 扩展未投影到 windows 0.62。
#[interface("c71e953f-37b4-4564-8658-d8396866db0d")]
unsafe trait ILearningModelSessionOptionsNative: IUnknown {
    fn set_intra_op_num_threads_override(&self, threads: u32) -> HRESULT;
}

#[interface("5da37a26-0526-414b-91e4-2a0fa3ddba40")]
unsafe trait ILearningModelSessionOptionsNative1: IUnknown {
    fn set_intra_op_thread_spinning(&self, allow: u8) -> HRESULT;
}

fn cpu_session(model: &LearningModel) -> windows::core::Result<LearningModelSession> {
    let device = LearningModelDevice::Create(LearningModelDeviceKind::Cpu)?;
    let options = LearningModelSessionOptions::new()?;
    // 每个进程只执行一个任务。创建会话后可释放源模型，避免两份权重常驻。
    let _ = options.SetCloseModelOnSessionCreation(true);
    // SAFETY: 两个接口均通过 QueryInterface 获取，旧系统不支持时保留系统默认值。
    unsafe {
        if let Ok(native) = options.cast::<ILearningModelSessionOptionsNative>() {
            native.set_intra_op_num_threads_override(THREADS).ok()?;
        }
        if let Ok(native) = options.cast::<ILearningModelSessionOptionsNative1>() {
            native.set_intra_op_thread_spinning(0).ok()?;
        }
    }
    LearningModelSession::CreateFromModelOnDeviceWithSessionOptions(model, &device, &options)
}

// 和系统 OCR 共用 MTA。确保在创建线程上、所有 WinRT 对象释放后再注销。
struct Apartment(PhantomData<Rc<()>>);

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() }
    }
}

pub(super) struct Model {
    session: LearningModelSession,
    input: HSTRING,
    output: HSTRING,
    dictionary: Vec<String>,
    _apartment: Apartment,
}

impl Model {
    pub(super) fn load(dir: &Path) -> Result<Self, String> {
        let mut config = String::new();
        std::fs::File::open(dir.join("inference.yml"))
            .map_err(|_| BAD_MODEL)?
            .take(256 * 1024)
            .read_to_string(&mut config)
            .map_err(|_| BAD_MODEL)?;
        let dictionary = dictionary(&config)?;
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| UNAVAILABLE)?;
        let apartment = Apartment(PhantomData);
        let path = HSTRING::from(dir.join("inference.onnx").as_os_str());
        let model = LearningModel::LoadFromFilePath(&path).map_err(|_| UNAVAILABLE)?;
        let input = model
            .InputFeatures()
            .and_then(|v| v.GetAt(0))
            .and_then(|f| f.Name())
            .map_err(|_| BAD_MODEL)?;
        let output = model
            .OutputFeatures()
            .and_then(|v| v.GetAt(0))
            .map_err(|_| BAD_MODEL)?;
        let classes = output
            .cast::<TensorFeatureDescriptor>()
            .and_then(|f| f.Shape())
            .and_then(|s| s.GetAt(2))
            .map_err(|_| BAD_MODEL)?;
        if classes != dictionary.len() as i64 {
            return Err(BAD_MODEL.into());
        }
        let output = output.Name().map_err(|_| BAD_MODEL)?;
        let session = cpu_session(&model).map_err(|_| UNAVAILABLE)?;
        Ok(Self {
            session,
            input,
            output,
            dictionary,
            _apartment: apartment,
        })
    }

    /// 字表中的符号。0 是 CTC 的空白。
    pub(super) fn symbol(&self, class: u16) -> &str {
        self.dictionary
            .get(class as usize)
            .map_or("", String::as_str)
    }

    /// 字表里有没有这个字。
    pub(super) fn knows(&self, symbol: &str) -> bool {
        self.dictionary.iter().any(|s| s == symbol)
    }

    /// 字表最后一项是空格。
    pub(super) fn space(&self) -> u16 {
        (self.dictionary.len() - 1) as u16
    }

    /// 识别一行，保留每一步的主要候选供多份画面证据合并。squeeze 为横向缩放比例。
    pub(super) fn recognize(
        &self,
        image: &image::GrayImage,
        squeeze: f32,
    ) -> Result<Option<Reading>, String> {
        let Some((scaled, width, data)) = preprocess(image, squeeze)? else {
            return Ok(None);
        };
        let input = TensorFloat::CreateFromShapeArrayAndDataArray(
            &[1, 3, i64::from(HEIGHT), i64::from(width)],
            &data,
        )
        .map_err(|_| FAILED)?;
        let bindings =
            LearningModelBinding::CreateFromSession(&self.session).map_err(|_| FAILED)?;
        bindings.Bind(&self.input, &input).map_err(|_| FAILED)?;
        let result = self
            .session
            .Evaluate(&bindings, &HSTRING::new())
            .map_err(|_| FAILED)?;
        if !result.Succeeded().map_err(|_| FAILED)? {
            return Err(FAILED.into());
        }
        let tensor = result
            .Outputs()
            .and_then(|outputs| outputs.Lookup(&self.output))
            .and_then(|value| value.cast::<TensorFloat>())
            .map_err(|_| FAILED)?;
        let mut shape = [0; 3];
        if tensor
            .Shape()
            .and_then(|s| s.GetMany(0, &mut shape))
            .map_err(|_| FAILED)?
            != 3
        {
            return Err(BAD_MODEL.into());
        }
        let [1, steps, classes] = shape else {
            return Err(BAD_MODEL.into());
        };
        if classes != self.dictionary.len() as i64
            || !(1..=i64::from(MAX_WIDTH / 8)).contains(&steps)
        {
            return Err(BAD_MODEL.into());
        }
        // 借用 CPU 输出，避免把每行最多 400×18,710 个分数复制到 IVectorView 和 Vec。
        let len = steps as usize * self.dictionary.len();
        let reference = tensor.CreateReference().map_err(|_| FAILED)?;
        let access = reference
            .cast::<IMemoryBufferByteAccess>()
            .map_err(|_| FAILED)?;
        let (mut ptr, mut capacity) = (std::ptr::null_mut(), 0);
        unsafe { access.GetBuffer(&mut ptr, &mut capacity) }.map_err(|_| FAILED)?;
        let ptr = ptr.cast::<f32>();
        if ptr.is_null()
            || !ptr.is_aligned()
            || (capacity as usize) < len * std::mem::size_of::<f32>()
        {
            return Err(FAILED.into());
        }
        // SAFETY: 同步推理已经结束，TensorFloat 的形状、对齐和缓冲区长度已核验。
        // 引用仅供本次解码读取，持有 tensor 和 reference 直到解码结束。
        let scores = unsafe { std::slice::from_raw_parts(ptr, len) };
        // 网络横向下采样 8 倍，据此把每一步对应回裁图中的横坐标。
        let pitch = 8.0 * image.width() as f32 / scaled as f32;
        Ok(Some(decode(scores, self.dictionary.len(), pitch)))
    }
}

// 只解析上述官方配置的 character_dict 标量列表。保留原样的空白和 YAML 引号转义。
fn dictionary(config: &str) -> Result<Vec<String>, String> {
    let mut entries = Vec::with_capacity(CLASSES);
    entries.push(String::new());
    let lines = config
        .lines()
        .skip_while(|&s| s != "  character_dict:")
        .skip(1);
    for line in lines {
        let token = line.strip_prefix("  - ").ok_or(BAD_MODEL)?;
        let symbol = if let Some(quoted) = token.strip_prefix('\'') {
            quoted
                .strip_suffix('\'')
                .ok_or(BAD_MODEL)?
                .replace("''", "'")
        } else {
            token.to_owned()
        };
        if symbol.is_empty() || symbol.len() > 16 {
            return Err(BAD_MODEL.into());
        }
        entries.push(symbol);
    }
    entries.push(" ".to_owned());
    if entries.len() != CLASSES {
        return Err(BAD_MODEL.into());
    }
    Ok(entries)
}

type Tensor = (u32, u32, Vec<f32>);

fn preprocess(image: &image::GrayImage, squeeze: f32) -> Result<Option<Tensor>, String> {
    let (w, h) = image.dimensions();
    if w == 0 || h == 0 || w.max(h) > 8192 || w * h > 16_777_216 {
        return Err("待识别的字幕行尺寸无效".into());
    }
    // 纯色行没有文字；部分模型在这种输入上仍会输出孤立的标点。
    if image.as_raw().iter().all(|v| *v == image.as_raw()[0]) {
        return Ok(None);
    }
    // RecResizeImg：按比例缩放，右侧补归一化后的零，灰度复制成三个 BGR 平面。
    let scaled = ((w * HEIGHT).div_ceil(h) as f32 * squeeze) as u32;
    let scaled = scaled.clamp(1, MAX_WIDTH);
    let width = scaled.max(320).next_multiple_of(8);
    let resized =
        image::imageops::resize(image, scaled, HEIGHT, image::imageops::FilterType::Triangle);
    let plane = (width * HEIGHT) as usize;
    let mut data = Vec::with_capacity(3 * plane);
    data.resize(plane, 0.0);
    for (row, dst) in resized
        .as_raw()
        .chunks_exact(scaled as usize)
        .zip(data.chunks_exact_mut(width as usize))
    {
        for (&value, pixel) in row.iter().zip(dst) {
            *pixel = f32::from(value) / 127.5 - 1.0;
        }
    }
    data.extend_from_within(..plane);
    data.extend_from_within(..plane);
    Ok(Some((scaled, width, data)))
}

// 每一步只留下概率靠前的几个候选。整张分数表每行约 6 MB，不能随证据一起保存。
fn decode(scores: &[f32], classes: usize, pitch: f32) -> Reading {
    let steps = scores
        .chunks_exact(classes)
        .map(|row| {
            let mut top: Vec<(u16, f32)> = Vec::new();
            for (i, &p) in row.iter().enumerate() {
                if p >= 0.002 {
                    top.push((i as u16, p));
                }
            }
            top.sort_unstable_by(|a, b| b.1.total_cmp(&a.1));
            top.into_iter().take(10).collect()
        })
        .collect();
    Reading { steps, pitch }
}

// 紧凑的英文短句中，CTC 有时吞掉 ! 或 ? 后的空格。只有字形逐一对应、
// 标点右侧留白至少是左侧的两倍并且达到词间距时，才按画面补空格。
pub(super) fn restore_word_gaps(text: String, image: &image::GrayImage) -> String {
    let bytes = text.as_bytes();
    if !text.is_ascii()
        || !bytes
            .windows(2)
            .any(|w| matches!(w[0], b'!' | b'?') && w[1].is_ascii_alphabetic())
    {
        return text;
    }
    let mut columns = vec![false; image.width() as usize];
    for row in image.as_raw().chunks_exact(columns.len()) {
        for (ink, &pixel) in columns.iter_mut().zip(row) {
            *ink |= pixel < 128;
        }
    }
    let mut gaps = Vec::new();
    let mut end = 0;
    for (x, ink) in columns.into_iter().enumerate() {
        if ink {
            if end > 0 && x > end {
                gaps.push(x - end);
            }
            end = x + 1;
        }
    }
    // 连笔、断笔时不能可靠地把像素间隔对应到识别出的字符。
    if gaps.len() + 1 != bytes.iter().filter(|c| !c.is_ascii_whitespace()).count() {
        return text;
    }
    let mut out = String::with_capacity(text.len());
    let mut glyph = 0;
    for (i, &byte) in bytes.iter().enumerate() {
        if !byte.is_ascii_whitespace() {
            if glyph >= 2
                && byte.is_ascii_alphabetic()
                && matches!(bytes[i - 1], b'!' | b'?')
                && gaps[glyph - 1] * 3 >= image.height() as usize
                && gaps[glyph - 1] >= 2 * gaps[glyph - 2]
            {
                out.push(' ');
            }
            glyph += 1;
        }
        out.push(char::from(byte));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::super::reading::combine;
    use super::*;
    use image::{GrayImage, Luma};

    #[test]
    fn restores_only_visually_separated_words_after_punctuation() {
        let mut row = GrayImage::from_pixel(86, 30, Luma([255]));
        // 五个独立字形，左右有边距。两个标点后都有明显的词间距。
        for x in [5, 14, 30, 39, 55] {
            for y in 4..26 {
                for col in x..x + 4 {
                    row[(col, y)] = Luma([0]);
                }
            }
        }
        let read = |text: &str| restore_word_gaps(text.into(), &row);
        assert_eq!(read("A!B?C"), "A! B? C");
        assert_eq!(read("A! B?C"), "A! B? C");
        assert_eq!(read("A! B? C"), "A! B? C");
        assert_eq!(read("A.B.C"), "A.B.C");
        assert_eq!(read("甲!乙?丙"), "甲!乙?丙");
        assert_eq!(read("A!BC"), "A!BC");
        // 间距太小或仅有普通字距，不按英文标点规则强行插入空格。
        assert_eq!(read("AB!CD"), "AB!CD");
        row[(24, 12)] = Luma([0]);
        assert_eq!(restore_word_gaps("A!B?C".into(), &row), "A!B?C");
    }

    #[test]
    fn ctc_keeps_repeats_separated_by_blank_and_averages_emissions() {
        let rows = [
            [0.1, 0.8, 0.1],
            [0.0, 1.0, 0.0],
            [1.0, 0.0, 0.0],
            [0.1, 0.9, 0.0],
            [0.3, 0.0, 0.7],
        ];
        let text = combine(&[decode(rows.as_flattened(), 3, 8.0)]);
        assert_eq!(text.classes(), [1, 1, 2]);
        // 每个字取最清楚的一步。
        assert!((text.confidence() - (1.0 + 0.9 + 0.7) / 3.0).abs() < 1e-6);
        let blank = combine(&[decode(&[1.0, 0.0, 0.0], 3, 8.0)]);
        assert!(blank.classes().is_empty());
        assert_eq!(blank.confidence(), 0.0);
    }

    #[test]
    fn dictionary_reserves_blank_and_space_and_unquotes_symbols() {
        let mut cfg = String::from("PostProcess:\n  character_dict:\n  - '!'\n  - ''''\n  - 　\n");
        assert!(dictionary(&cfg).is_err());
        cfg.push_str(&"  - 天\n".repeat(CLASSES - 5));
        let symbols = dictionary(&cfg).unwrap();
        assert_eq!(symbols[..4], ["", "!", "'", "　"]);
        assert_eq!(symbols.last().unwrap(), " ");
    }

    #[test]
    fn preprocesses_gray_as_normalized_bgr_with_right_padding() {
        let image = GrayImage::from_fn(2, HEIGHT, |x, _| Luma([if x == 0 { 0 } else { 255 }]));
        let (scaled, width, data) = preprocess(&image, 1.0).unwrap().unwrap();
        assert_eq!((scaled, width), (2, 320));
        assert_eq!(data.len(), 3 * (width * HEIGHT) as usize);
        for row in data.chunks_exact(width as usize) {
            assert_eq!(row[..2], [-1.0, 1.0]);
            assert!(row[2..].iter().all(|&v| v == 0.0));
        }
        assert!(preprocess(&GrayImage::new(0, 1), 1.0).is_err());
        assert!(preprocess(&GrayImage::new(8193, 1), 1.0).is_err());
        assert!(
            preprocess(&GrayImage::from_pixel(320, 48, Luma([255])), 1.0)
                .unwrap()
                .is_none()
        );
    }
}
