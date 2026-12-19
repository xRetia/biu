use std::collections::HashSet;

use fontdb::{Database, Style};
use serde::Serialize;

#[derive(Serialize)]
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

pub fn get_fonts() -> Vec<FontInfo> {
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

    list.sort_by(|a, b| a.family_name.to_lowercase().cmp(&b.family_name.to_lowercase()));
    list
}
