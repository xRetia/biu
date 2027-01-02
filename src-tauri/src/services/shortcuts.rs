use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

use crate::services::storage;

static REGISTERED: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

const DEFAULT_GLOBAL_SHORTCUTS: [(&str, &str, &str); 6] = [
    ("togglePlay", "播放/暂停", "CommandOrControl+Alt+P"),
    ("prev", "上一首", "CommandOrControl+Alt+Left"),
    ("next", "下一首", "CommandOrControl+Alt+Right"),
    ("volumeUp", "音量加", "CommandOrControl+Alt+Up"),
    ("volumeDown", "音量减", "CommandOrControl+Alt+Down"),
    ("toggleMiniMode", "切换mini/完整模式", "CommandOrControl+Alt+M"),
];

pub fn register(app: &AppHandle, id: &str, accelerator: &str) -> bool {
    let accelerator = accelerator.trim();
    if !is_valid_accelerator(accelerator) {
        crate::backend_log!("WARN", "[shortcut] register {} rejected invalid accelerator", id);
        return false;
    }
    unregister(app, id);
    let _ = app.global_shortcut().unregister(accelerator);

    let action_id = String::from(id);
    let result = app
        .global_shortcut()
        .on_shortcut(accelerator, move |app, _shortcut, event| {
            if event.state == ShortcutState::Pressed {
                let _ = app.emit_to("main", "shortcut-command", action_id.clone());
            }
        });

    match result {
        Ok(()) => {
            if let Ok(mut guard) = REGISTERED.lock() {
                guard.push((String::from(id), String::from(accelerator)));
            }
            true
        }
        Err(error) => {
            crate::backend_log!("WARN", "[shortcut] register {} ({}) failed: {:?}", id, accelerator, error);
            false
        }
    }
}

pub fn unregister(app: &AppHandle, id: &str) {
    let matched = match REGISTERED.lock() {
        Ok(mut guard) => {
            let mut accelerator: Option<String> = None;
            let mut index = 0;
            while index < guard.len() {
                if guard[index].0 == id {
                    accelerator = Some(guard.remove(index).1);
                } else {
                    index += 1;
                }
            }
            accelerator
        }
        Err(_) => None,
    };
    if let Some(accelerator) = matched {
        let _ = app.global_shortcut().unregister(accelerator.as_str());
    }
}

/// 使用 tauri-plugin-global-shortcut（内部为 global-hotkey）的实际解析器做校验：
/// 支持单键（如 `F5`、`Space`）与 `CommandOrControl+Alt+Left` 形式的组合，
/// 不支持未知键名、空片段（如末尾 `+`）或修饰键在后的写法。
/// 主键盘加号应写成 `Equal`（配合 Shift），小键盘加号写成 `NumpadAdd`；
/// 解析器没有 `Plus` 键名，`CommandOrControl+Shift++` 也会因空 token 被拒。
fn is_valid_accelerator(accelerator: &str) -> bool {
    if accelerator.is_empty()
        || accelerator.len() > 64
        || accelerator.chars().any(char::is_control)
    {
        return false;
    }
    let trimmed = accelerator.trim();
    if trimmed.is_empty() {
        return false;
    }
    trimmed.parse::<Shortcut>().is_ok()
}

fn release_all(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
    if let Ok(mut guard) = REGISTERED.lock() {
        guard.clear();
    }
}

pub fn unregister_all(app: &AppHandle) {
    release_all(app);
    let mut settings = match storage::get(app, "shortcut-settings") {
        Ok(Some(value)) => value,
        _ => return,
    };
    if let Some(globals) = settings
        .get_mut("globalShortcuts")
        .and_then(|item| item.as_array_mut())
    {
        for item in globals.iter_mut() {
            if let Some(object) = item.as_object_mut() {
                object.insert(String::from("isConflict"), Value::Bool(false));
            }
        }
        let _ = storage::set(app, "shortcut-settings", &settings);
    }
}

