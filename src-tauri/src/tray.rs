use std::sync::{mpsc, Mutex};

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

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum TrayLocale {
    #[default]
    ZhCn,
    EnUs,
}

impl TrayLocale {
    fn from_language(language: &str) -> Self {
        if language
            .get(..2)
            .is_some_and(|prefix| prefix.eq_ignore_ascii_case("en"))
        {
            Self::EnUs
        } else {
            Self::ZhCn
        }
    }

    fn menu_labels(self, state: NodeState, proxy_enabled: bool) -> TrayLabels {
        let connected = state.is_connected();
        match self {
            Self::ZhCn => TrayLabels {
                copy_ip: "复制 Tailnet IP",
                connection: if connected { "断开连接" } else { "连接" },
                proxy: if proxy_enabled {
                    "关闭出站本地代理"
                } else {
                    "开启出站本地代理"
                },
                open: "打开主窗口",
                quit: "退出",
            },
            Self::EnUs => TrayLabels {
                copy_ip: "Copy Tailnet IP",
                connection: if connected { "Disconnect" } else { "Connect" },
                proxy: if proxy_enabled {
                    "Disable outbound local proxy"
                } else {
                    "Enable outbound local proxy"
                },
                open: "Open Main Window",
                quit: "Quit",
            },
        }
    }
}

struct TrayLabels {
    copy_ip: &'static str,
    connection: &'static str,
    proxy: &'static str,
    open: &'static str,
    quit: &'static str,
}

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

    fn title(self, locale: TrayLocale) -> &'static str {
        match (locale, self) {
            (TrayLocale::ZhCn, Self::Stopped) => "已离线",
            (TrayLocale::ZhCn, Self::Starting) => "启动中",
            (TrayLocale::ZhCn, Self::NeedsLogin) => "等待登录",
            (TrayLocale::ZhCn, Self::Running) => "在线",
            (TrayLocale::ZhCn, Self::Stopping) => "停止中",
            (TrayLocale::ZhCn, Self::Error) => "异常",
            (TrayLocale::EnUs, Self::Stopped) => "Offline",
            (TrayLocale::EnUs, Self::Starting) => "Starting",
            (TrayLocale::EnUs, Self::NeedsLogin) => "Needs login",
            (TrayLocale::EnUs, Self::Running) => "Online",
            (TrayLocale::EnUs, Self::Stopping) => "Stopping",
            (TrayLocale::EnUs, Self::Error) => "Error",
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
    open: MenuItem<Wry>,
    quit: MenuItem<Wry>,
    offline_dark: Image<'static>,
    online_dark: Image<'static>,
    pending_dark: Image<'static>,
    offline_light: Image<'static>,
    online_light: Image<'static>,
    pending_light: Image<'static>,
    last_state: Mutex<TrayState>,
}

#[derive(Clone)]
struct TrayState {
    state: NodeState,
    ip: String,
    hostname: String,
    proxy_enabled: bool,
    available: bool,
    theme: Theme,
    locale: TrayLocale,
}

impl TrayState {
    fn starting(theme: Theme) -> Self {
        Self {
            state: NodeState::Starting,
            ip: String::new(),
            hostname: String::new(),
            proxy_enabled: false,
            available: false,
            theme,
            locale: TrayLocale::default(),
        }
    }

    fn status_text(&self) -> String {
        format!("HeadFacility · {}", self.state.title(self.locale))
    }

