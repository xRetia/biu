use std::collections::HashSet;
use std::sync::OnceLock;

use fontdb::{Database, Style};
use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FontInfo {
    name: String,
    family_name: String,
    post_script_name: String,
    weight: String,
    style: String,
    width: String,
    monospace: bool,
}

const STYLE_NORMAL: u8 = 0;
const STYLE_ITALIC: u8 = 1;
const STYLE_OBLIQUE: u8 = 2;

fn style_code(style: Style) -> u8 {
    match style {
        Style::Normal => STYLE_NORMAL,
        Style::Italic => STYLE_ITALIC,
        Style::Oblique => STYLE_OBLIQUE,
    }
}

fn style_label(code: u8) -> &'static str {
    match code {
        STYLE_ITALIC => "italic",
        STYLE_OBLIQUE => "oblique",
        _ => "normal",
    }
}

/// 系统字体在应用运行期间极少变化，进程内缓存一次全量扫描结果（数百毫秒~秒级）。
static FONT_LIST_CACHE: OnceLock<Vec<FontInfo>> = OnceLock::new();

pub fn get_fonts() -> Vec<FontInfo> {
    FONT_LIST_CACHE.get_or_init(build_font_list).clone()
}

fn build_font_list() -> Vec<FontInfo> {
    let mut database = Database::new();
    database.load_system_fonts();

    let mut seen: HashSet<String> = HashSet::new();
    let mut list: Vec<FontInfo> = Vec::new();

    for face in database.faces() {
        let family_name = face
            .families
            .first()
            .map(|(name, _)| name.trim().to_string())
            .unwrap_or_default();
        if family_name.is_empty() {
            continue;
        }
        let key = family_name.to_lowercase();
        if !seen.insert(key) {
            continue;
        }
        let style = style_code(face.style);
        list.push(FontInfo {
            name: family_name.clone(),
            family_name,
            post_script_name: face.post_script_name.clone(),
            weight: face.weight.0.to_string(),
            style: String::from(style_label(style)),
            width: format!("{:?}", face.stretch).to_lowercase(),
            monospace: face.monospaced,
        });
    }

    list.sort_by_cached_key(|font| font.family_name.to_lowercase());
    list
}
