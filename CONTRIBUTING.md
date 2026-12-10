# Contributing to HeadFacility

Thank you for your interest in contributing to HeadFacility! This guide covers the local development setup, repository layout, interface contracts, and verification gates required before opening a pull request.

---

## Prerequisites

| Tool | Version / Requirement | Notes |
| --- | --- | --- |
| **Go** | `1.24+` (matched to `core/go.mod`) | Set `GOTOOLCHAIN=auto` to let Go download the exact toolchain if needed |
| **Rust** | Stable toolchain (`rustc`, `cargo`, `clippy`) | Install via [rustup](https://rustup.rs/) |
| **Node.js** | `22+` | LTS recommended |
| **pnpm** | `10+` | Workspace package manager (`corepack enable`) |
| **Windows WebView** | Microsoft Edge WebView2 Runtime + MSVC Build Tools | Preinstalled on Windows 11; install Desktop Development with C++ workload |
| **macOS WebView** | Xcode Command Line Tools (`xcode-select --install`) | Uses native WKWebView |

---

## Repository Layout

```text
.
├── .github/workflows/   # CI and Release GitHub Actions workflows
├── core/                # Go sidecar (`headfacility-core`) embedding [tailscale.com/tsnet](https://tailscale.com/tsnet)
├── src-tauri/           # Tauri v2 Rust desktop shell (IPC proxy, tray, autostart, dialogs)
│   └── binaries/        # Compiled sidecar binaries (externalBin target-triple naming)
├── src/                 # React + TypeScript frontend UI
├── scripts/             # Build helpers (e.g. scripts/build-core.mjs)
└── docs/                # IPC contract, architecture, and security documentation
```

---

## Interface Contract (`docs/ipc-contract.md`)

HeadFacility enforces a strict three-way contract between the Go sidecar (`core/`), the Rust shell (`src-tauri/`), and the frontend (`src/`). **Read [docs/ipc-contract.md](./docs/ipc-contract.md) before changing any API route, JSON field, SSE event, or Tauri command.**

Key contract invariants:

- **Sidecar naming** under `src-tauri/binaries/`:
  - Windows x64: `headfacility-core-x86_64-pc-windows-msvc.exe`
  - macOS Apple Silicon: `headfacility-core-aarch64-apple-darwin`
  - macOS Intel: `headfacility-core-x86_64-apple-darwin`
- **CLI subcommands**: `serve`, `run`, `version`.
- **Handshake**: `headfacility-core serve` prints a single JSON line (`port`, `token`, `version`, `pid`) to `stdout` and sends all operational logs to `stderr`.
- **Field naming**: All JSON payloads use `camelCase`.
- **Authentication**: Every `/api/v1/*` route except `GET /api/v1/health` requires `Authorization: Bearer <token>`.
- **Secret hygiene**: `ConnectRequest.authKey` is ephemeral in-memory only and must never be persisted, logged, or exported.

If a feature requires extending the contract, update `docs/ipc-contract.md` in the same PR and keep Go, Rust, and TypeScript definitions synchronized.

---

## Local Development Workflow

```bash
# 1. Install JavaScript dependencies
pnpm install --frozen-lockfile

# 2. Build the Go sidecar for your host platform
node scripts/build-core.mjs

# 3. Launch the Tauri desktop app with hot-reloading frontend
pnpm tauri dev
```

### Running `headfacility-core` Standalone

You can test the Go sidecar independently without launching the desktop UI:

```bash
cd core
go run ./cmd/headfacility-core version
go run ./cmd/headfacility-core serve --data-dir ./tmp-data --listen 127.0.0.1:0
```

---

## Required Pre-PR Verification Gates

Every pull request must pass the same checks enforced by `.github/workflows/ci.yml`:

1. **Go Core**:
   ```bash
   cd core
   go vet ./...
   go test -v -race ./...
   ```
2. **Frontend**:
   ```bash
   pnpm install --frozen-lockfile
   pnpm run typecheck
   pnpm run build
   ```
3. **Tauri Rust** (requires sidecar binary in `src-tauri/binaries/` and frontend `dist/`):
   ```bash
   node scripts/build-core.mjs
   pnpm run build
   cd src-tauri
   cargo clippy --all-targets -- -D warnings
   cargo test
   ```

---

## Pull Request Guidelines

- Keep PRs focused on a single feature, bug fix, or documentation improvement.
- Use clear, imperative commit messages (e.g. `feat(core): add UDP idle timeout sweep`, `fix(ui): handle needs_login URL copy`).
- Never commit compiled binaries in `src-tauri/binaries/`, real `tailscaled.state` files, or Pre-Auth Keys.
- Include test coverage for new forwarding logic, config migrations, or API endpoints.
