#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod sidecar;
mod sse;
mod tray;

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;

use sidecar::SidecarManager;

#[derive(Default)]
struct ExitState {
    quitting: AtomicBool,
    ready: AtomicBool,
}

fn quit(app: &AppHandle) {
    let state = app.state::<ExitState>();
    if state.quitting.swap(true, Ordering::AcqRel) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        app.state::<SidecarManager>().shutdown().await;
        app.state::<ExitState>()
            .ready
            .store(true, Ordering::Release);
        app.exit(0);
    });
}

fn main() -> tauri::Result<()> {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            tray::show_main(app);
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart", "--minimized"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(ExitState::default())
        .invoke_handler(tauri::generate_handler![
            commands::core_request,
            commands::get_sidecar_state,
            commands::restart_sidecar,
            commands::open_external_url,
            commands::set_autostart,
            commands::get_autostart,
            commands::copy_text,
            commands::save_text_file,
            commands::open_text_file,
            commands::sync_tray_state
        ])
        .setup(|app| {
            app.manage(SidecarManager::new(app.handle())?);
            tray::install(app.handle())?;
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "windows")]
                if let Err(error) = window.set_decorations(false) {
                    eprintln!("Could not configure custom Windows title bar: {error}");
                }
                if let Ok(theme) = window.theme() {
                    tray::sync_theme(app.handle(), theme);
                }
            }
            let app = app.handle().clone();
            let minimized = std::env::args_os().any(|arg| arg == "--minimized");
            let autostart = std::env::args_os().any(|arg| arg == "--autostart");
            if !minimized && !autostart {
                tray::show_main(&app);
            }
            tauri::async_runtime::spawn(sidecar::initialize(app, autostart));
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        if window.state::<SidecarManager>().close_to_tray() {
                            if let Err(error) = window.hide() {
                                eprintln!("Could not hide the main window: {error}");
                            }
                        } else {
                            quit(window.app_handle());
                        }
                    }
                    WindowEvent::ThemeChanged(theme) => {
                        tray::sync_theme(window.app_handle(), *theme);
                    }
                    _ => {}
                }
            }
        })
        .build(tauri::generate_context!())?;

    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, .. }
            if !app.state::<ExitState>().ready.load(Ordering::Acquire) =>
        {
            api.prevent_exit();
            quit(app);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => tray::show_main(app),
        _ => {}
    });
    Ok(())
}
