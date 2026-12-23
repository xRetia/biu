//! Windows 音量合成器显示名称。
//!
//! WebView2 在独立的 `msedgewebview2.exe` 子进程里输出音频，音量合成器默认把它显示成
//! 「Microsoft Edge WebView2」并使用 Edge 图标（MicrosoftEdge/WebView2Feedback#2236）。
//! 这里监听每个输出设备上的音频会话，把属于本应用 WebView2 子进程的会话改成产品名并设置应用图标。
//!
//! 移植自 Drapondur/ChangeVolumeMixerForWebView（MIT License，Copyright (c) 2023 Drapondur），
//! 额外跟踪全部输出设备的插拔并只处理本应用的 WebView2 子进程。
#![cfg(windows)]
// `#[implement]` 宏生成的代码会触发这些 lint。
#![allow(clippy::inline_always, clippy::ref_as_ptr)]

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::mpsc::{self, Sender};

use tauri::AppHandle;
use windows::Win32::Foundation::{CloseHandle, PROPERTYKEY, S_OK};
use windows::Win32::Media::Audio::{
    DEVICE_STATE, DEVICE_STATE_ACTIVE, EDataFlow, ERole, IAudioSessionControl,
    IAudioSessionControl2, IAudioSessionManager2, IAudioSessionNotification,
    IAudioSessionNotification_Impl, IMMDevice, IMMDeviceEnumerator, IMMEndpoint,
    IMMNotificationClient, IMMNotificationClient_Impl, MMDeviceEnumerator, eRender,
};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::core::{HSTRING, Interface, PCWSTR, Ref, Result, implement};

struct Label {
    name: HSTRING,
    icon: HSTRING,
}

enum DeviceChange {
    Active(String),
    Gone(String),
}

/// 启动后台线程，应用存活期间持续为 Biu 的音频会话设置名称与图标。
pub fn start(app: &AppHandle) {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let label = Arc::new(Label {
        name: app.config().product_name.as_deref().unwrap_or("Biu").into(),
        // tauri-build 用资源 ID 32512 嵌入应用图标；按 ID（而不是索引）引用，
        // EarTrumpet 等第三方音量工具也能读到图标。
        icon: format!("{},-32512", exe.display()).into(),
    });
    let spawned = std::thread::Builder::new()
        .name("win-mixer".into())
        .spawn(move || {
            if let Err(error) = watch_devices(&label) {
                crate::backend_log!("WARN", "[win-mixer] 监听音频会话失败: {error}");
            }
        });
    if let Err(error) = spawned {
        crate::backend_log!("WARN", "[win-mixer] 启动音频会话监听线程失败: {error}");
    }
}

fn watch_devices(label: &Arc<Label>) -> Result<()> {
    // 会话通知只会投递到多线程套间（MTA）。
    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok()? };
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };

    let (changes, received) = mpsc::channel();
    let device_events: IMMNotificationClient = DeviceEvents { changes }.into();
    unsafe { enumerator.RegisterEndpointNotificationCallback(&device_events)? };
    let session_events: IAudioSessionNotification = SessionEvents {
        label: label.clone(),
    }
    .into();

    // 设备移除前要能注销通知，所以留住每个设备的 session manager。
    let mut watched: HashMap<String, IAudioSessionManager2> = HashMap::new();
    let active = unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
    for index in 0..unsafe { active.GetCount()? } {
        let device = unsafe { active.Item(index)? };
        let _ = watch_device(&device, &session_events, label, &mut watched);
    }

    for change in received {
        match change {
            DeviceChange::Active(id) => {
                let Ok(device) = (unsafe { enumerator.GetDevice(&HSTRING::from(id)) }) else {
                    continue;
                };
                let _ = watch_device(&device, &session_events, label, &mut watched);
            }
            DeviceChange::Gone(id) => {
                if let Some(manager) = watched.remove(&id) {
                    let _ = unsafe { manager.UnregisterSessionNotification(&session_events) };
                }
            }
        }
    }
    Ok(())
}

