# HeadFacility

[English](./README.md) | [简体中文](./README.zh-CN.md)

**HeadFacility** 是一款面向 Windows 与 macOS 的纯用户态桌面应用，基于 Tailscale 官方 [`tsnet`](https://pkg.go.dev/tailscale.com/tsnet) 库构建。用于将本机或局域网服务发布到自建 [Headscale](https://github.com/juanfont/headscale)（或官方 Tailscale）虚拟内网，并按需提供轻量出站隧道——**零虚拟网卡（无 TUN）、不接管系统路由与 DNS、无需管理员权限**。

---

## 界面预览

| 浅色模式 | 深色模式 |
| --- | --- |
| ![HeadFacility 浅色模式](./docs/images/preview-light.png) | ![HeadFacility 深色模式](./docs/images/preview-dark.png) |

---

## 为什么选择 HeadFacility？

在同时运行 **Clash Verge**、**Bettbox** 或 **Mihomo** 等代理客户端的电脑上安装官方 Tailscale 客户端，常会遇到虚拟网卡冲突、路由表竞争或 Fake-IP DNS 回环问题。HeadFacility 将 `tsnet` 封装在由 Tauri v2 桌面壳托管的纯用户态 Sidecar（`headfacility-core`）进程中，不改动任何系统网络栈配置。

### HeadFacility 与官方 Tailscale 客户端对比

| 维度 | HeadFacility | 官方 Tailscale 客户端 |
| --- | --- | --- |
| **网络栈形态** | 纯用户态（`tsnet` + gVisor netstack） | 系统内核 / TUN 虚拟网卡 |
| **运行权限** | 普通用户即可（免 UAC / 免 `sudo`） | 需管理员 / root 权限运行系统服务 |
| **系统路由与 DNS** | 完全不修改（零接管） | 修改系统路由表并接管 MagicDNS / Split DNS |
| **与 Clash / Mihomo 共存** | 天然无冲突；默认忽略系统 HTTP 代理直连控制面 | 易与 TUN 模式、路由表和 Fake-IP 产生冲突 |
| **核心定位** | 本机/局域网端口发布（TCP/HTTP/UDP）与按需出站隧道 | 全设备三层组网、子网路由、出口节点（Exit Node） |
| **出站访问方式** | 手动开启本地混合代理（SOCKS5/HTTP，默认 `127.0.0.1:10808`）与远端端口本地映射 | 系统级透明直连任意 `100.64.x.x` 地址 |
| **多控制面切换** | 原生多 Profile 管理，各自隔离 `state-dir` 状态目录 | 单守护进程通常仅维持单个活跃登录态 |
| **适用场景** | 想把本机开发/家庭服务安全暴露给内网设备，或按需访问远端节点，且不想动本机网络环境 | 需要系统级透明三层访问、全应用 MagicDNS 或出口节点 |

---

## 核心功能

- **零侵入单节点多端口模型**：每个活跃 Profile 仅注册 1 个 `tsnet` 节点（1 个 `100.64.x.x` IP 与域名），所有入站发布与出站隧道复用同一节点。
- **入站多协议与端口范围**：单条入站规则支持多选 `TCP`、`HTTP`、`UDP`，并支持单端口或闭区间端口范围（如 `8080-8090`）。同端口同时启用 `TCP` 与 `HTTP` 时，通过首包嗅探（2 秒 / 8 KiB 上限）将明文 HTTP/1.0–1.1 请求分流至 HTTP 反向代理，其余流量回退透明 TCP 转发。目标端口默认按偏移同步映射，也可关闭同步改为固定单目标端口或等长目标范围；内置端口区间重叠冲突校验、资源预算（单 Profile 最多 128 个 TCP/HTTP 端口、32 个 UDP 端口），并向后兼容旧版单协议/单端口配置。
- **TCP 透明转发**：将本机（`127.0.0.1`）或局域网可达的 TCP 服务直接暴露到 Tailnet 节点端口，实时展示活跃连接数与收发速率。
- **HTTP 反向代理**：内置 HTTP/HTTPS 反向代理，支持 WebSocket 升级、`Host` 请求头覆写或透传、`X-Forwarded-*` / `X-Real-IP` 注入、自签名上游证书跳过校验及结构化 HTTP 访问日志。
- **UDP 会话转发**：带状态的 UDP 转发器，支持自定义空闲会话超时时间（默认 `60s`），单节点共享 1024 个活跃 UDP 会话上限。
- **按需轻量出站隧道**：
  - **本地混合代理**：一键开启 SOCKS5 + HTTP 混合代理（默认监听 `127.0.0.1:10808`），不改动系统代理设置。
  - **远端端口本地映射**：将 Tailnet 远端服务（如 `home-nas:5432` 或 `100.64.0.10:5432`）映射至本地回环端口（如 `127.0.0.1:15432`）。
  - **在线 Peer 列表**：查看节点 IP、DNS 名称、直连或 DERP 中继状态及流量统计。
- **多 Profile Headscale 管理**：支持多个 Headscale 服务器与官方 Tailscale 并存，状态目录相互隔离；支持 Pre-Auth Key 与交互式浏览器登录两种认证方式。
- **二维码分享**：为已发布的服务生成可扫码访问的二维码，便于同内网手机或平板快速打开。
- **Mihomo / Clash 共存助手**：根据当前 Profile 的控制面域名一键生成 YAML 直连规则与 JS 覆写片段。
- **桌面体验**：系统托盘菜单随应用动态同步语言（`zh-CN` / `en-US`）与深浅色状态图标，支持关闭最小化到托盘、可选开机静默自启、中英文切换、明暗主题、Netcheck 网络诊断及脱敏配置导入导出。

---

## 快速开始

### 1. 下载与安装

前往 [GitHub Releases](../../releases) 下载对应平台安装包：

- **Windows (x64)**：NSIS 安装包（`.exe`）、MSI 安装包（`.msi`）或绿色便携版（`.zip`）。
- **macOS (Apple Silicon / Intel)**：`.dmg` 镜像（`aarch64-apple-darwin` / `x86_64-apple-darwin`）。

> **macOS 首次启动提示（Ad-hoc 签名版本）**
>
> 若当前 Release 未配置 Apple Developer ID 正式签名证书，构建产物将使用 Ad-hoc 签名。将应用拖入 `/Applications` 后若触发 Gatekeeper 拦截，在终端执行一次以下命令清除隔离属性即可正常打开：
>
> ```bash
> xattr -cr /Applications/HeadFacility.app
> ```

### 2. 接入 Headscale

1. 在 **Profile 管理** 中新建配置：
   - **Control URL**：填写 Headscale 地址（如 `https://hs.example.com`）；留空则接入官方 Tailscale。
   - **Hostname**：节点在 Tailnet 中的主机名（如 `work-pc`）。
   - **代理模式**：默认保持 **Direct（直连）**，忽略系统 HTTP 代理。
2. 点击 **连接**，任选一种认证方式：
   - **Pre-Auth Key**：在 Headscale 服务端通过 `headscale preauthkeys create --user <user>` 生成密钥并粘贴到连接弹窗。该密钥仅在注册期间驻留内存，**绝不落盘、绝不写入日志**。
   - **交互式浏览器登录**：AuthKey 留空直接连接，状态进入 `needs_login` 后界面会给出认证链接，在浏览器打开并在 Headscale 服务端（或 Headplane 面板）完成节点注册即可。

### 3. 发布本机服务

1. 进入 **入站规则**，点击 **新建规则**。
2. 多选协议（`TCP` / `HTTP` / `UDP`；同时启用 `TCP` 与 `HTTP` 时自动按首包嗅探分流），填写 Tailnet 监听端口或端口范围（如 `8080` 或 `8080-8090`），以及本机目标地址和起始端口（例如 `127.0.0.1:8080`，默认按偏移同步目标端口，也可取消同步指定固定端口或等长范围）。
3. 启用规则后立即热重载监听，无需重启节点。可使用 **目标探测（Probe）** 校验本地服务连通性，并通过 **二维码** 快速分享访问地址。

### 4. 与 Clash Verge / Bettbox / Mihomo 共存指南

HeadFacility 默认使用 `proxyMode: "direct"` 忽略系统 HTTP 代理。若本机同时开启了 **Clash Verge**、**Bettbox** 或 **Mihomo** 的 TUN 模式与 Fake-IP：

1. 在 HeadFacility 中打开 **工具 → Mihomo / Clash 放行规则**，选择当前 Profile。
2. 复制生成的 **YAML 规则** 或 **JS 覆写脚本**（包含控制面域名 `DIRECT` 放行与 `fake-ip-filter`）。
3. 将其粘贴到 Clash Verge / Bettbox 的覆写配置中，避免 Headscale 控制面与 DERP 流量进入代理回环。
4. 若所在网络环境必须经由上游代理才能访问控制面，可将对应 Profile 的代理模式切换为 **Custom（自定义）** 并填写 `customProxyUrl`。

---

## 架构概览

```mermaid
flowchart LR
    UI["React + TypeScript 前端<br/>(Tauri WebView)"]
    Rust["Tauri v2 Rust 壳<br/>(托盘、自启、对话框、IPC 代理)"]
    Go["headfacility-core (Go Sidecar)<br/>127.0.0.1:随机端口 + Bearer Token"]
    Tsnet["内嵌 tsnet<br/>(用户态 WireGuard + gVisor)"]
    Headscale["Headscale / Tailnet<br/>(控制面 + DERP + Peers)"]
    Local["本机 / 局域网服务<br/>(TCP / HTTP / UDP)"]
    Client["本机客户端应用<br/>(SOCKS5/HTTP 混合代理 :10808<br/>与远端端口本地映射)"]

    UI <-->|"Tauri invoke / core://* 事件"| Rust
    Rust <-->|"HTTP REST + SSE (/api/v1)<br/>stdin EOF 看门狗"| Go
    Go <--> Tsnet
    Tsnet <-->|"加密 WireGuard / DERP"| Headscale
    Go -->|"入站转发 / 反向代理"| Local
    Client -->|"出站隧道"| Go
```

更深入的技术设计与安全边界说明，请参阅 [docs/architecture.md](./docs/architecture.md)、[docs/security.md](./docs/security.md) 以及接口冻结契约 [docs/ipc-contract.md](./docs/ipc-contract.md)。

---

## 从源码构建

### 环境依赖

- **Go** `1.24+`（或配置 `GOTOOLCHAIN=auto` 自动拉取对应工具链）
- **Rust** stable 工具链（含 `cargo` 与 `clippy`）
- **Node.js** `22+` 与 **pnpm** `10+`
- **平台 WebView**：Windows 10/11 需安装 WebView2 Runtime（Windows 11 默认内置）；macOS 需安装 Xcode Command Line Tools

### 构建与开发命令

```bash
# 1. 安装前端与 Tauri CLI 依赖
pnpm install --frozen-lockfile

# 2. 编译 Go Sidecar 至 src-tauri/binaries/
node scripts/build-core.mjs

# 3. 启动桌面端开发模式
pnpm tauri dev

# 4. 构建生产安装包
pnpm tauri build
```

运行测试与静态检查：

```bash
# Go Core 检查与竞态测试
cd core && go vet ./... && go test -v -race ./...

# 前端类型检查与构建
pnpm run typecheck && pnpm run build

# Rust Clippy 与单元测试（需先构建 sidecar 与前端 dist）
cd src-tauri && cargo clippy --all-targets -- -D warnings && cargo test
```

---

## 参与贡献与安全

- 提交 PR 前请先阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。
- 安全模型与漏洞上报流程请参阅 [docs/security.md](./docs/security.md)。
- 本项目采用 [MIT License](./LICENSE) 开源协议。
