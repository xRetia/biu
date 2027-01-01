use std::path::PathBuf;
use tauri::{ipc::Channel, Manager, WebviewWindow};

use crate::services::download::DownloadManager;
use crate::services::video_lyrics::{
    self, api_config, pack, source, Analysis, Options, Preview, Progress,
};

fn pack_root(window: &WebviewWindow) -> Result<PathBuf, String> {
    crate::services::paths::local_data_dir(window.app_handle())
        .map_err(|_| "无法定位增强包目录".into())
}

#[tauri::command]
pub fn video_lyrics_model(window: WebviewWindow) -> Result<pack::PackStatus, String> {
    check_main(&window)?;
    Ok(pack::status(&pack_root(&window)?))
}

#[tauri::command]
pub async fn video_lyrics_install(
    window: WebviewWindow,
    source_id: String,
    job_id: u32,
    offline: bool,
    automatic: Option<bool>,
    updates: Channel<u8>,
) -> Result<bool, String> {
    check_main(&window)?;
    let root = pack_root(&window)?;
    tauri::async_runtime::spawn_blocking(move || {
        let check = || video_lyrics::check_install(&source_id, job_id);
        check()?;
        let folder = if automatic.unwrap_or(false) {
            // 自动模式无需文件选择器。已安装的有效包优先，随后检查同目录离线包。
            pack::adjacent(&std::env::current_exe().map_err(|_| "找不到播放器程序")?)
        } else if offline {
            let Some(dir) = rfd::FileDialog::new()
                .set_title("选择 PP-OCRv6 Small 识别模型目录")
                .pick_folder()
            else {
                return Ok(false);
            };
            Some(dir)
        } else {
            None
        };
        pack::install(&root, folder.as_deref(), check, |v| {
            updates.send(v).map_err(|_| "窗口已关闭".to_string())
        })?;
        Ok(true)
    })
    .await
    .map_err(|_| "安装增强包失败")?
}

fn check_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("请在主窗口中提取视频歌词".into());
    }
    Ok(())
}

#[derive(serde::Deserialize)]
pub struct DownloadRef {
    id: String,
    bvid: String,
    cid: String,
}

#[tauri::command]
pub async fn video_lyrics_match(
    window: WebviewWindow,
    target: source::Target,
) -> Result<Option<Preview>, String> {
    check_main(&window)?;
    let generation = video_lyrics::begin_selection()?;
    tauri::async_runtime::spawn_blocking(move || {
        let (path, audio_duration_ms) = match target {
            source::Target::Online { bvid, cid } => {
                let manager = window
                    .try_state::<DownloadManager>()
                    .ok_or("下载列表不可用")?;
                let Some(video) = source::downloaded(&manager.get_task_list(), &bvid, &cid) else {
                    return Ok(None);
                };
                (video, None)
            }
            source::Target::Local { id } => {
                let settings = crate::services::storage::get(window.app_handle(), "app-settings")?
                    .unwrap_or_default();
                let dirs: Vec<String> = settings
                    .pointer("/appSettings/localMusicDirs")
                    .and_then(|d| d.as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_owned))
                    .collect();
                source::companion(&dirs, &id)?
            }
        };
        let mut preview = video_lyrics::open(&path, generation)?;
        preview.audio_duration_ms = audio_duration_ms;
        Ok::<_, String>(Some(preview))
    })
    .await
    .map_err(|_| "本地视频匹配失败")?
}

#[tauri::command]
pub async fn video_lyrics_picture(
    window: WebviewWindow,
    bvid: String,
    cid: String,
    job_id: u32,
    updates: Channel<u8>,
) -> Result<Preview, String> {
    check_main(&window)?;
    let root = crate::services::paths::cache_dir(window.app_handle())
        .map_err(|_| "无法定位临时画面目录")?;
    let task = video_lyrics::online::Request::begin(job_id)?;
    tauri::async_runtime::spawn_blocking(move || {
        task.fetch(&root, &bvid, &cid, |value| {
            updates.send(value).map_err(|_| "歌词窗口已关闭".to_owned())
        })
    })
    .await
    .map_err(|_| "读取视频画面失败")?
}

