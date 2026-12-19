use std::sync::Mutex;

use serde_json::Value;
use tauri::{AppHandle, Emitter};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use crate::services::storage;

static REGISTERED: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

const DEFAULT_GLOBAL_SHORTCUTS: [(&str, &str); 6] = [
    ("togglePlay", "CommandOrControl+Alt+P"),
    ("prev", "CommandOrControl+Alt+Left"),
    ("next", "CommandOrControl+Alt+Right"),
    ("volumeUp", "CommandOrControl+Alt+Up"),
    ("volumeDown", "CommandOrControl+Alt+Down"),
    ("toggleMiniMode", "CommandOrControl+Alt+M"),
];

pub fn register(app: &AppHandle, id: &str, accelerator: &str) -> bool {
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
            eprintln!("[shortcut] register {} ({}) failed: {:?}", id, accelerator, error);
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

pub fn unregister_all(app: &AppHandle) {
    let _ = app.global_shortcut().unregister_all();
    if let Ok(mut guard) = REGISTERED.lock() {
        guard.clear();
    }
}

fn settings_shortcuts(app: &AppHandle) -> Vec<(String, String)> {
    let value = match storage::get(app, "shortcut-settings") {
        Ok(Some(value)) => value,
        _ => Value::Null,
    };
    let mut result: Vec<(String, String)> = Vec::new();

    if let Some(globals) = value.get("globalShortcuts").and_then(|item| item.as_array()) {
        for item in globals {
            let id = item.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let shortcut = item.get("shortcut").and_then(|v| v.as_str()).unwrap_or("");
            if !id.is_empty() && !shortcut.is_empty() {
                result.push((String::from(id), String::from(shortcut)));
            }
        }
    }

    if result.is_empty() {
        for (id, shortcut) in DEFAULT_GLOBAL_SHORTCUTS {
            result.push((String::from(id), String::from(shortcut)));
        }
    }

    result
}

pub fn register_all(app: &AppHandle) {
    unregister_all(app);
    let value = storage::get(app, "shortcut-settings");
    if let Ok(Some(settings)) = &value {
        if settings
            .get("enableGlobalShortcuts")
            .and_then(|item| item.as_bool())
            == Some(false)
        {
            return;
        }
    }
    for (id, shortcut) in settings_shortcuts(app) {
        register(app, &id, &shortcut);
    }
}