fn watch_device(
    device: &IMMDevice,
    session_events: &IAudioSessionNotification,
    label: &Label,
    watched: &mut HashMap<String, IAudioSessionManager2>,
) -> Result<()> {
    let id = unsafe {
        let raw = device.GetId()?;
        let id = raw.to_string();
        CoTaskMemFree(Some(raw.0 as *const _));
        id?
    };
    if watched.contains_key(&id)
        || unsafe { device.cast::<IMMEndpoint>()?.GetDataFlow()? } != eRender
        || unsafe { device.GetState()? } != DEVICE_STATE_ACTIVE
    {
        return Ok(());
    }

    let manager: IAudioSessionManager2 = unsafe { device.Activate(CLSCTX_ALL, None)? };
    unsafe { manager.RegisterSessionNotification(session_events)? };
    // 必须先枚举一次已有会话，之后的新会话通知才会开始投递。
    let sessions = unsafe { manager.GetSessionEnumerator()? };
    for index in 0..unsafe { sessions.GetCount()? } {
        let _ = label_if_ours(&unsafe { sessions.GetSession(index)? }, label);
    }
    watched.insert(id, manager);
    Ok(())
}

fn label_if_ours(session: &IAudioSessionControl, label: &Label) -> Result<()> {
    let session: IAudioSessionControl2 = session.cast()?;
    if unsafe { session.IsSystemSoundsSession() } == S_OK {
        return Ok(());
    }
    if !descends_from_app(unsafe { session.GetProcessId()? }) {
        return Ok(());
    }
    unsafe {
        session.SetDisplayName(&label.name, std::ptr::null())?;
        session.SetIconPath(&label.icon, std::ptr::null())
    }
}

fn descends_from_app(pid: u32) -> bool {
    let parents = webview_parent_pids();
    let app = std::process::id();
    let mut current = pid;
    // 限制层数，防止 PID 复用造成环。
    for _ in 0..16 {
        match parents.get(&current) {
            Some(&parent) if parent == app => return true,
            Some(&parent) if parent != 0 => current = parent,
            _ => return false,
        }
    }
    false
}

/// 只认 WebView2 的进程：本应用打开外部链接时启动的浏览器也是本应用的子进程，不能一起改名。
fn webview_parent_pids() -> HashMap<u32, u32> {
    let mut parents = HashMap::new();
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return parents;
    };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = unsafe { Process32FirstW(snapshot, &mut entry) };
    while found.is_ok() {
        if is_webview(&entry.szExeFile) {
            parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
        }
        found = unsafe { Process32NextW(snapshot, &mut entry) };
    }
    let _ = unsafe { CloseHandle(snapshot) };
    parents
}

fn is_webview(exe: &[u16]) -> bool {
    let len = exe.iter().position(|&unit| unit == 0).unwrap_or(exe.len());
    String::from_utf16_lossy(&exe[..len]).eq_ignore_ascii_case("msedgewebview2.exe")
}

#[implement(IAudioSessionNotification)]
struct SessionEvents {
    label: Arc<Label>,
}

impl IAudioSessionNotification_Impl for SessionEvents_Impl {
    fn OnSessionCreated(&self, session: Ref<IAudioSessionControl>) -> Result<()> {
        if let Some(session) = session.as_ref() {
            let _ = label_if_ours(session, &self.label);
        }
        Ok(())
    }
}

#[implement(IMMNotificationClient)]
struct DeviceEvents {
    changes: Sender<DeviceChange>,
}

impl DeviceEvents_Impl {
    fn send(&self, id: PCWSTR, active: bool) {
        let Ok(id) = (unsafe { id.to_string() }) else {
            return;
        };
        let _ = self.changes.send(if active {
            DeviceChange::Active(id)
        } else {
            DeviceChange::Gone(id)
        });
    }
}

impl IMMNotificationClient_Impl for DeviceEvents_Impl {
    fn OnDeviceStateChanged(&self, id: &PCWSTR, state: DEVICE_STATE) -> Result<()> {
        self.send(*id, state == DEVICE_STATE_ACTIVE);
        Ok(())
    }

    fn OnDeviceAdded(&self, id: &PCWSTR) -> Result<()> {
        self.send(*id, true);
        Ok(())
    }

    fn OnDeviceRemoved(&self, id: &PCWSTR) -> Result<()> {
        self.send(*id, false);
        Ok(())
    }

    fn OnDefaultDeviceChanged(&self, _: EDataFlow, _: ERole, _: &PCWSTR) -> Result<()> {
        Ok(())
    }

    fn OnPropertyValueChanged(&self, _: &PCWSTR, _: &PROPERTYKEY) -> Result<()> {
        Ok(())
    }
}
