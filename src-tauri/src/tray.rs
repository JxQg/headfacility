use std::sync::Mutex;

use reqwest::{Method, Url};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, Theme, Wry,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

use crate::{quit, sidecar::SidecarManager};

const STATUS: &str = "status";
const COPY_IP: &str = "copy-ip";
const CONNECTION: &str = "connection";
const PROXY: &str = "proxy";
const OPEN: &str = "open";
const QUIT: &str = "quit";

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum NodeState {
    Stopped,
    Starting,
    NeedsLogin,
    Running,
    Stopping,
    Error,
}

impl NodeState {
    fn is_connected(self) -> bool {
        matches!(self, Self::Starting | Self::NeedsLogin | Self::Running)
    }

    fn title(self) -> &'static str {
        match self {
            Self::Stopped => "Offline",
            Self::Starting => "Starting",
            Self::NeedsLogin => "Needs login",
            Self::Running => "Online",
            Self::Stopping => "Stopping",
            Self::Error => "Error",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    state: NodeState,
    active_profile_id: Option<String>,
    hostname: String,
    tailscale_ips: Vec<String>,
    outbound: Outbound,
}

impl Snapshot {
    fn ip(&self) -> Option<&str> {
        self.tailscale_ips
            .iter()
            .find(|ip| !ip.is_empty())
            .map(String::as_str)
    }
}

#[derive(Deserialize)]
struct Outbound {
    proxy: ProxyConfig,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProxyConfig {
    enabled: bool,
    listen_addr: String,
}

struct Tray {
    icon: TrayIcon<Wry>,
    status: MenuItem<Wry>,
    copy_ip: MenuItem<Wry>,
    connection: MenuItem<Wry>,
    proxy: MenuItem<Wry>,
    offline_dark: Image<'static>,
    online_dark: Image<'static>,
    pending_dark: Image<'static>,
    offline_light: Image<'static>,
    online_light: Image<'static>,
    pending_light: Image<'static>,
    last_state: Mutex<TrayVisualState>,
}

#[derive(Clone, Copy)]
struct TrayVisualState {
    state: NodeState,
    theme: Theme,
}

impl Tray {
    fn icon_for(&self, state: NodeState, theme: Theme) -> &Image<'static> {
        let light_bar = matches!(theme, Theme::Light);
        match (state, light_bar) {
            (NodeState::Running, true) => &self.online_light,
            (NodeState::Running, false) => &self.online_dark,
            (NodeState::Starting | NodeState::NeedsLogin | NodeState::Stopping, true) => {
                &self.pending_light
            }
            (NodeState::Starting | NodeState::NeedsLogin | NodeState::Stopping, false) => {
                &self.pending_dark
            }
            (NodeState::Stopped | NodeState::Error, true) => &self.offline_light,
            (NodeState::Stopped | NodeState::Error, false) => &self.offline_dark,
        }
    }
}

pub(crate) fn install(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItemBuilder::with_id(STATUS, "HeadFacility · Starting")
        .enabled(false)
        .build(app)?;
    let copy_ip = MenuItemBuilder::with_id(COPY_IP, "Copy Tailnet IP")
        .enabled(false)
        .build(app)?;
    let connection = MenuItemBuilder::with_id(CONNECTION, "Connect")
        .enabled(false)
        .build(app)?;
    let proxy = MenuItemBuilder::with_id(PROXY, "Enable outbound local proxy")
        .enabled(false)
        .build(app)?;
    let menu = MenuBuilder::new(app)
        .items(&[&status, &copy_ip, &connection, &proxy])
        .separator()
        .text(OPEN, "Open Main Window")
        .text(QUIT, "Quit")
        .build()?;
    let offline_dark = Image::from_bytes(include_bytes!("../icons/tray-offline.png"))?;
    let online_dark = Image::from_bytes(include_bytes!("../icons/tray-online.png"))?;
    let pending_dark = Image::from_bytes(include_bytes!("../icons/tray-pending.png"))?;
    let offline_light = Image::from_bytes(include_bytes!("../icons/tray-offline-light.png"))?;
    let online_light = Image::from_bytes(include_bytes!("../icons/tray-online-light.png"))?;
    let pending_light = Image::from_bytes(include_bytes!("../icons/tray-pending-light.png"))?;
    let initial_theme = app
        .get_webview_window("main")
        .and_then(|window| window.theme().ok())
        .unwrap_or(Theme::Dark);
    let initial_icon = if matches!(initial_theme, Theme::Light) {
        pending_light.clone()
    } else {
        pending_dark.clone()
    };
    let icon = TrayIconBuilder::with_id("headfacility")
        .icon(initial_icon)
        .tooltip("HeadFacility · Starting")
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_tray_icon_event(|tray, event| {
            if cfg!(target_os = "windows")
                && matches!(
                    event,
                    TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    }
                )
            {
                show_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id().as_ref() {
            OPEN => show_main(app),
            QUIT => quit(app),
            COPY_IP | CONNECTION | PROXY => {
                let app = app.clone();
                let id = event.id().0.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(error) = perform(&app, &id).await {
                        eprintln!("Tray action {id} failed: {error}");
                        app.dialog()
                            .message(error)
                            .title("HeadFacility")
                            .kind(MessageDialogKind::Error)
                            .show(|_| {});
                    }
                });
            }
            _ => {}
        })
        .build(app)?;
    app.manage(Tray {
        icon,
        status,
        copy_ip,
        connection,
        proxy,
        offline_dark,
        online_dark,
        pending_dark,
        offline_light,
        online_light,
        pending_light,
        last_state: Mutex::new(TrayVisualState {
            state: NodeState::Starting,
            theme: initial_theme,
        }),
    });
    Ok(())
}

