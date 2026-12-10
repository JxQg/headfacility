use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};

use reqwest::{Client, Method, RequestBuilder, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, BufReader},
    process::{Child, Command},
    sync::{watch, Mutex},
    time::{sleep, timeout},
};

use crate::{sse, tray};

const API_PREFIX: &str = "/api/v1/";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(35);
const SHUTDOWN_REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
const SHUTDOWN_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone, Deserialize)]
pub(crate) struct Endpoint {
    port: u16,
    token: String,
    version: String,
    pid: u32,
}

impl Endpoint {
    pub(crate) fn request(
        &self,
        client: &Client,
        method: Method,
        path: &str,
    ) -> Result<RequestBuilder, String> {
        Ok(client
            .request(method, api_url(self.port, path)?)
            .bearer_auth(&self.token))
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SidecarState {
    pub(crate) running: bool,
    pub(crate) version: String,
    pub(crate) pid: Option<u32>,
    pub(crate) last_error: Option<String>,
}

#[derive(Clone, Default)]
pub(crate) struct RuntimeState {
    endpoint: Option<Endpoint>,
    last_error: Option<String>,
}

impl RuntimeState {
    pub(crate) fn endpoint(&self) -> Option<Endpoint> {
        self.endpoint.clone()
    }

    fn public(&self) -> SidecarState {
        SidecarState {
            running: self.endpoint.is_some(),
            version: self
                .endpoint
                .as_ref()
                .map_or_else(String::new, |endpoint| endpoint.version.clone()),
            pid: self.endpoint.as_ref().map(|endpoint| endpoint.pid),
            last_error: self.last_error.clone(),
        }
    }
}

pub(crate) struct SidecarManager {
    data_dir: PathBuf,
    executable: PathBuf,
    client: Client,
    child: Mutex<Option<Child>>,
    runtime: watch::Sender<RuntimeState>,
    exit: watch::Sender<bool>,
    close_to_tray: AtomicBool,
}

impl SidecarManager {
    pub(crate) fn new(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        Ok(Self {
            data_dir: app.path().app_config_dir()?,
            executable: sidecar_path(&std::env::current_exe()?)?,
            client: Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(3))
                .build()?,
            child: Mutex::new(None),
            runtime: watch::channel(RuntimeState::default()).0,
            exit: watch::channel(false).0,
            close_to_tray: AtomicBool::new(true),
        })
    }

    pub(crate) fn client(&self) -> &Client {
        &self.client
    }

    pub(crate) fn subscribe(&self) -> watch::Receiver<RuntimeState> {
        self.runtime.subscribe()
    }

    pub(crate) fn state(&self) -> SidecarState {
        self.runtime.borrow().public()
    }

    pub(crate) fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Acquire)
    }

    pub(crate) fn update_settings(&self, app: &AppHandle, settings: &Value) {
        if let Some(enabled) = settings["closeToTray"].as_bool() {
            self.close_to_tray.store(enabled, Ordering::Release);
        }
        if let Some(language) = settings["language"].as_str() {
            tray::sync_language(app, language);
        }
    }

    fn publish(&self, app: &AppHandle, runtime: RuntimeState) -> SidecarState {
        let state = runtime.public();
        self.runtime.send_replace(runtime);
        if let Err(error) = app.emit_to("main", "core://sidecar-state", &state) {
            eprintln!("Could not emit sidecar state: {error}");
        }
        state
    }

    pub(crate) async fn request(
        &self,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Result<Value, String> {
        let endpoint = self
            .runtime
            .borrow()
            .endpoint()
            .ok_or_else(|| "CORE_UNAVAILABLE: Sidecar is not running".to_owned())?;
        let mut request = endpoint
            .request(&self.client, method, path)?
            .timeout(REQUEST_TIMEOUT);
        if let Some(body) = body {
            request = request.json(&body);
        }
        let response = request.send().await.map_err(transport_error)?;
        let status = response.status();
        if !status.is_success() {
            #[derive(Deserialize)]
            struct ApiError {
                code: String,
                message: String,
            }
            return match response.json::<ApiError>().await {
                Ok(error) => Err(format!("{}: {}", error.code, error.message)),
                Err(_) => Err(format!("CORE_HTTP_ERROR: HTTP {}", status.as_u16())),
            };
        }
        response.json().await.map_err(transport_error)
    }

    async fn start(&self, app: &AppHandle, restart: bool) -> Result<SidecarState, String> {
        let mut child_slot = self.child.lock().await;
        let mut exit = self.exit.subscribe();
        if *exit.borrow_and_update() {
            return Err("CORE_UNAVAILABLE: Application is quitting".into());
        }
        let previous = self.runtime.borrow().endpoint();
        if !restart && previous.is_some() {
            return Ok(self.state());
        }
        self.publish(app, RuntimeState::default());
        tray::sidecar_pending(app);
        if let Some(child) = child_slot.take() {
            self.stop_child(child, previous.as_ref()).await;
        }
        let result = self.spawn_child(&mut exit).await;
        match result {
            Ok((child, endpoint)) => {
                *child_slot = Some(child);
                Ok(self.publish(
                    app,
                    RuntimeState {
                        endpoint: Some(endpoint),
                        last_error: None,
                    },
                ))
            }
            Err(error) => {
                self.publish(
                    app,
                    RuntimeState {
                        endpoint: None,
                        last_error: Some(error.clone()),
                    },
                );
                tray::sidecar_offline(app);
                Err(error)
            }
        }
    }

    pub(crate) async fn restart(&self, app: &AppHandle) -> Result<SidecarState, String> {
        let state = self.start(app, true).await?;
        self.refresh_settings(app).await;
        Ok(state)
    }

    async fn spawn_child(
        &self,
        exit: &mut watch::Receiver<bool>,
    ) -> Result<(Child, Endpoint), String> {
        tokio::fs::create_dir_all(&self.data_dir)
            .await
            .map_err(|error| {
                format!("CORE_START_FAILED: Cannot create configuration directory: {error}")
            })?;
        if *exit.borrow() {
            return Err("CORE_UNAVAILABLE: Application is quitting".into());
        }
        let mut command = Command::new(&self.executable);
        command
            .arg("serve")
            .arg("--data-dir")
            .arg(&self.data_dir)
            .arg("--parent-pid")
            .arg(std::process::id().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(target_os = "windows")]
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW keeps the sidecar in the tray.
        let mut child = command.spawn().map_err(|error| {
            format!(
                "CORE_START_FAILED: Cannot launch {}: {error}",
                self.executable.display()
            )
        })?;
        if let Some(mut stderr) = child.stderr.take() {
            // Keep draining without relaying potentially sensitive core output to the frontend.
            tauri::async_runtime::spawn(async move {
                if let Err(error) = tokio::io::copy(&mut stderr, &mut tokio::io::stderr()).await {
                    eprintln!("Could not drain sidecar stderr: {error}");
                }
            });
        }
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "CORE_START_FAILED: Sidecar stdout is unavailable".to_owned())?;
        let mut reader = BufReader::new(stdout);
        let mut line = Vec::new();
        let mut bounded_reader = (&mut reader).take(4096);
        let endpoint = tokio::select! {
            biased;
            _ = exit.changed() => Err("CORE_UNAVAILABLE: Application is quitting".into()),
            read = timeout(STARTUP_TIMEOUT, bounded_reader.read_until(b'\n', &mut line)) => match read {
                Ok(Ok(_)) => parse_handshake(&line, child.id()),
                Ok(Err(error)) => Err(format!("CORE_START_FAILED: Could not read handshake: {error}")),
                Err(_) => Err("CORE_START_TIMEOUT: Sidecar did not handshake within 15 seconds".into()),
            },
        };
        match endpoint {
            Ok(endpoint) => Ok((child, endpoint)),
            Err(error) => {
                self.stop_child(child, None).await;
                Err(error)
            }
        }
    }

    async fn stop_child(&self, mut child: Child, endpoint: Option<&Endpoint>) {
        if let Some(endpoint) = endpoint {
            if let Ok(request) = endpoint.request(&self.client, Method::POST, "/api/v1/shutdown") {
                // EOF is the independent fallback if the shutdown endpoint is already unavailable.
                let _ = request.timeout(SHUTDOWN_REQUEST_TIMEOUT).send().await;
            }
        }
        drop(child.stdin.take());
        if !matches!(timeout(SHUTDOWN_GRACE, child.wait()).await, Ok(Ok(_))) {
            if let Err(error) = child.kill().await {
                eprintln!("Could not terminate the sidecar: {error}");
            }
        }
    }

    pub(crate) async fn shutdown(&self) {
        self.exit.send_replace(true);
        let mut child_slot = self.child.lock().await;
        let previous = self.runtime.send_replace(RuntimeState::default());
        if let Some(child) = child_slot.take() {
            self.stop_child(child, previous.endpoint.as_ref()).await;
        }
    }

    async fn monitor(&self, app: &AppHandle) {
        let mut exit = self.exit.subscribe();
        while !*exit.borrow_and_update() {
            tokio::select! {
                _ = exit.changed() => break,
                _ = sleep(Duration::from_millis(350)) => {}
            }
            let mut child_slot = self.child.lock().await;
            let Some(child) = child_slot.as_mut() else {
                continue;
            };
            let error = match child.try_wait() {
                Ok(Some(status)) => format!("CORE_EXITED: Sidecar exited ({status})"),
                Err(error) => format!("CORE_EXITED: Cannot query sidecar process: {error}"),
                Ok(None) => continue,
            };
            child_slot.take();
            self.publish(
                app,
                RuntimeState {
                    endpoint: None,
                    last_error: Some(error),
                },
            );
            tray::sidecar_offline(app);
        }
    }

    pub(crate) async fn refresh_settings(&self, app: &AppHandle) -> Option<Value> {
        let request = self.request(Method::GET, "/api/v1/settings", None);
        match timeout(Duration::from_secs(3), request).await {
            Ok(Ok(settings)) => {
                self.update_settings(app, &settings);
                Some(settings)
            }
            Ok(Err(error)) => {
                eprintln!("Could not read sidecar settings: {error}");
                None
            }
            Err(_) => {
                eprintln!("Could not read sidecar settings: request timed out");
                None
            }
        }
    }
}

