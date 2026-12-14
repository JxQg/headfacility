# HeadFacility

[English](./README.md) | [简体中文](./README.zh-CN.md)

**HeadFacility** is a pure-userspace desktop application for Windows and macOS built on Tailscale's [`tsnet`](https://pkg.go.dev/tailscale.com/tsnet) library. It publishes local or LAN services into your self-hosted [Headscale](https://github.com/juanfont/headscale) (or official Tailscale) tailnet and provides on-demand outbound tunneling—**with no virtual network adapter (TUN), no OS routing or DNS takeover, and no administrator privileges required**.

---

## Interface Preview

| Light Mode | Dark Mode |
| --- | --- |
| ![HeadFacility Light Mode](./docs/images/preview-light.png) | ![HeadFacility Dark Mode](./docs/images/preview-dark.png) |

---

## Why HeadFacility?

Running the official Tailscale client alongside proxy tools such as **Clash Verge**, **Bettbox**, or **Mihomo** often causes TUN adapter conflicts, routing table races, or Fake-IP DNS loops. HeadFacility embeds `tsnet` inside a single userspace sidecar (`headfacility-core`) managed by a lightweight Tauri v2 desktop shell, leaving your host networking stack completely untouched.

### HeadFacility vs. Official Tailscale Client

| Dimension | HeadFacility | Official Tailscale Client |
| --- | --- | --- |
| **Network Stack** | Pure userspace (`tsnet` + gVisor netstack) | OS kernel/TUN virtual network interface |
| **Privileges Required** | Standard user (no UAC / no `sudo`) | Administrator / root (`tailscaled` service) |
| **System Routes & DNS** | Untouched (zero takeover) | Modifies routing table and MagicDNS / split DNS |
| **Clash / Mihomo / VPN Coexistence** | Conflict-free by design; ignores system HTTP proxy by default | Prone to TUN, route, and Fake-IP DNS conflicts |
| **Primary Use Case** | Publishing local/LAN ports (TCP/HTTP/UDP) to tailnet & selective outbound access | Full-device L3 mesh VPN, subnet router, exit node |
| **Outbound Access** | On-demand local mixed SOCKS5/HTTP proxy (`127.0.0.1:10808`) & local port forwards | Transparent OS-wide access to any `100.64.x.x` IP |
| **Multi-Control-Plane Switching** | First-class multi-profile management with isolated state directories | Single active login per host daemon |
| **When to Choose** | You want to expose local dev/home services or dial specific tailnet hosts without touching host networking | You need transparent OS-level L3 routing, MagicDNS for all apps, or an exit node |

---

## Core Features

- **Zero-Intrusion Single-Node Architecture**: Registers one `tsnet` node per active profile (one `100.64.x.x` IP and tailnet hostname) and multiplexes all inbound listeners and outbound tunnels over it.
- **Multi-Protocol Inbound Rules & Port Ranges**: Select any combination of `TCP`, `HTTP`, and `UDP` per rule across a single port or an inclusive port range (e.g., `8080-8090`). When `TCP` and `HTTP` share a port, first-packet sniffing (2s / 8 KiB limit) routes plaintext HTTP/1.0–1.1 requests to the HTTP reverse proxy and forwards all other traffic as transparent TCP. Target ports sync by offset by default or can be switched to a fixed single port or equal-length manual range, with per-profile port budgets (128 TCP/HTTP, 32 UDP), overlap conflict checks, and backward compatibility for legacy single-protocol/single-port configs.
- **TCP Transparent Forwarding**: Expose local or LAN TCP services (`127.0.0.1` or reachable LAN IPs) directly on your tailnet node port(s) with live connection count and byte-rate metrics.
- **HTTP Reverse Proxy**: Built-in HTTP/HTTPS reverse proxy with WebSocket upgrade support, configurable `Host` header override or preservation, `X-Forwarded-*` / `X-Real-IP` injection, optional TLS skip-verify for self-signed upstreams, and structured HTTP access logs.
- **UDP Session Forwarding**: Stateful UDP forwarding with configurable idle session timeout (default `60s`) and a node-wide cap of 1,024 active UDP sessions.
- **On-Demand Outbound Tunnels**:
  - **Mixed Local Proxy**: One-click SOCKS5 + HTTP proxy (default `127.0.0.1:10808`) that dials through your tailnet without modifying OS proxy settings.
  - **Remote Port Local Mapping**: Map remote tailnet endpoints (e.g., `home-nas:5432` or `100.64.0.10:5432`) to local loopback ports (e.g., `127.0.0.1:15432`).
  - **Online Peer Directory**: Inspect peer IPs, DNS names, direct vs. DERP relay status, and traffic counters.
- **Multi-Profile Headscale Support**: Maintain separate profiles for different Headscale servers or official Tailscale, each with isolated `tailscaled.state` storage, Pre-Auth Key login, or interactive browser login URL.
- **QR Code Sharing**: Generate scannable QR codes for published HTTP/TCP endpoints so mobile devices on the same tailnet can open them immediately.
- **Mihomo / Clash Coexistence Helper**: Generate ready-to-paste YAML rules and JavaScript override snippets for your Headscale control domain so control-plane and DERP traffic stays direct.
- **Desktop Ergonomics**: System tray menu dynamically syncs language (`en-US` / `zh-CN`) and light/dark status icons with the app, plus close-to-tray, optional silent launch at login, bilingual UI, light/dark/system themes, Netcheck diagnostics, and sanitized config/diagnostics export.

---

## Quick Start

### 1. Download & Install

Download the latest release for your platform from [GitHub Releases](../../releases):

