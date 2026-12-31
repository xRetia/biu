use windows::core::Result as WinResult;
use windows::Globalization::Language;
use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
use windows::Media::Ocr::OcrEngine;
use windows::Storage::Streams::DataWriter;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

fn normalize_line(text: &str) -> String {
    // 中文引擎会在字间插空格。去掉这些空格，同时保留英文词间空格与原标点。
    fn cjk(c: char) -> bool {
        matches!(c as u32, 0x3000..=0x30ff | 0x3400..=0x9fff | 0xf900..=0xfaff
            | 0xff01..=0xff60 | 0x20000..=0x323af)
    }
    let mut line = String::with_capacity(text.len());
    for word in text.split_whitespace() {
        if let (Some(left), Some(right)) = (line.chars().next_back(), word.chars().next()) {
            if !cjk(left)
                && !cjk(right)
                && !"(‘’'“[{-".contains(left)
                && !".,!?;:’'”)]}-".contains(right)
            {
                line.push(' ');
            }
        }
        line.push_str(word);
    }
    line
}

struct Apartment;

impl Drop for Apartment {
    fn drop(&mut self) {
        // 仅在 RoInitialize 成功后构造，始终在同一阻塞线程上释放。
        unsafe { RoUninitialize() }
    }
}

fn create_engine() -> Result<OcrEngine, String> {
    const UNAVAILABLE: &str = "无法启动 Windows 本地文字识别";
    let languages = OcrEngine::AvailableRecognizerLanguages().map_err(|_| UNAVAILABLE)?;
    if languages.Size().map_err(|_| UNAVAILABLE)? == 0 {
        return Err("请在 Windows 语言设置中安装文字识别（OCR）语言包".into());
    }
    // 优先简体中文，未安装时依次使用系统首选语言和已安装的第一个识别语言。
    Language::CreateLanguage(&"zh-Hans-CN".into())
        .and_then(|language| OcrEngine::TryCreateFromLanguage(&language))
        .or_else(|_| OcrEngine::TryCreateFromUserProfileLanguages())
        .or_else(|_| OcrEngine::TryCreateFromLanguage(&languages.GetAt(0)?))
        .map_err(|_| UNAVAILABLE.into())
}

// WinRT 及识别器只在临时进程中初始化一次，退出分析时先释放引擎，再释放 MTA。
pub(super) struct Recognizer {
    engine: OcrEngine,
    max: u32,
    _apartment: Apartment,
}

impl Recognizer {
    pub(super) fn new() -> Result<Self, String> {
        // 每次初始化成功均由同一线程上的 Apartment 对应释放。
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| "无法初始化 Windows 运行时")?;
        let apartment = Apartment;
        let engine = create_engine()?;
        let max = OcrEngine::MaxImageDimension()
            .map_err(|_| "系统识别不可用，请改用视频字幕或导入歌词文件")?;
        Ok(Self {
            engine,
            max,
            _apartment: apartment,
        })
    }
    pub(super) fn read(&self, image: &image::GrayImage) -> Result<Vec<String>, String> {
        if image.width().max(image.height()) > self.max {
            return Err("请缩小字幕选框".into());
        }
        self.recognize(image)
            .map_err(|_| "Windows 字幕识别失败，可改用视频字幕或导入歌词文件".into())
    }
    fn recognize(&self, image: &image::GrayImage) -> WinResult<Vec<String>> {
        let (width, height) = image.dimensions();
        let writer = DataWriter::new()?;
        writer.WriteBytes(image.as_raw())?;
        let bitmap = SoftwareBitmap::CreateCopyFromBuffer(
            &writer.DetachBuffer()?,
            BitmapPixelFormat::Gray8,
            width as i32,
            height as i32,
        )?;
        let result = self.engine.RecognizeAsync(&bitmap)?.join()?;
        let mut rows = Vec::new();
        for line in result.Lines()? {
            let text = normalize_line(&line.Text()?.to_string_lossy());
            if text.is_empty() {
                continue;
            }
            let mut top = height;
            let mut left = width;
            for word in line.Words()? {
                let rect = word.BoundingRect()?;
                top = top.min(rect.Y as u32);
                left = left.min(rect.X as u32);
            }
            if left < width && top < height {
                rows.push((top, left, text));
            }
        }
        rows.sort_by_key(|r| (r.0, r.1));
        Ok(rows.into_iter().map(|r| r.2).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::normalize_line;
    #[test]
    fn reads_cjk_without_artificial_spaces() {
        assert_eq!(normalize_line(" 你 好 ， 世 界 ！ "), "你好，世界！");
        assert_eq!(
            normalize_line("测 试 Hello world 结 束"),
            "测试Hello world结束"
        );
        assert_eq!(
            normalize_line("Don ' t stop , please !"),
            "Don't stop, please!"
        );
        assert_eq!(normalize_line(" \t "), "");
    }
}
