use std::time::Duration;

use futures_util::StreamExt;
use reqwest::{header::ACCEPT, Client, Method};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    sync::watch,
    time::{sleep, timeout},
};

use crate::{
    sidecar::{Endpoint, RuntimeState, SidecarManager},
    tray,
};

const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(5);

#[derive(Default)]
struct Parser {
    line: Vec<u8>,
    kind: String,
    data: String,
    bytes: usize,
    skip_lf: bool,
    saw_line: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct Frame {
    kind: String,
    data: String,
}

impl Parser {
    fn push(&mut self, chunk: &[u8], mut dispatch: impl FnMut(Frame)) -> Result<(), &'static str> {
        for &byte in chunk {
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                continue;
            }
            self.bytes += 1;
            if self.bytes > MAX_FRAME_BYTES {
                return Err("Sidecar SSE frame exceeded 4 MiB");
            }
            if byte == b'\r' || byte == b'\n' {
                self.skip_lf = byte == b'\r';
                if let Some(frame) = self.end_line()? {
                    dispatch(frame);
                }
                self.line.clear();
            } else {
                self.line.push(byte);
            }
        }
        Ok(())
    }

    fn end_line(&mut self) -> Result<Option<Frame>, &'static str> {
        let raw =
            std::str::from_utf8(&self.line).map_err(|_| "Sidecar SSE contained invalid UTF-8")?;
        let line = if std::mem::replace(&mut self.saw_line, true) {
            raw
        } else {
            raw.strip_prefix('\u{feff}').unwrap_or(raw)
        };
        if line.is_empty() {
            self.bytes = 0;
            let kind = std::mem::take(&mut self.kind);
            if self.data.pop().is_none() {
                return Ok(None);
            }
            return Ok(Some(Frame {
                kind,
                data: std::mem::take(&mut self.data),
            }));
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => {
                self.kind.clear();
                self.kind.push_str(value);
            }
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
            }
            _ => {}
        }
        Ok(None)
    }
}

fn event_name(kind: &str) -> Option<&'static str> {
    match kind {
        "status" => Some("core://status"),
        "login_url" => Some("core://login-url"),
        "log" => Some("core://log"),
        "peers" => Some("core://peers"),
        _ => None,
    }
}

pub(crate) async fn bridge(app: AppHandle, mut runtime: watch::Receiver<RuntimeState>) {
    let client = app.state::<SidecarManager>().client().clone();
    let mut backoff = INITIAL_BACKOFF;
    loop {
        let endpoint = runtime.borrow_and_update().endpoint();
        let Some(endpoint) = endpoint else {
            if runtime.changed().await.is_err() {
                return;
            }
            backoff = INITIAL_BACKOFF;
            continue;
        };
        let mut received_event = false;
        let result = tokio::select! {
            biased;
            changed = runtime.changed() => {
                if changed.is_err() { return; }
                backoff = INITIAL_BACKOFF;
                continue;
            }
            result = stream(&app, &client, &endpoint, &mut received_event) => result,
        };
        if let Err(error) = result {
            eprintln!("Sidecar event stream ended: {error}");
        }
        if received_event {
            backoff = INITIAL_BACKOFF;
        }
        tokio::select! {
            changed = runtime.changed() => {
                if changed.is_err() { return; }
                backoff = INITIAL_BACKOFF;
            }
            _ = sleep(backoff) => backoff = (backoff * 2).min(MAX_BACKOFF),
        }
    }
}

async fn stream(
    app: &AppHandle,
    client: &Client,
    endpoint: &Endpoint,
    received_event: &mut bool,
) -> Result<(), String> {
    let request = endpoint
        .request(client, Method::GET, "/api/v1/events")?
        .header(ACCEPT, "text/event-stream");
    let response = timeout(Duration::from_secs(5), request.send())
        .await
        .map_err(|_| "Timed out waiting for sidecar SSE headers".to_owned())?
        .map_err(|error| error.without_url().to_string())?;
    if !response.status().is_success() {
        return Err(format!("SSE returned HTTP {}", response.status().as_u16()));
    }
    let mut parser = Parser::default();
    let mut body = response.bytes_stream();
    while let Some(chunk) = timeout(Duration::from_secs(45), body.next())
        .await
        .map_err(|_| "Sidecar SSE stream stopped sending events or keepalives".to_owned())?
    {
        let chunk = chunk.map_err(|error| error.without_url().to_string())?;
        parser.push(&chunk, |frame| {
            *received_event |= dispatch(app, frame);
        })?;
    }
    Err("SSE connection closed".into())
}

fn dispatch(app: &AppHandle, frame: Frame) -> bool {
    let Some(event) = event_name(&frame.kind) else {
        return false;
    };
    let payload = match serde_json::from_str::<Value>(&frame.data) {
        Ok(payload) => payload,
        Err(error) => {
            eprintln!("Invalid {event} payload: {error}");
            return false;
        }
    };
    emit(app, event, payload);
    true
}

fn emit(app: &AppHandle, event: &str, payload: Value) {
    if event == "core://status" {
        if let Err(error) = tray::apply_snapshot(app, &payload) {
            eprintln!("Could not sync tray from sidecar status: {error}");
        }
    }
    if let Err(error) = app.emit_to("main", event, payload) {
        eprintln!("Could not emit {event}: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stream_across_byte_boundaries_and_preserves_utf8() {
        let wire = "\u{feff}: keepalive\r\n\r\nevent: status\r\ndata: {\"hostname\":\"内网\",\r\ndata: \"state\":\"running\"}\r\n\r\nevent: peers\ndata: []\n\nevent: log\rdata: {}\r\r";
        let mut frames = Vec::new();
        let mut parser = Parser::default();
        for byte in wire.as_bytes() {
            parser
                .push(std::slice::from_ref(byte), |frame| frames.push(frame))
                .unwrap();
        }
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0].kind, "status");
        assert_eq!(
            serde_json::from_str::<Value>(&frames[0].data).unwrap()["hostname"],
            "内网"
        );
        assert_eq!((&*frames[1].kind, &*frames[1].data), ("peers", "[]"));
        assert_eq!((&*frames[2].kind, &*frames[2].data), ("log", "{}"));
    }

    #[test]
    fn discards_events_without_data_and_waits_for_a_blank_line() {
        let mut frames = Vec::new();
        let mut parser = Parser::default();
        parser
            .push(b"event: ignored\n\nevent: login_url\ndata: {}\n", |frame| {
                frames.push(frame)
            })
            .unwrap();
        assert!(frames.is_empty());
        parser.push(b"\n", |frame| frames.push(frame)).unwrap();
        assert_eq!(
            frames,
            [Frame {
                kind: "login_url".into(),
                data: "{}".into()
            }]
        );
        assert_eq!(event_name("login_url"), Some("core://login-url"));
        assert_eq!(event_name("status"), Some("core://status"));
        assert_eq!(event_name("log"), Some("core://log"));
        assert_eq!(event_name("peers"), Some("core://peers"));
        assert_eq!(event_name("ignored"), None);
    }

    #[test]
    fn bounds_incomplete_frames() {
        let large = vec![b'x'; MAX_FRAME_BYTES + 1];
        assert!(Parser::default().push(&large, |_| unreachable!()).is_err());
    }
}