pub(crate) async fn initialize(app: AppHandle, autostart: bool) {
    let manager = app.state::<SidecarManager>();
    tauri::async_runtime::spawn(sse::bridge(app.clone(), manager.subscribe()));
    let monitor_app = app.clone();
    tauri::async_runtime::spawn(async move {
        monitor_app
            .state::<SidecarManager>()
            .monitor(&monitor_app)
            .await;
    });
    let settings = match manager.start(&app, false).await {
        Ok(_) => manager.refresh_settings(&app).await,
        Err(error) => {
            eprintln!("Could not start HeadFacility Core: {error}");
            None
        }
    };
    if autostart && !*manager.exit.borrow() {
        // The login entry starts hidden so the preference can take effect without a window flash.
        let start_minimized = settings
            .as_ref()
            .and_then(|settings| settings["startMinimized"].as_bool())
            .unwrap_or(false);
        if !start_minimized {
            tray::show_main(&app);
        }
    }
}

fn sidecar_path(app_exe: &Path) -> std::io::Result<PathBuf> {
    let dir = app_exe
        .parent()
        .ok_or_else(|| std::io::Error::other("Application executable has no parent directory"))?;
    Ok(dir.join(format!("headfacility-core{}", std::env::consts::EXE_SUFFIX)))
}