pub fn register_all(app: &AppHandle) {
    release_all(app);
    let mut settings = match storage::get(app, "shortcut-settings") {
        Ok(Some(value)) => value,
        _ => Value::Null,
    };
    if settings
        .get("enableGlobalShortcuts")
        .and_then(|item| item.as_bool())
        == Some(false)
    {
        return;
    }
    if !settings.is_object() {
        settings = Value::Object(Default::default());
    }

    let has_globals = settings
        .get("globalShortcuts")
        .and_then(|item| item.as_array())
        .is_some();
    if !has_globals {
        let defaults: Vec<Value> = DEFAULT_GLOBAL_SHORTCUTS
            .iter()
            .map(|(id, name, shortcut)| {
                json!({
                    "id": id,
                    "name": name,
                    "shortcut": shortcut,
                })
            })
            .collect();
        settings["globalShortcuts"] = Value::Array(defaults);
    }

    if let Some(globals) = settings
        .get_mut("globalShortcuts")
        .and_then(|item| item.as_array_mut())
    {
        for item in globals.iter_mut() {
            let id = item
                .get("id")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            let shortcut = item
                .get("shortcut")
                .and_then(|value| value.as_str())
                .unwrap_or("")
                .to_string();
            if id.is_empty() || shortcut.trim().is_empty() {
                continue;
            }
            let success = register(app, &id, &shortcut);
            if let Some(object) = item.as_object_mut() {
                object.insert(String::from("isConflict"), Value::Bool(!success));
            }
        }
    }

    let _ = storage::set(app, "shortcut-settings", &settings);
}

#[cfg(test)]
mod tests {
    use super::is_valid_accelerator;

    #[test]
    fn accelerator_validation_accepts_modifier_combinations() {
        assert!(is_valid_accelerator("CommandOrControl+Alt+P"));
        assert!(is_valid_accelerator("CommandOrControl+Alt+Left"));
        assert!(is_valid_accelerator("CommandOrControl+Shift+;"));
        assert!(is_valid_accelerator("Alt+F5"));
        assert!(is_valid_accelerator("CommandOrControl+Space"));
        assert!(is_valid_accelerator("Alt + A"));
    }

    #[test]
    fn accelerator_validation_accepts_single_keys() {
        assert!(is_valid_accelerator("F5"));
        assert!(is_valid_accelerator("F1"));
        assert!(is_valid_accelerator("F24"));
        assert!(is_valid_accelerator("Space"));
        assert!(is_valid_accelerator("P"));
        assert!(is_valid_accelerator("MediaPlayPause"));
        assert!(is_valid_accelerator(" F5 "));
    }

    #[test]
    fn accelerator_validation_accepts_plus_key_forms() {
        assert!(is_valid_accelerator("CommandOrControl+Shift+Equal"));
        assert!(is_valid_accelerator("CommandOrControl+Shift+="));
        assert!(is_valid_accelerator("Shift+Equal"));
        assert!(is_valid_accelerator("Shift+NumpadAdd"));
    }

    #[test]
    fn accelerator_validation_rejects_invalid_input() {
        assert!(!is_valid_accelerator(""));
        assert!(!is_valid_accelerator("   "));
        assert!(!is_valid_accelerator("CommandOrControl"));
        assert!(!is_valid_accelerator("CommandOrControl+Alt+P+Q"));
        assert!(!is_valid_accelerator("CommandOrControl++P"));
        assert!(!is_valid_accelerator("CommandOrControl+Shift++"));
        assert!(!is_valid_accelerator("CommandOrControl+Shift+Plus"));
        assert!(!is_valid_accelerator("P+Alt"));
        assert!(!is_valid_accelerator("CommandOrControl+Alt+恶意"));
        assert!(!is_valid_accelerator("CommandOrControl+Alt+P\n"));
        assert!(!is_valid_accelerator(&format!("Alt+{}", "A".repeat(80))));
    }
}