- **Windows (x64)**: NSIS installer (`.exe`), MSI installer (`.msi`), or portable `.zip`.
- **macOS (Apple Silicon & Intel)**: `.dmg` disk image (`aarch64-apple-darwin` / `x86_64-apple-darwin`).

> **macOS First-Launch Note (Ad-Hoc Signed Builds)**
>
> Release builds created without an Apple Developer ID certificate are ad-hoc signed. If macOS Gatekeeper reports that `HeadFacility.app` is damaged or from an unidentified developer, clear the quarantine attribute once after dragging it to `/Applications`:
>
> ```bash
> xattr -cr /Applications/HeadFacility.app
> ```

### 2. Connect to Headscale

1. Open **Profiles** and create a new profile:
   - **Control URL**: Your Headscale URL (e.g. `https://hs.example.com`). Leave empty to use official Tailscale.
   - **Hostname**: Desired node name in the tailnet (e.g. `work-pc`).
   - **Proxy Mode**: Keep **Direct** (default) so `tsnet` bypasses system HTTP proxies.
2. Click **Connect** and choose an authentication method:
   - **Pre-Auth Key**: Generate a reusable or one-off key on your Headscale server (`headscale preauthkeys create --user <user>`) and paste it into the Connect dialog. The key is held in memory only during registration and is **never written to disk or logs**.
   - **Interactive Browser Login**: Leave the AuthKey field empty. HeadFacility transitions to `needs_login` and presents the Headscale authentication URL—open it in your browser and register the node key on your Headscale server (or via Headplane).

### 3. Publish a Local Service

1. Go to **Inbound Rules** and click **Add Rule**.
2. Select one or more protocols (`TCP`, `HTTP`, `UDP`; combining `TCP` + `HTTP` enables automatic first-packet sniffing), set a tailnet **Listen Port** or range (e.g. `8080` or `8080-8090`), and enter the local **Target Host** and **Target Port** (e.g. `127.0.0.1:8080`, synced by offset by default or switchable to a fixed port / manual range).
3. Enable the rule—listeners hot-reload immediately without restarting the node. Use **Probe** to verify local target reachability and **QR Code** to share the tailnet URL.

### 4. Coexistence with Clash Verge / Bettbox / Mihomo

HeadFacility ignores system HTTP proxies by default (`proxyMode: "direct"`). If you run **Clash Verge**, **Bettbox**, or **Mihomo** in TUN mode with Fake-IP enabled:

1. Open **Tools → Mihomo / Clash Coexistence** in HeadFacility and select your active profile.
2. Copy the generated **YAML rules** or **JS override snippet** (`DIRECT` rule + `fake-ip-filter` for your Headscale control domain and tailnet domain).
3. Apply it in Clash Verge / Bettbox profile overrides so your Headscale control plane and DERP traffic never enter a proxy loop.
4. If your environment requires routing control-plane traffic through an upstream proxy, switch the profile's **Proxy Mode** to **Custom** and specify `customProxyUrl`.

---

## Architecture Overview

```mermaid
flowchart LR
    UI["React + TypeScript UI<br/>(Tauri WebView)"]
    Rust["Tauri v2 Rust Shell<br/>(Tray, Autostart, Dialogs, IPC Proxy)"]
    Go["headfacility-core (Go Sidecar)<br/>127.0.0.1:random + Bearer Token"]
    Tsnet["Embedded tsnet<br/>(Userspace WireGuard + gVisor)"]
    Headscale["Headscale / Tailnet<br/>(Control Plane + DERP + Peers)"]
    Local["Local / LAN Services<br/>(TCP / HTTP / UDP)"]
    Client["Local Apps<br/>(SOCKS5/HTTP Proxy :10808<br/>& Local Port Forwards)"]

    UI <-->|"Tauri invoke / core://* events"| Rust
    Rust <-->|"HTTP REST + SSE (/api/v1)<br/>stdin EOF watchdog"| Go
    Go <--> Tsnet
    Tsnet <-->|"Encrypted WireGuard / DERP"| Headscale
    Go -->|"Inbound Forward / Reverse Proxy"| Local
    Client -->|"Outbound Tunnel"| Go
```

For full technical details, see [docs/architecture.md](./docs/architecture.md), [docs/security.md](./docs/security.md), and the frozen IPC specification in [docs/ipc-contract.md](./docs/ipc-contract.md).

---

## Build from Source

### Prerequisites

- **Go** `1.24+` (or any Go with `GOTOOLCHAIN=auto`)
- **Rust** stable toolchain (`cargo`, `clippy`)
- **Node.js** `22+` and **pnpm** `10+`
- **Platform WebView**: WebView2 Runtime on Windows 10/11 (preinstalled on Windows 11); Xcode Command Line Tools on macOS

### Commands

```bash
# 1. Install frontend and Tauri CLI dependencies
pnpm install --frozen-lockfile

# 2. Build the Go sidecar into src-tauri/binaries/
node scripts/build-core.mjs

# 3. Start the desktop app in development mode
pnpm tauri dev

# 4. Build production installers
pnpm tauri build
```

To run tests and static checks:

```bash
# Go Core tests
cd core && go vet ./... && go test -v -race ./...

# Frontend typecheck & build
pnpm run typecheck && pnpm run build

# Rust Clippy & unit tests (after building sidecar & frontend dist)
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test
```

---

## Contributing & Security

- Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a pull request.
- Review [docs/security.md](./docs/security.md) for the security model and vulnerability disclosure process.
- Licensed under the [MIT License](./LICENSE).
