# HeadFacility Technical Architecture

This document describes the internal architecture of **HeadFacility**, its process boundaries, bootstrap handshake, anti-orphan lifecycle management, single-node multi-port networking model, proxy isolation, and data flows. All interfaces align with the frozen contract in [docs/ipc-contract.md](./ipc-contract.md).

---

## 1. Layered System Overview

HeadFacility splits responsibilities cleanly across three layers so that networking remains pure Go (`tsnet`), OS integration remains lightweight Rust (Tauri v2), and the UI stays declarative TypeScript/React:

| Layer | Component | Responsibility |
| --- | --- | --- |
| **Presentation** | `src/` (React + TypeScript in WebView) | State rendering, rule/profile management forms, QR code rendering, real-time charts & log viewer |
| **Desktop Shell** | `src-tauri/` (Tauri v2 Rust) | Spawning & supervising `headfacility-core`, injecting IPC auth headers, proxying SSE to Tauri events, system tray, autostart, native file dialogs, clipboard |
| **Networking Core** | `core/` (`headfacility-core`, Go + `tsnet`) | Embedded userspace WireGuard/Tailnet node, TCP/HTTP/UDP inbound engines, SOCKS5/HTTP outbound proxy, remote port local mapping, Netcheck, config persistence |

```mermaid
flowchart TB
    subgraph Desktop["Desktop Application Process (Tauri v2)"]
        UI["React / TypeScript UI"]
        Bridge["Rust IPC Proxy & Event Bridge<br/>(core_request, core://* events)"]
        Native["Native OS Integrations<br/>(Tray, Autostart, Dialogs, Clipboard)"]
        UI <--> Bridge
        UI <--> Native
    end

    subgraph Sidecar["Go Sidecar Process (headfacility-core)"]
        API["Localhost HTTP + SSE API<br/>(127.0.0.1:random, /api/v1)"]
        Watchdog["Anti-Orphan Watchdog<br/>(stdin EOF + SIGINT/SIGTERM)"]
        Store["Profile & Rule Store<br/>(isolated state-dir per profile)"]
        Inbound["Inbound Engines<br/>(TCP / HTTP+WS / UDP)"]
        Outbound["Outbound Engines<br/>(Mixed SOCKS5/HTTP + Local Forwards)"]
        Tsnet["[tailscale.com/tsnet](https://tailscale.com/tsnet)<br/>(gVisor Netstack + WireGuard)"]

        API <--> Store
        API <--> Inbound
        API <--> Outbound
        Inbound <--> Tsnet
        Outbound <--> Tsnet
    end

    Bridge <-->|"HTTP/1.1 + Bearer Token + SSE"| API
    Bridge -.->|"stdin pipe kept open"| Watchdog
    Tsnet <-->|"Control Plane / DERP / Peer P2P"| Tailnet["Headscale / Tailscale Network"]
```

---

## 2. Sidecar Bootstrap Handshake

`headfacility-core` is bundled as a Tauri `externalBin` under `src-tauri/binaries/` using target-triple naming:

- `headfacility-core-x86_64-pc-windows-msvc.exe`
- `headfacility-core-aarch64-apple-darwin`
- `headfacility-core-x86_64-apple-darwin`

When the Tauri Rust shell starts, it launches the sidecar via:

```text
headfacility-core serve --data-dir <app-data-dir> --listen 127.0.0.1:0 --parent-pid <rust-pid>
```

### Handshake Sequence

```mermaid
sequenceDiagram
    participant UI as React UI
    participant Rust as Tauri Rust Shell
    participant Go as headfacility-core (Sidecar)

    Rust->>Go: Spawn `serve --data-dir ... --listen 127.0.0.1:0 --parent-pid <pid>`
    Note over Rust,Go: Rust holds stdin pipe open; reads stdout & stderr
    Go->>Go: Generate 32-byte random Bearer token (64-char hex)
    Go->>Go: Bind TCP listener on 127.0.0.1:0 (OS-assigned ephemeral port)
    Go-->>Rust: stdout line 1: {"port":54321,"token":"...","version":"0.1.0","pid":12345}
    Note over Go: All subsequent logs go exclusively to stderr
    Rust->>Go: GET /api/v1/events (Authorization: Bearer <token>)
    Go-->>Rust: text/event-stream (status, login_url, log, peers)
    Rust-->>UI: Emit core://sidecar-state & core://status
    UI->>Rust: invoke("core_request", { method, path, body })
    Rust->>Go: HTTP request to 127.0.0.1:<port>/api/v1/... + Bearer token
    Go-->>Rust: JSON response
    Rust-->>UI: Parsed JSON
```

Key design properties:

