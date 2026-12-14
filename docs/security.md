# HeadFacility Security Model & Threat Boundaries

HeadFacility is designed to minimize host attack surface by running entirely in userspace without kernel drivers, virtual network interfaces, or elevated privileges. This document outlines the security architecture, credential handling guarantees, operational trust boundaries, and vulnerability reporting process.

---

## 1. Least-Privilege Execution Model

- **No Administrator / Root Privileges**: Neither the Tauri desktop shell nor `headfacility-core` requires UAC elevation (Windows) or `sudo`/LaunchDaemon privileges (macOS).
- **No Kernel / TUN Modification**: Because `tsnet` runs a userspace WireGuard and gVisor TCP/IP stack, HeadFacility cannot hijack OS routing tables, DNS resolvers, or unrelated network interfaces.
- **No Headscale Admin API Key**: HeadFacility operates purely as a standard tailnet client. It never asks for or stores Headscale server-side Admin API keys.

---

## 2. Local IPC Authentication & Isolation

The Tauri Rust shell communicates with `headfacility-core` over HTTP/SSE on the loopback interface. To prevent unauthorized local processes or malicious web pages (DNS rebinding / CSRF) from controlling the sidecar:

1. **Loopback-Only Ephemeral Port**: `headfacility-core serve` binds strictly to `127.0.0.1:0` (never `0.0.0.0`).
2. **Ephemeral 32-Byte Bearer Token**: On every startup, the Go sidecar generates a cryptographically random 32-byte token (64-character hex string) and passes it exactly once over the private `stdout` pipe to the spawning Rust parent process.
3. **Strict Endpoint Enforcement**: Every route under `/api/v1/*`—including the SSE stream `GET /api/v1/events`—requires `Authorization: Bearer <token>` and rejects unauthenticated requests with HTTP `401`. Only `GET /api/v1/health` (which returns `{"ok":true,"version":"..."}`) is unauthenticated.
4. **No Token Exposure to WebView**: The Bearer token stays in Rust memory. Frontend code calls the Tauri `core_request` command; Rust injects the loopback port and `Authorization` header before forwarding to Go.
5. **No Persistent Token on Disk**: The token is never written to config files, environment variables, or logs, and is invalidated when the sidecar exits.

---

## 3. AuthKey Zero-Persistence Guarantee

When connecting a profile using a Headscale or Tailscale Pre-Auth Key (`ConnectRequest.authKey`):

- **Memory-Only Lifecycle**: The AuthKey is passed directly in the `POST /api/v1/profiles/{id}/connect` request body and handed to `tsnet.Server.AuthKey` in memory.
- **Never Written to Disk**: Profile configuration files do not contain an `authKey` field (`Profile` and `ConfigExportBundle` omit it by schema).
- **Never Logged**: Structured logs, HTTP access logs, and `stderr` output never record `authKey` values.
- **Node State Isolation**: After registration succeeds, `tsnet` persists only its standard encrypted/node-key state inside that profile's dedicated `state-dir` (`tailscaled.state`) under the OS user's private application data directory. Users can wipe a profile's node identity at any time via **Reset State** (`POST /api/v1/profiles/{id}/reset-state`) or by deleting the profile.

---

## 4. Sanitized Configuration Export & Diagnostics

HeadFacility provides two export endpoints explicitly designed to be safe for sharing or backup:

- **Config Export (`GET /api/v1/config/export`)**: Outputs a `ConfigExportBundle` containing app settings, profile metadata (`Omit<Profile, "hasState">`), inbound rules, and outbound configurations. It **never** includes `tailscaled.state`, private WireGuard keys, IPC tokens, or Pre-Auth Keys.
- **Diagnostic Export (`GET /api/v1/diagnostics/export`)**: Generates a sanitized JSON diagnostics report suitable for bug reports and troubleshooting, stripping sensitive tokens and credentials.

> [!NOTE]
> Exported configs still contain your Headscale `controlUrl`, node hostnames, internal target IPs/ports, and rule notes. Review the JSON before posting it in public issues if those internal details are sensitive.

---

## 5. Forwarding Trust Boundaries & Operational Guidance

HeadFacility bridges traffic between your tailnet and local/LAN endpoints. Keep the following trust boundaries in mind:

### Inbound Rules (Tailnet → Local/LAN)

- **Tailnet Access Control**: Any peer permitted by your Headscale ACL policy to reach your HeadFacility node on `listenPort` (or the configured `listenPort`–`listenPortEnd` range) can connect to the mapped `targetHost` port(s).
- **Localhost Trust Assumptions**: Many local development servers and admin panels assume `127.0.0.1` traffic is trusted and disable authentication. Before publishing a loopback service, either enable application-level authentication or restrict access in your Headscale ACLs (`acls`) to specific users/tags and ports.
- **LAN Pivoting**: Setting `targetHost` to a LAN IP (e.g. `192.168.1.10`) turns your HeadFacility node into a port-specific forwarder to that LAN host. Only expose intended ports.
- **HTTP `insecureSkipVerify`**: Enabling `insecureSkipVerify` on an HTTPS upstream rule disables TLS certificate verification between `headfacility-core` and the local/LAN upstream. Use it only for known self-signed local services.
- **TCP + HTTP Sniffing Boundary**: When both `tcp` and `http` are enabled on a rule, first-packet inspection is strictly bounded to **2 seconds** and **8 KiB**. Non-HTTP/1.x traffic (including TLS, HTTP/2, or timed-out connections) falls back to transparent TCP forwarding without applying `httpOptions` (such as `Host` overrides or HTTP access logging).
- **Inbound Resource Budgets**: To limit resource exhaustion from broad port ranges or UDP floods, each profile is capped at **128 TCP/HTTP** and **32 UDP** enabled inbound ports, and the running node enforces a shared cap of **1,024** concurrent UDP sessions across IPv4/IPv6 (rejecting new sessions while full).

### Outbound Tunnels (Local → Tailnet)

- **Loopback Binding**: The mixed SOCKS5/HTTP proxy defaults to `127.0.0.1:10808`, and remote port forwards default to `127.0.0.1:<port>`. Avoid changing bind addresses to `0.0.0.0` unless you intentionally want other devices on your physical LAN to tunnel into your tailnet through your machine.
- **Local Multi-User Hosts**: On shared workstations, any local process running under another account on the same machine can reach unauthenticated `127.0.0.1` proxy/forward ports while outbound tunnels are enabled. Keep outbound tunnels disabled when not in use.

---

## 6. Release Integrity & Verification

Every GitHub Release built by `.github/workflows/release.yml` includes a `SHA256SUMS.txt` checksum file covering all installers, portable archives, and `.dmg` images.

Verify downloads before installing:

```bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing
```

```powershell
# Windows PowerShell
Get-FileHash .\HeadFacility_*_x64-setup.exe -Algorithm SHA256
```

---

## 7. Reporting a Vulnerability

If you discover a security vulnerability in HeadFacility (such as IPC authentication bypass, secret leakage in logs/exports, or unintended network exposure):

1. **Do not open a public GitHub issue** with exploit details.
2. Use **GitHub Security Advisories** (Repository → **Security** → **Advisories** → **Report a vulnerability**) to disclose the issue privately.
3. Include the HeadFacility version, OS/architecture, reproduction steps, and impact assessment.

We aim to acknowledge security reports within 72 hours and coordinate a fix and disclosure timeline with the reporter.