    fn tooltip(&self, status: &str) -> String {
        let mut tooltip = status.to_owned();
        for part in [&self.hostname, &self.ip] {
            if !part.is_empty() {
                tooltip.push_str(" · ");
                tooltip.push_str(part);
            }
        }
        tooltip
    }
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
    let initial_theme = app
        .get_webview_window("main")
        .and_then(|window| window.theme().ok())
        .unwrap_or(Theme::Dark);
    let initial_state = TrayState::starting(initial_theme);
    let status_text = initial_state.status_text();
    let labels = initial_state
        .locale
        .menu_labels(initial_state.state, initial_state.proxy_enabled);
    let status = MenuItemBuilder::with_id(STATUS, &status_text)
        .enabled(false)
        .build(app)?;
    let copy_ip = MenuItemBuilder::with_id(COPY_IP, labels.copy_ip)
        .enabled(false)
        .build(app)?;
    let connection = MenuItemBuilder::with_id(CONNECTION, labels.connection)
        .enabled(false)
        .build(app)?;
    let proxy = MenuItemBuilder::with_id(PROXY, labels.proxy)
        .enabled(false)
        .build(app)?;
    let open = MenuItemBuilder::with_id(OPEN, labels.open).build(app)?;
    let quit_item = MenuItemBuilder::with_id(QUIT, labels.quit).build(app)?;
    let menu = MenuBuilder::new(app)
        .items(&[&status, &copy_ip, &connection, &proxy])
        .separator()
        .items(&[&open, &quit_item])
        .build()?;
    let offline_dark = Image::from_bytes(include_bytes!("../icons/tray-offline.png"))?;
    let online_dark = Image::from_bytes(include_bytes!("../icons/tray-online.png"))?;
    let pending_dark = Image::from_bytes(include_bytes!("../icons/tray-pending.png"))?;
    let offline_light = Image::from_bytes(include_bytes!("../icons/tray-offline-light.png"))?;
    let online_light = Image::from_bytes(include_bytes!("../icons/tray-online-light.png"))?;
    let pending_light = Image::from_bytes(include_bytes!("../icons/tray-pending-light.png"))?;
    let initial_icon = if matches!(initial_theme, Theme::Light) {
        pending_light.clone()
    } else {
        pending_dark.clone()
    };
    let icon = TrayIconBuilder::with_id("headfacility")
        .icon(initial_icon)
        .tooltip(status_text)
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
        open,
        quit: quit_item,
        offline_dark,
        online_dark,
        pending_dark,
        offline_light,
        online_light,
        pending_light,
        last_state: Mutex::new(initial_state),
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
    fn update_state(&self, update: impl FnOnce(&mut TrayState)) -> TrayState {
        let mut state = self.last_state.lock().unwrap_or_else(|e| e.into_inner());
        update(&mut state);
        state.clone()
    }

    fn render_menu(&self, state: &TrayState) -> tauri::Result<()> {
        let status = state.status_text();
        let labels = state.locale.menu_labels(state.state, state.proxy_enabled);
        self.icon.set_tooltip(Some(state.tooltip(&status)))?;
        self.status.set_text(status)?;
        self.copy_ip.set_text(labels.copy_ip)?;
        self.copy_ip
            .set_enabled(state.available && !state.ip.is_empty())?;
        self.connection.set_text(labels.connection)?;
        self.connection
            .set_enabled(state.available && !matches!(state.state, NodeState::Stopping))?;
        self.proxy.set_text(labels.proxy)?;
        self.proxy.set_enabled(state.available)?;
        self.open.set_text(labels.open)?;
        self.quit.set_text(labels.quit)?;
        Ok(())
    }
}

fn update_tray(
    app: &AppHandle,
    update: impl FnOnce(&AppHandle, &Tray) -> tauri::Result<()> + Send + 'static,
) -> tauri::Result<()> {
    // Serialize cache changes and native menu updates on the UI thread.
    let (send, receive) = mpsc::channel();
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let _ = send.send(update(&handle, &handle.state::<Tray>()));
    })?;
    receive
        .recv()
        .map_err(|_| tauri::Error::FailedToReceiveMessage)?
}

pub(crate) fn sync_language(app: &AppHandle, language: &str) {
    let locale = TrayLocale::from_language(language);
    if let Err(error) = update_tray(app, move |_, tray| {
        let state = tray.update_state(|state| state.locale = locale);
        tray.render_menu(&state)
    }) {
        eprintln!("Could not update tray language: {error}");
    }
}