// 只允许通过原生文件对话框或已完成的当前分 P 选择视频。前端不传入任意文件路径。
#[tauri::command]
pub async fn video_lyrics_open(
    window: WebviewWindow,
    download: Option<DownloadRef>,
) -> Result<Option<Preview>, String> {
    check_main(&window)?;
    let generation = video_lyrics::begin_selection()?;
    let selected = if let Some(reference) = download {
        let tasks = window
            .try_state::<DownloadManager>()
            .ok_or("下载列表不可用")?;
        let file = tasks
            .get_task_list()
            .into_iter()
            .find(|t| {
                t.id == reference.id && source::matches_download(t, &reference.bvid, &reference.cid)
            })
            .and_then(|t| t.save_path)
            .ok_or("找不到该分 P 的本地下载，请手动选择视频")?;
        Some(PathBuf::from(file))
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let path = selected.or_else(|| {
            rfd::FileDialog::new()
                .set_title("选择要提取歌词的视频")
                .add_filter("本地视频", video_lyrics::EXTENSIONS)
                .pick_file()
        });
        path.as_deref()
            .map(|p| video_lyrics::open(p, generation))
            .transpose()
    })
    .await
    .map_err(|_| "无法打开视频")?
}

#[tauri::command]
pub async fn video_lyrics_extract(
    window: WebviewWindow,
    options: Options,
    updates: Channel<Progress>,
) -> Result<Analysis, String> {
    check_main(&window)?;
    let root = pack_root(&window).ok();
    let model_dir = root.as_deref().map(pack::directory);
    tauri::async_runtime::spawn_blocking(move || {
        // 界面只说明要不要用，服务商和 Key 由后端读取，不经过界面。
        let used = options.wants_remote() && root.as_deref().is_some_and(api_config::enabled);
        // 本机读完、真正要发送图片时才取 Key。中途关闭或删除后不会再用。
        let choose = || root.as_deref().and_then(api_config::active).transpose();
        video_lyrics::extract(options, model_dir, used, choose, |progress| {
            updates.send(progress).map_err(|_| "歌词窗口已关闭".into())
        })
    })
    .await
    .map_err(|_| "本地提取任务中断")?
}

#[tauri::command]
pub async fn video_lyrics_api(window: WebviewWindow) -> Result<api_config::View, String> {
    check_main(&window)?;
    Ok(api_config::view(&pack_root(&window)?))
}

#[tauri::command]
pub async fn video_lyrics_api_save(
    window: WebviewWindow,
    update: api_config::Update,
) -> Result<api_config::View, String> {
    check_main(&window)?;
    api_config::save(&pack_root(&window)?, update)
}

#[tauri::command]
pub async fn video_lyrics_api_forget(
    window: WebviewWindow,
    provider: String,
) -> Result<api_config::View, String> {
    check_main(&window)?;
    api_config::forget(&pack_root(&window)?, &provider)
}

// 只发送一张内置的数字图片，不涉及用户的视频，也不改动已保存的设置。
#[tauri::command]
pub async fn video_lyrics_api_test(
    window: WebviewWindow,
    update: api_config::Update,
) -> Result<(), String> {
    check_main(&window)?;
    let root = pack_root(&window)?;
    tauri::async_runtime::spawn_blocking(move || api_config::check(&root, &update))
        .await
        .map_err(|_| "测试中断，请重试")?
}

#[tauri::command]
pub fn video_lyrics_cancel(
    window: WebviewWindow,
    source_id: String,
    job_id: u32,
) -> Result<(), String> {
    check_main(&window)?;
    video_lyrics::cancel(&source_id, job_id);
    Ok(())
}

#[tauri::command]
pub fn video_lyrics_release(window: WebviewWindow, source_id: String) -> Result<(), String> {
    check_main(&window)?;
    video_lyrics::release(&source_id);
    Ok(())
}