fn parse_handshake(line: &[u8], child_pid: Option<u32>) -> Result<Endpoint, String> {
    const INVALID: &str =
        "CORE_HANDSHAKE_INVALID: Expected first-line JSON with port, token, version and pid";
    if !line.ends_with(b"\n") {
        return Err(INVALID.into());
    }
    let endpoint: Endpoint = serde_json::from_slice(line).map_err(|_| INVALID.to_owned())?;
    if endpoint.port == 0
        || endpoint.token.len() != 64
        || !endpoint.token.bytes().all(|byte| byte.is_ascii_hexdigit())
        || endpoint.version.trim().is_empty()
        || child_pid != Some(endpoint.pid)
    {
        return Err(INVALID.into());
    }
    Ok(endpoint)
}

pub(crate) fn validate_path(path: &str) -> Result<(), String> {
    let pathname = path.split('?').next().unwrap_or_default();
    let lowered = pathname.to_ascii_lowercase();
    if !pathname.starts_with(API_PREFIX)
        || pathname.contains("..")
        || ["%2e", "%2f", "%5c", "%25"]
            .iter()
            .any(|encoded| lowered.contains(encoded))
        || path.contains(['\\', '#'])
        || path.bytes().any(|byte| byte.is_ascii_control())
    {
        return Err(
            "INVALID_PATH: Expected a relative path under /api/v1/ without traversal".into(),
        );
    }
    Ok(())
}