1. **Zero Port Collisions**: Binding `127.0.0.1:0` guarantees the sidecar never fails to start because of a hard-coded port conflict.
2. **Clean `stdout` Channel**: Only the single handshake JSON line is written to `stdout` and flushed immediately. All structured operational logs go to `stderr` so framing is never corrupted.
3. **Token Encapsulation**: The 64-char hex Bearer token is stored solely in Rust process memory. The WebView never reads the token directly; all API traffic flows through the generic `core_request` Tauri command, and SSE events are forwarded by Rust to WebView listeners (`core://status`, `core://login-url`, `core://log`, `core://peers`, `core://sidecar-state`).
4. **Sidecar Supervision**: `get_sidecar_state` and `restart_sidecar` allow the UI to observe sidecar health and perform clean recovery if needed.

---

## 3. Anti-Orphan Lifecycle & Graceful Shutdown

Desktop apps can terminate normally (Quit from tray) or abnormally (crash, Task Manager kill, OS logout). To ensure `headfacility-core` never lingers as an orphan process holding ports or active `tsnet` sessions, HeadFacility uses a dual shutdown mechanism:

1. **Graceful API Shutdown**: On normal application exit, the Rust shell invokes `POST /api/v1/shutdown` and waits briefly for exit.
2. **`stdin` EOF Watchdog (Primary Anti-Orphan Guard)**: While running in `serve` mode, `headfacility-core` continuously reads `os.Stdin` in a dedicated goroutine until `io.EOF`. Because the Rust parent keeps the child's `stdin` pipe open for its entire lifetime, the OS kernel automatically closes the write end and delivers `EOF` the moment the parent process terminates—even after `SIGKILL` or a crash.
3. **OS Signals**: `SIGINT` and `SIGTERM` trigger the same shutdown context (supporting standalone CLI usage via `headfacility-core run` or `serve`).

Upon receiving any shutdown trigger, the sidecar executes a bounded **5-second graceful shutdown**:

- Closes all inbound TCP/HTTP/UDP listeners and outbound proxy/forward listeners.
- Drains or terminates active proxy sessions.
- Calls `tsnet.Server.Close()` to cleanly disconnect from the control plane and DERP relays.
- Exits with status `0`.

---

## 4. Single-Node Multi-Port Model & Multi-Node Roadmap

### Current Model (`nodeMode: "single"`)

Each `Profile` owns an isolated state directory under `<data-dir>` containing its `tailscaled.state`. When a profile connects:

- Exactly **one** `tsnet.Server` instance is started for the active profile.
- The computer appears as **one** node in Headscale/Tailscale with a single `100.64.x.x` IP and hostname (e.g. `work-pc`).
- All enabled `InboundRule` entries bind distinct non-overlapping port ranges on that single `tsnet.Server` (`listenPort`–`listenPortEnd`, where `tcp` and `http` share the TCP transport space and `udp` listens independently). Before binding, a node-wide `forward.Budget` (`core/internal/forward/budget.go`) reserves per-profile port quotas (up to **128 TCP/HTTP** ports and **32 UDP** ports); if any port or transport in a rule's range fails to bind, all already-bound listeners are closed and the reserved quota is rolled back atomically.
- All outbound features (`OutboundProxyConfig` mixed SOCKS5/HTTP proxy and `OutboundForwardRule` local port forwards) reuse the same `tsnet.Server.Dial` function.

Why single-node first?

- **Low Resource Footprint**: One WireGuard control loop, one DERP connection, minimal memory and goroutine overhead.
- **Clean Headscale Inventory**: Publishing 10 local services does not clutter Headscale / Headplane with 10 virtual machines.
- **Hot-Reloadable Rules**: Adding, editing, toggling, or deleting inbound rules only starts or stops the corresponding listener without restarting `tsnet`.

### Multi-Node Roadmap (`nodeMode: "per-service"`)

The `Profile.nodeMode` field is intentionally included in `docs/ipc-contract.md` (`"single"`, reserved for `"per-service"`). Future versions can optionally spawn isolated `tsnet.Server` instances per service when distinct hostnames, independent Tailscale ACL tags, or port-80/443 virtual hosting per service are required.

---

## 5. Data Flows

### 5.1 Inbound Service Publishing

