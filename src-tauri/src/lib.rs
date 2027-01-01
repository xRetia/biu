mod commands;
mod services;
mod state;

use tauri::Manager;

use state::AppState;

pub fn run() {
    // 同一可执行文件的提取进程不触发单实例唤醒，也不接触窗口、网络或用户设置。
    #[cfg(windows)]
    if services::video_lyrics::run_worker_if_requested() {
        return;
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !services::deep_link::handle_args(app, &args) {
                services::windows::show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .on_page_load(|webview, _payload| {
            #[cfg(windows)]
            if webview.label() == "main"
                && matches!(_payload.event(), tauri::webview::PageLoadEvent::Started)
            {
                services::video_lyrics::shutdown();
            }
            let _ = webview.eval(
                r#"(function(){if(window.__biuContextMenuBlocked)return;window.__biuContextMenuBlocked=true;window.addEventListener('contextmenu',function(e){e.preventDefault();},true);})()"#,
            );
        })
        .setup(|app| {
            services::logger::init(app.handle());
            if let Err(error) = services::webview_proxy::start() {
                crate::backend_log!("ERROR", "[webview-proxy] 启动失败: {error}");
            }
            if let Err(error) = services::audio_proxy::start() {
                crate::backend_log!("ERROR", "[audio-proxy] 启动失败: {error}");
            }
            if let Ok(data_dir) = services::paths::data_dir(app.handle()) {
                let _ = std::fs::create_dir_all(&data_dir);
                services::bili::init_cookie_store(data_dir.join("cookies.json"));
                services::furigana::init(data_dir.join("furigana-dict"), app.handle().clone());
            }
            #[cfg(windows)]
            if let Ok(cache) = services::paths::cache_dir(app.handle()) {
                services::video_lyrics::sweep(&cache);
            }
            app.manage(AppState::new(0.8));
            app.manage(services::download::DownloadManager::new(app.handle().clone()));
            app.manage(services::syncplay::SyncplayManager::new());
            let window_manager = services::windows::WindowManager::new(app.handle().clone());
            window_manager.start_poller();
            app.manage(window_manager);
            services::proxy::init_from_settings(app.handle());
            services::legacy_ls::start_sync_watcher(app.handle().clone());
            services::thumbar::setup(app.handle());
            if let Err(error) = services::windows::create_main_window(app.handle()) {
                crate::backend_log!("ERROR", "[windows] create main window failed: {:?}", error);
            }
            services::deep_link::register_protocol();
            services::deep_link::handle_startup_args(app.handle());
            services::tray::setup(app.handle());
            services::autostart::sync_on_startup(app.handle());
            #[cfg(windows)]
            services::win_mixer::start(app.handle());
            services::shortcuts::register_all(app.handle());
            services::updater::start_background_check(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            #[cfg(windows)]
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                services::video_lyrics::shutdown();
            }
            if window.label() == "tray-menu" {
                services::tray::on_menu_window_event(window, event);
                return;
            }
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() != "main" {
                    return;
                }
                let app = window.app_handle();
                let close_option = services::storage::get(app, "app-settings")
                    .ok()
                    .flatten()
                    .and_then(|value| {
                        value
                            .pointer("/appSettings/closeWindowOption")
                            .and_then(|item| item.as_str())
                            .map(String::from)
                    })
                    .unwrap_or_else(|| String::from("hide"));
                api.prevent_close();
                if close_option == "exit" {
                    services::windows::request_app_quit(app);
                } else {
                    let _ = window.hide();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::bili::bili_rcmd,
            commands::deep_link::take_pending_deep_links,
            commands::bili::bili_search,
            commands::bili::bili_video_view,
            commands::bili::bili_playurl,
            commands::bili::http_request,
            commands::bili::cookie_get,
            commands::bili::cookie_set,
            commands::download::download_add,
            commands::download::download_add_list,
            commands::download::download_list,
            commands::download::download_pause,
            commands::download::download_resume,
            commands::download::download_retry,
            commands::download::download_cancel,
            commands::download::download_clear,
            commands::player::player_load,
            commands::player::player_pause,
            commands::player::player_resume,
            commands::player::player_seek,
            commands::player::player_set_volume,
            commands::player::player_stop,
            commands::player::player_status,
            commands::player::audio_stream_url,
            commands::player::fetch_audio,
            commands::store::store_get,
            commands::store::store_set,
            commands::store::store_clear,
            commands::store::legacy_local_storage_sync,
            commands::tray::tray_menu_action,
            commands::window::window_minimize,
            commands::window::window_toggle_maximize,
            commands::window::window_close,
            commands::window::window_is_maximized,
            commands::window::window_is_fullscreen,
            commands::window::window_toggle_devtools,
            commands::window::app_quit,
            commands::window::update_playback_state,
            commands::window::toggle_mini_player,
            commands::window::desktop_lyrics_set_visible,
            commands::window::desktop_lyrics_set_locked,
            commands::window::desktop_lyrics_set_width,
            commands::window::desktop_lyrics_set_hit_rect,
            commands::cache::storage_info,
            commands::cache::storage_clear,
            commands::system::app_version,
            commands::system::system_version,
            commands::system::is_dev,
            commands::system::get_fonts,
            commands::system::set_proxy_settings,
            commands::system::set_auto_start,
            commands::system::add_furigana,
            commands::system::prepare_furigana,
            commands::system::furigana_status,
            commands::system::release_furigana,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_model,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_install,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_match,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_picture,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_open,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_extract,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_cancel,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_api,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_api_save,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_api_test,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_api_forget,
            #[cfg(windows)]
            commands::video_lyrics::video_lyrics_release,
            commands::system::open_external,
            commands::system::select_directory,
            commands::system::select_file,
            commands::system::open_directory,
            commands::system::open_log_dir,
            commands::system::show_file_in_folder,
            commands::system::write_log,
            commands::system::save_text_file,
            commands::system::download_remote_file,
            commands::updater::update_is_supported,
            commands::updater::app_check_update,
            commands::updater::app_download_update,
            commands::updater::app_quit_and_install,
            commands::local_music::scan_local_music,
            commands::local_music::delete_local_music_file,
            commands::local_music::read_local_lyric,
            commands::local_music::fetch_local_audio,
            commands::shortcut::shortcut_register,
            commands::shortcut::shortcut_unregister,
            commands::shortcut::shortcut_unregister_all,
            commands::shortcut::shortcut_register_all,
            commands::syncplay::syncplay_connect,
            commands::syncplay::syncplay_send,
            commands::syncplay::syncplay_disconnect
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| match event {
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                services::windows::show_main_window(app);
            }
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => {
                let urls: Vec<String> = urls.into_iter().map(|url| url.to_string()).collect();
                services::deep_link::handle_urls(app, &urls);
            }
            tauri::RunEvent::Exit => {
                #[cfg(windows)]
                services::video_lyrics::shutdown();
                services::legacy_ls::flush_pending(app);
                services::storage::flush_pending_app_settings(app);
                if let Some(manager) =
                    app.try_state::<services::download::DownloadManager>()
                {
                    manager.save_now();
                }
            }
            _ => {}
        });
}