pub(crate) fn show_main(app: &AppHandle) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    for result in [window.unminimize(), window.show(), window.set_focus()] {
        if let Err(error) = result {
            eprintln!("Could not show the main window: {error}");
        }
    }
}

impl Tray {
    fn update(
        &self,
        state: NodeState,
        ip: &str,
        hostname: &str,
        proxy_enabled: bool,
        available: bool,
    ) -> tauri::Result<()> {
        let theme = {
            let mut guard = self.last_state.lock().unwrap_or_else(|e| e.into_inner());
            guard.state = state;
            guard.theme
        };
        let icon = self.icon_for(state, theme);
        let status = format!("HeadFacility · {}", state.title());
        let mut tooltip = status.clone();
        if !hostname.is_empty() {
            tooltip.push_str(" · ");
            tooltip.push_str(hostname);
        }
        if !ip.is_empty() {
            tooltip.push_str(" · ");
            tooltip.push_str(ip);
        }
        self.icon.set_icon(Some(icon.clone()))?;
        self.icon.set_tooltip(Some(tooltip))?;
        self.status.set_text(status)?;
        self.copy_ip.set_enabled(available && !ip.is_empty())?;
        self.connection.set_text(if state.is_connected() {
            "Disconnect"
        } else {
            "Connect"
        })?;
        self.connection
            .set_enabled(available && !matches!(state, NodeState::Stopping))?;
        self.proxy.set_text(if proxy_enabled {
            "Disable outbound local proxy"
        } else {
            "Enable outbound local proxy"
        })?;
        self.proxy.set_enabled(available)?;
        Ok(())
    }
}