```mermaid
flowchart LR
    Peer["Remote Tailnet Peer<br/>(Phone / Laptop / Server)"]
    TsnetL["tsnet Listeners<br/>100.64.x.x:listenPort..End<br/>(Budget + Atomic Rollback)"]
    Sniff{"TCP + HTTP?<br/>First-Packet Sniff<br/>(2s / 8 KiB)"}
    TCP["TCP Transparent Proxy<br/>io.Copy bidirectional + metrics"]
    HTTP["HTTP/HTTPS Reverse Proxy<br/>Host override, X-Forwarded-*,<br/>WebSocket upgrade, Access Log"]
    UDP["UDP Session Forwarder<br/>Per-peer NAT table (1,024 cap),<br/>idleTimeoutSec (default 60s)"]
    Target["Local / LAN Target<br/>targetHost:mappedPort"]

    Peer -->|"WireGuard / DERP"| TsnetL
    TsnetL -->|"tcp only"| TCP --> Target
    TsnetL -->|"http only"| HTTP --> Target
    TsnetL -->|"tcp + http"| Sniff
    Sniff -->|"HTTP/1.0–1.1"| HTTP
    Sniff -->|"other / timeout"| TCP
    TsnetL -->|"udp"| UDP --> Target
```

- **Multi-Protocol & First-Packet Sniffing (`core/internal/forward/sniff.go`)**: A rule can enable any combination of `tcp`, `http`, and `udp`. When `tcp` and `http` coexist on the same port, the listener inspects up to **8 KiB** within **2 seconds** for a plaintext `HTTP/1.0` or `HTTP/1.1` request line (including extension methods such as `PROPFIND`). Matched connections replay the buffered prefix into the HTTP reverse proxy (applying `httpOptions`); TLS, HTTP/2, non-HTTP traffic, server-first protocols, and connections hitting the time/byte limit replay the buffered bytes into transparent TCP forwarding.
- **Port Ranges & Target Mapping (`core/internal/forward/forward.go`)**: Inclusive ranges (`listenPort`–`listenPortEnd`) bind one listener per port. By default (`targetPortSync: true`), `listenPort + i` maps to `targetPort + i`; with sync disabled, all listen ports can target a single fixed `targetPort` or an equal-length manual target range.
- **Resource Governance (`core/internal/forward/budget.go`, `udp.go`)**: Enabled rules are bounded per profile to **128 TCP/HTTP** ports (a port with both `tcp` and `http` counts once) and **32 UDP** ports. UDP forwarding shares a node-wide cap of **1,024 active sessions** across IPv4 and IPv6 (dropping new sessions while full), and UDP listeners automatically rebind if the node's Tailnet IPs change.
- **Live Telemetry**: Every inbound rule tracks `listening`, `lastError`, `activeConnections`, `bytesIn`, `bytesOut`, `rateInBps`, and `rateOutBps`, streamed at up to `1 Hz` via SSE `status` events while active.
- **Target Probing**: `POST /api/v1/inbounds/{id}/probe` performs a quick local dial check against the first `targetPort` only (TCP when `tcp` or `http` is enabled, otherwise an empty UDP probe) before debugging tailnet connectivity.

### 5.2 On-Demand Outbound Tunnels

```mermaid
flowchart LR
    App1["Browser / CLI / IDE"] -->|"SOCKS5 or HTTP CONNECT"| Mixed["Mixed Local Proxy<br/>127.0.0.1:10808"]
    App2["DB Client / SSH"] -->|"TCP"| Fwd["Local Port Forward<br/>127.0.0.1:15432"]
    Mixed -->|"tsnet.Dial(ctx, tcp, remote)"| TsnetD["tsnet.Server.Dial"]
    Fwd -->|"tsnet.Dial(ctx, tcp, remoteTarget)"| TsnetD
    TsnetD -->|"WireGuard / DERP"| Remote["Remote Tailnet Peer<br/>(e.g. home-nas:5432)"]
```

- Both outbound mechanisms are strictly **opt-in** and bind to loopback (`127.0.0.1`) by default.
- HeadFacility never modifies Windows Registry / macOS `networksetup` system proxy settings.

---

## 6. Proxy Isolation & Coexistence with Clash / Mihomo

When users run system-wide proxies (Clash Verge, Bettbox, Mihomo), Go's default `http.ProxyFromEnvironment` would route `tsnet`'s control-plane HTTPS calls and DERP WebSocket/HTTPS handshakes through the local proxy—often causing DNS Fake-IP loops or TLS failures.

HeadFacility isolates `tsnet` transport behavior per profile:

- **`proxyMode: "direct"` (Default)**: Configures `tsnet` / HTTP transports to ignore system proxy environment variables (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`) so control-plane and DERP connections go straight to the network.
- **`proxyMode: "custom"`**: Routes control-plane/DERP traffic explicitly through the user-specified `customProxyUrl` (useful in restricted corporate networks).
- **Mihomo / Clash Rule Generator**: `GET /api/v1/tools/mihomo-snippet?profileId={id}` extracts the profile's `controlDomain` and produces ready-to-use `yamlRules` and `jsOverrideSnippet` blocks so TUN-mode proxy clients bypass Fake-IP and proxy routing for the Headscale domain.
