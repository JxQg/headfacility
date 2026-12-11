use reqwest::{Method, Url};
use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State, WebviewWindow};
use tauri_plugin_autostart::ManagerExt;
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, FileDialogBuilder, FilePath};
use tauri_plugin_opener::OpenerExt;
use tokio::sync::oneshot;

use crate::{
    sidecar::{validate_path, SidecarManager, SidecarState},
    tray::{self, NodeState},
};

#[tauri::command]
pub(crate) async fn core_request(
    app: AppHandle,
    manager: State<'_, SidecarManager>,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    let method = match method.as_str() {
        "GET" => Method::GET,
        "POST" => Method::POST,
        "PUT" => Method::PUT,
        "DELETE" => Method::DELETE,
        _ => return Err("INVALID_METHOD: Expected GET, POST, PUT or DELETE".into()),
    };
    validate_path(&path)?;
    let settings_changed = matches!(
        (method.as_str(), path.split('?').next()),
        ("PUT", Some("/api/v1/settings")) | ("GET", Some("/api/v1/settings"))
    );
    let configuration_imported =
        method == Method::POST && path.split('?').next() == Some("/api/v1/config/import");
    let result = manager.request(method, &path, body).await?;
    if settings_changed {
        manager.update_settings(&app, &result);
    } else if configuration_imported {
        manager.refresh_settings(&app).await;
    }
    Ok(result)
}

#[tauri::command]
pub(crate) fn get_sidecar_state(manager: State<'_, SidecarManager>) -> SidecarState {
    manager.state()
}

#[derive(Serialize)]
pub(crate) struct RestartState {
    running: bool,
    version: String,
    pid: Option<u32>,
}

#[tauri::command]
pub(crate) async fn restart_sidecar(
    app: AppHandle,
    manager: State<'_, SidecarManager>,
) -> Result<RestartState, String> {
    let state = manager.restart(&app).await?;
    Ok(RestartState {
        running: state.running,
        version: state.version,
        pid: state.pid,
    })
}

fn external_http_url(value: &str) -> Result<Url, String> {
    const INVALID: &str = "INVALID_URL: Expected an http:// or https:// URL";
    if !(value.starts_with("http://") || value.starts_with("https://"))
        || value.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err(INVALID.into());
    }
    let url = Url::parse(value).map_err(|_| INVALID.to_owned())?;
    if url.host_str().is_none() {
        return Err(INVALID.into());
    }
    Ok(url)
}

#[tauri::command]
pub(crate) fn open_external_url(app: AppHandle, url: String) -> Result<(), String> {
    app.opener()
        .open_url(external_http_url(&url)?.to_string(), None::<&str>)
        .map_err(|error| format!("OPEN_URL_FAILED: {error}"))
}

#[tauri::command]
pub(crate) fn set_autostart(app: AppHandle, enabled: bool) -> Result<bool, String> {
    let autostart = app.autolaunch();
    if enabled {
        autostart.enable()
    } else {
        autostart.disable()
    }
    .map_err(|error| format!("AUTOSTART_FAILED: {error}"))?;
    get_autostart(app)
}

#[tauri::command]
pub(crate) fn get_autostart(app: AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|error| format!("AUTOSTART_FAILED: {error}"))
}

#[tauri::command]
pub(crate) fn copy_text(app: AppHandle, text: String) -> Result<(), String> {
    app.clipboard()
        .write_text(text)
        .map_err(|error| format!("CLIPBOARD_FAILED: {error}"))
}

fn file_dialog(
    window: &WebviewWindow,
    filter_name: String,
    extensions: &[String],
) -> FileDialogBuilder<tauri::Wry> {
    let dialog = window.dialog().file().set_parent(window);
    if extensions.is_empty() {
        dialog
    } else {
        let extensions: Vec<_> = extensions.iter().map(String::as_str).collect();
        dialog.add_filter(filter_name, &extensions)
    }
}

async fn selected_path(
    selection: oneshot::Receiver<Option<FilePath>>,
) -> Result<Option<std::path::PathBuf>, String> {
    selection
        .await
        .map_err(|_| "FILE_DIALOG_FAILED: Native dialog closed unexpectedly".to_owned())?
        .map(|path| {
            path.into_path()
                .map_err(|error| format!("FILE_DIALOG_FAILED: {error}"))
        })
        .transpose()
}

#[tauri::command]
pub(crate) async fn save_text_file(
    window: WebviewWindow,
    default_name: String,
    content: String,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let (send, receive) = oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            file_dialog(&parent, filter_name, &extensions)
                .set_file_name(default_name)
                .save_file(move |path| {
                    let _ = send.send(path);
                });
        })
        .map_err(|error| format!("FILE_DIALOG_FAILED: {error}"))?;
    let Some(path) = selected_path(receive).await? else {
        return Ok(None);
    };
    tokio::fs::write(&path, content)
        .await
        .map_err(|error| format!("FILE_WRITE_FAILED: {error}"))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

#[tauri::command]
pub(crate) async fn open_text_file(
    window: WebviewWindow,
    filter_name: String,
    extensions: Vec<String>,
) -> Result<Option<String>, String> {
    let (send, receive) = oneshot::channel();
    let parent = window.clone();
    window
        .run_on_main_thread(move || {
            file_dialog(&parent, filter_name, &extensions).pick_file(move |path| {
                let _ = send.send(path);
            });
        })
        .map_err(|error| format!("FILE_DIALOG_FAILED: {error}"))?;
    let Some(path) = selected_path(receive).await? else {
        return Ok(None);
    };
    tokio::fs::read_to_string(path)
        .await
        .map(Some)
        .map_err(|error| format!("FILE_READ_FAILED: {error}"))
}

#[tauri::command]
pub(crate) fn sync_tray_state(
    app: AppHandle,
    state: NodeState,
    ip: String,
    hostname: String,
    proxy_enabled: bool,
) -> Result<(), String> {
    tray::sync(&app, state, ip, hostname, proxy_enabled)
        .map_err(|error| format!("TRAY_UPDATE_FAILED: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_http_and_https_links() {
        assert!(external_http_url("https://example.net/login?key=123").is_ok());
        assert!(external_http_url("http://127.0.0.1:1234/login").is_ok());
        assert!(external_http_url("https://[2001:db8::1]/register/hskey-authreq-123").is_ok());
        for url in [
            "file:///C:/path",
            "javascript:alert(1)",
            "https://",
            " https://example.org",
            "https://exa\nmple.org",
            "https://999.999.999.999/register/1",
            "https://example.0x1/register",
            "https://[not-ipv6]/register/1",
        ] {
            assert!(external_http_url(url).is_err(), "accepted {url:?}");
        }
    }

    #[test]
    fn restart_payload_has_no_last_error() {
        let json = serde_json::to_value(RestartState {
            running: true,
            version: "0.1.0".into(),
            pid: Some(17),
        })
        .unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "running": true, "version": "0.1.0", "pid": 17 })
        );
    }
}