pub(crate) fn sync_theme(app: &AppHandle, theme: Theme) {
    if let Some(tray) = app.try_state::<Tray>() {
        let state = {
            let mut guard = tray.last_state.lock().unwrap_or_else(|e| e.into_inner());
            guard.theme = theme;
            guard.state
        };
        let icon = tray.icon_for(state, theme);
        if let Err(error) = tray.icon.set_icon(Some(icon.clone())) {
            eprintln!("Could not update themed tray icon: {error}");
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let bytes: &[u8] = if matches!(theme, Theme::Light) {
            include_bytes!("../icons/app-light.png")
        } else {
            include_bytes!("../icons/app-dark.png")
        };
        if let Ok(icon) = Image::from_bytes(bytes) {
            if let Err(error) = window.set_icon(icon) {
                eprintln!("Could not update themed window icon: {error}");
            }
        }
    }
}

pub(crate) fn sync(
    app: &AppHandle,
    state: NodeState,
    ip: String,
    hostname: String,
    proxy_enabled: bool,
) -> tauri::Result<()> {
    let available = app.state::<SidecarManager>().state().running;
    app.state::<Tray>()
        .update(state, &ip, &hostname, proxy_enabled, available)
}

pub(crate) fn apply_snapshot(app: &AppHandle, payload: &Value) -> Result<(), String> {
    let status = Snapshot::deserialize(payload)
        .map_err(|error| format!("Invalid status payload: {error}"))?;
    update_snapshot(app, &status).map_err(|error| error.to_string())
}

fn update_snapshot(app: &AppHandle, status: &Snapshot) -> tauri::Result<()> {
    sync(
        app,
        status.state,
        status.ip().unwrap_or_default().to_owned(),
        status.hostname.clone(),
        status.outbound.proxy.enabled,
    )
}

pub(crate) fn sidecar_pending(app: &AppHandle) {
    update_unavailable(app, NodeState::Starting);
}

pub(crate) fn sidecar_offline(app: &AppHandle) {
    update_unavailable(app, NodeState::Stopped);
}

fn update_unavailable(app: &AppHandle, state: NodeState) {
    if let Err(error) = app.state::<Tray>().update(state, "", "", false, false) {
        eprintln!("Could not update tray: {error}");
    }
}

async fn perform(app: &AppHandle, action: &str) -> Result<(), String> {
    let manager = app.state::<SidecarManager>();
    let status: Snapshot =
        serde_json::from_value(manager.request(Method::GET, "/api/v1/status", None).await?)
            .map_err(|error| format!("CORE_INVALID_RESPONSE: {error}"))?;
    if action == COPY_IP {
        if let Some(ip) = status.ip() {
            app.clipboard()
                .write_text(ip)
                .map_err(|error| format!("CLIPBOARD_FAILED: {error}"))?;
        }
        return Ok(());
    }

    let id = match &status.active_profile_id {
        Some(id) => id.clone(),
        None => {
            #[derive(Deserialize)]
            struct Profile {
                id: String,
            }
            let profiles: Vec<Profile> = serde_json::from_value(
                manager
                    .request(Method::GET, "/api/v1/profiles", None)
                    .await?,
            )
            .map_err(|error| format!("CORE_INVALID_RESPONSE: {error}"))?;
            let [profile] = profiles.as_slice() else {
                // Only the main window can disambiguate which profile to use.
                show_main(app);
                return Ok(());
            };
            profile.id.clone()
        }
    };

    let updated = if action == CONNECTION {
        let mut url = Url::parse("http://127.0.0.1/api/v1/profiles/").expect("fixed API URL");
        let (suffix, body) = if status.state.is_connected() {
            ("disconnect", None)
        } else {
            ("connect", Some(json!({})))
        };
        url.path_segments_mut()
            .expect("hierarchical API URL")
            .pop_if_empty()
            .push(&id)
            .push(suffix);
        let payload = manager.request(Method::POST, url.path(), body).await?;
        serde_json::from_value(payload)
            .map_err(|error| format!("CORE_INVALID_RESPONSE: {error}"))?
    } else {
        let mut url = Url::parse("http://127.0.0.1/api/v1/outbound").expect("fixed API URL");
        url.query_pairs_mut().append_pair("profileId", &id);
        let query = url.query().expect("profileId query was added");
        let route = format!("/api/v1/outbound?{query}");
        let selected: Outbound =
            serde_json::from_value(manager.request(Method::GET, &route, None).await?)
                .map_err(|error| format!("CORE_INVALID_RESPONSE: {error}"))?;
        let payload = manager
            .request(
                Method::PUT,
                &format!("/api/v1/outbound/proxy?{query}"),
                Some(json!({
                    "enabled": !selected.proxy.enabled,
                    "listenAddr": selected.proxy.listen_addr,
                })),
            )
            .await?;
        let outbound: Outbound = serde_json::from_value(payload)
            .map_err(|error| format!("CORE_INVALID_RESPONSE: {error}"))?;
        Snapshot { outbound, ..status }
    };
    update_snapshot(app, &updated).map_err(|error| format!("TRAY_UPDATE_FAILED: {error}"))
}