fn api_url(port: u16, path: &str) -> Result<Url, String> {
    validate_path(path)?;
    Url::parse(&format!("http://127.0.0.1:{port}{path}"))
        .map_err(|_| "INVALID_PATH: Could not construct the loopback API URL".into())
}

fn transport_error(error: reqwest::Error) -> String {
    let code = if error.is_timeout() {
        "CORE_TIMEOUT"
    } else if error.is_decode() {
        "CORE_INVALID_RESPONSE"
    } else {
        "CORE_TRANSPORT_ERROR"
    };
    format!("{code}: {}", error.without_url())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn handshake() -> String {
        format!(
            "{{\"port\":54321,\"token\":\"{}\",\"version\":\"0.1.0\",\"pid\":12345}}\r\n",
            "01".repeat(32)
        )
    }

    #[test]
    fn verifies_handshake_line_and_child_identity() {
        let line = handshake();
        let endpoint = parse_handshake(line.as_bytes(), Some(12345)).unwrap();
        assert_eq!(
            (endpoint.port, endpoint.pid, endpoint.version.as_str()),
            (54321, 12345, "0.1.0")
        );
        assert!(parse_handshake(line.as_bytes(), Some(12346)).is_err());
        assert!(parse_handshake(line.trim_end().as_bytes(), Some(12345)).is_err());
        assert!(parse_handshake(line.replace("54321", "0").as_bytes(), Some(12345)).is_err());
        assert!(parse_handshake(
            line.replace(&"01".repeat(32), "secret").as_bytes(),
            Some(12345)
        )
        .is_err());
    }

    #[test]
    fn confines_requests_to_api_and_adds_bearer_header() {
        let endpoint = parse_handshake(handshake().as_bytes(), Some(12345)).unwrap();
        let client = Client::builder().no_proxy().build().unwrap();
        let path = "/api/v1/logs?limit=200&ruleId=a%2Fb";
        let request = endpoint
            .request(&client, Method::GET, path)
            .unwrap()
            .build()
            .unwrap();
        assert_eq!(
            request.url().as_str(),
            format!("http://127.0.0.1:54321{path}")
        );
        assert_eq!(
            request.headers()[reqwest::header::AUTHORIZATION],
            format!("Bearer {}", endpoint.token)
        );
        for invalid in [
            "https://other.example/api/v1/status",
            "//127.0.0.1/api/v1/status",
            "/api/v1",
            "/api/v1/../../elsewhere",
            "/api/v1/%2E%2e/elsewhere",
            "/api/v1/%252e%252e/elsewhere",
            "/api/v1/%2felsewhere",
            "/api/v1/\\elsewhere",
            "/api/v1/status#fragment",
            "/api/v1/\rstatus",
        ] {
            assert!(validate_path(invalid).is_err(), "accepted {invalid:?}");
        }
        let path = sidecar_path(Path::new("bundle/app.exe")).unwrap();
        assert_eq!(path.parent(), Some(Path::new("bundle")));
        assert_eq!(path.file_stem().unwrap(), "headfacility-core");
    }

    #[test]
    fn exposes_only_public_sidecar_fields() {
        let endpoint = parse_handshake(handshake().as_bytes(), Some(12345)).unwrap();
        let state = RuntimeState {
            endpoint: Some(endpoint),
            last_error: None,
        };
        assert_eq!(
            serde_json::to_value(state.public()).unwrap(),
            serde_json::json!({
                "running": true, "version": "0.1.0", "pid": 12345, "lastError": null,
            })
        );
        let stopped = RuntimeState {
            endpoint: None,
            last_error: Some("CORE_EXITED: error".into()),
        };
        assert_eq!(
            serde_json::to_value(stopped.public()).unwrap(),
            serde_json::json!({
                "running": false, "version": "", "pid": null, "lastError": "CORE_EXITED: error",
            })
        );
    }
}