pub(crate) fn sync_theme(app: &AppHandle, theme: Theme) {
    if app.try_state::<Tray>().is_some() {
        if let Err(error) = update_tray(app, move |_, tray| {
            let state = tray.update_state(|state| state.theme = theme);
            let icon = tray.icon_for(state.state, state.theme);
            tray.icon.set_icon(Some(icon.clone()))
        }) {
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
    update_status(app, state, ip, hostname, proxy_enabled, true)
}

fn update_status(
    app: &AppHandle,
    node_state: NodeState,
    ip: String,
    hostname: String,
    proxy_enabled: bool,
    has_snapshot: bool,
) -> tauri::Result<()> {
    update_tray(app, move |app, tray| {
        let available = has_snapshot && app.state::<SidecarManager>().state().running;
        let state = tray.update_state(|state| {
            state.state = node_state;
            state.ip = ip;
            state.hostname = hostname;
            state.proxy_enabled = proxy_enabled;
            state.available = available;
        });
        let icon = tray.icon_for(state.state, state.theme);
        tray.icon.set_icon(Some(icon.clone()))?;
        tray.render_menu(&state)
    })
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
    if let Err(error) = update_status(app, state, String::new(), String::new(), false, false) {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_english_prefix_and_defaults_to_chinese() {
        assert_eq!(TrayLocale::default(), TrayLocale::ZhCn);
        for language in ["en-US", "en", "EN-gb", "eN_AU", "Enn"] {
            assert_eq!(TrayLocale::from_language(language), TrayLocale::EnUs);
        }
        for language in ["zh-CN", "zh-TW", "fr-FR", "", "e", "中文", "e中", "💬"] {
            assert_eq!(TrayLocale::from_language(language), TrayLocale::ZhCn);
        }
    }

    #[test]
    fn localizes_all_node_state_titles() {
        for (state, zh, en) in [
            (NodeState::Stopped, "已离线", "Offline"),
            (NodeState::Starting, "启动中", "Starting"),
            (NodeState::NeedsLogin, "等待登录", "Needs login"),
            (NodeState::Running, "在线", "Online"),
            (NodeState::Stopping, "停止中", "Stopping"),
            (NodeState::Error, "异常", "Error"),
        ] {
            assert_eq!(state.title(TrayLocale::ZhCn), zh);
            assert_eq!(state.title(TrayLocale::EnUs), en);
        }
    }

    #[test]
    fn localizes_menu_labels_for_all_connection_and_proxy_states() {
        for (state, connected) in [
            (NodeState::Stopped, false),
            (NodeState::Starting, true),
            (NodeState::NeedsLogin, true),
            (NodeState::Running, true),
            (NodeState::Stopping, false),
            (NodeState::Error, false),
        ] {
            for proxy_enabled in [false, true] {
                let zh = TrayLocale::ZhCn.menu_labels(state, proxy_enabled);
                assert_eq!(zh.copy_ip, "复制 Tailnet IP");
                assert_eq!(zh.open, "打开主窗口");
                assert_eq!(zh.quit, "退出");
                assert_eq!(zh.connection, if connected { "断开连接" } else { "连接" });
                assert_eq!(
                    zh.proxy,
                    if proxy_enabled {
                        "关闭出站本地代理"
                    } else {
                        "开启出站本地代理"
                    }
                );

                let en = TrayLocale::EnUs.menu_labels(state, proxy_enabled);
                assert_eq!(en.copy_ip, "Copy Tailnet IP");
                assert_eq!(en.open, "Open Main Window");
                assert_eq!(en.quit, "Quit");
                assert_eq!(
                    en.connection,
                    if connected { "Disconnect" } else { "Connect" }
                );
                assert_eq!(
                    en.proxy,
                    if proxy_enabled {
                        "Disable outbound local proxy"
                    } else {
                        "Enable outbound local proxy"
                    }
                );
            }
        }
    }

    #[test]
    fn language_changes_preserve_host_and_ip_in_tooltip() {
        let mut state = TrayState::starting(Theme::Dark);
        assert_eq!(state.tooltip(&state.status_text()), "HeadFacility · 启动中");

        state.state = NodeState::Running;
        state.hostname = "workstation".into();
        state.ip = "100.64.0.1".into();
        assert_eq!(state.status_text(), "HeadFacility · 在线");
        assert_eq!(
            state.tooltip(&state.status_text()),
            "HeadFacility · 在线 · workstation · 100.64.0.1"
        );

        state.locale = TrayLocale::EnUs;
        assert_eq!(state.status_text(), "HeadFacility · Online");
        assert_eq!(
            state.tooltip(&state.status_text()),
            "HeadFacility · Online · workstation · 100.64.0.1"
        );
    }
}
