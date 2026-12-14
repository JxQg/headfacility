# HeadFacility IPC & Sidecar Interface Contract (v1)

本文档为 `headfacility-core`（Go Sidecar）、`src-tauri`（Tauri v2 Rust 壳）与 `src/`（React/TypeScript 前端）三方冻结的唯一接口契约。各并行工作流必须严格遵守字段名、路由、状态枚举与事件格式，不得私自更改。

---

## 1. Sidecar 进程启动与握手协议

### 1.1 二进制命名规范（Tauri externalBin）
- 基础名：`headfacility-core`
- 存放位置：`src-tauri/binaries/`
- 构建目标命名：
  - Windows x64: `headfacility-core-x86_64-pc-windows-msvc.exe`
  - macOS Apple Silicon: `headfacility-core-aarch64-apple-darwin`
  - macOS Intel: `headfacility-core-x86_64-apple-darwin`

### 1.2 CLI 子命令
```text
headfacility-core serve --data-dir <dir> [--listen 127.0.0.1:0] [--parent-pid <pid>]
headfacility-core run   --data-dir <dir> [--profile <profileId>]
headfacility-core version
```

### 1.3 `serve` 模式启动握手（Stdout 首行 JSON）
`headfacility-core serve` 绑定本地回环端口后，向 `stdout` 输出**单行 JSON**（随后 flush）：
```json
{
  "port": 54321,
  "token": "<64-char-hex-random-token>",
  "version": "0.1.0",
  "pid": 12345
}
```
- 除握手行外，所有运行日志输出至 `stderr`（不污染 `stdout`）。
- 鉴权：除 `GET /api/v1/health` 外，所有 HTTP 与 SSE 接口均须携带 Header：`Authorization: Bearer <token>`（SSE 亦可接受 Header，因由 Rust 代理连接，不暴露给未鉴权调用方）；未通过返回 HTTP `401`。
- 防孤儿退出：`serve` 模式持续监听 `os.Stdin` 读取直到 `io.EOF`（以及 `SIGINT`/`SIGTERM`），收到 EOF 后在 5 秒超时内优雅关闭所有转发监听器与 `tsnet.Server` 并退出。

---

## 2. 统一响应与错误格式

### 2.1 Go Core HTTP 响应
- 成功：HTTP `200`/`201`，直接返回对应 JSON 对象或数组。
- 失败：HTTP `4xx`/`5xx`，JSON 格式：
```json
{
  "code": "PORT_CONFLICT",
  "message": "TCP port 6768 is already in use by rule 'Orca'"
}
```

---

## 3. 核心数据结构（JSON Schema / TypeScript 对齐）

所有 JSON 字段统一采用 `camelCase`。

```ts
export type NodeState =
  | "stopped"
  | "starting"
  | "needs_login"
  | "running"
  | "stopping"
  | "error";

export type ProxyMode = "direct" | "custom";
export type InboundProtocol = "tcp" | "http" | "udp";
export type ThemeMode = "system" | "light" | "dark";
export type LanguageCode = "zh-CN" | "en-US";
export type LogLevel = "debug" | "info" | "warn" | "error";

export interface Profile {
  id: string;
  name: string;
  controlUrl: string;       // e.g. "[https://hs.jxqg.fun](https://hs.jxqg.fun)" or "" for official Tailscale
  hostname: string;         // e.g. "work-pc"
  nodeMode: "single";       // reserved for future "per-service" extension
  proxyMode: ProxyMode;     // default "direct" (ignores system HTTP proxy)
  customProxyUrl: string;   // used when proxyMode === "custom"
  autoConnect: boolean;
  hasState: boolean;        // read-only computed: whether tailscaled.state exists
  createdAt: string;        // RFC3339
  updatedAt: string;        // RFC3339
}

export interface ProfileUpsertRequest {
  name: string;
  controlUrl: string;
  hostname: string;
  proxyMode: ProxyMode;
  customProxyUrl?: string;
  autoConnect: boolean;
}

export interface ConnectRequest {
  authKey?: string;         // ephemeral in-memory only, NEVER persisted or logged
}

export interface HttpRuleOptions {
  targetScheme: "http" | "https";
  hostHeaderOverride: string;    // empty means use target host unless preserveHost is true
  preserveHost: boolean;
  passForwardedHeaders: boolean; // X-Forwarded-For / Proto / Host / X-Real-IP
  enableAccessLog: boolean;
  insecureSkipVerify: boolean;
}

export interface UdpRuleOptions {
  idleTimeoutSec: number;        // default 60
}

export interface InboundRule {
  id: string;
  profileId: string;
  name: string;
  enabled: boolean;
  protocol: InboundProtocol;
  protocols?: InboundProtocol[]; // nonempty if supplied; legacy payloads use `protocol`
  listenPort: number;            // 1..65535 on Tailnet node
  listenPortEnd?: number;        // inclusive end; omit/equal means single port
  targetHost: string;            // e.g. "127.0.0.1" or LAN IP
  targetPort: number;            // 1..65535
  targetPortEnd?: number;        // inclusive end; derived when synced
  targetPortSync?: boolean;      // default true: target ports follow listen offsets
  httpOptions?: HttpRuleOptions;
  udpOptions?: UdpRuleOptions;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface InboundRuleStatus {
  ruleId: string;
  listening: boolean;
  lastError: string;
  activeConnections: number;
  bytesIn: number;
  bytesOut: number;
  rateInBps: number;
  rateOutBps: number;
  targetReachable: boolean | null; // null = not probed yet
  lastProbeAt: string | null;
}

export interface OutboundProxyConfig {
  enabled: boolean;
  listenAddr: string;            // default "127.0.0.1:10808" (mixed SOCKS5 + HTTP)
}

export interface OutboundForwardRule {
  id: string;
  profileId: string;
  name: string;
  enabled: boolean;
  localBindAddr: string;         // e.g. "127.0.0.1:15432"
  remoteTarget: string;          // e.g. "home-nas:5432" or "100.64.0.10:5432"
  protocol: "tcp";               // reserved for future udp
  note: string;
}

export interface OutboundForwardStatus {
  ruleId: string;
  listening: boolean;
  lastError: string;
  activeConnections: number;
  bytesIn: number;
  bytesOut: number;
  rateInBps: number;
  rateOutBps: number;
}

export interface OutboundSnapshot {
  proxy: OutboundProxyConfig;
  proxyListening: boolean;
  proxyLastError: string;
  proxyActiveConnections: number;
  proxyBytesIn: number;
  proxyBytesOut: number;
  forwards: OutboundForwardRule[];
  forwardStatuses: Record<string, OutboundForwardStatus>;
}

export interface PeerInfo {
  id: string;
  hostname: string;
  dnsName: string;
  tailscaleIps: string[];
  os: string;
  online: boolean;
  direct: boolean;
  relay: string;                 // DERP region code e.g. "sha" or ""
  curAddr: string;
  rxBytes: number;
  txBytes: number;
  lastSeen: string;
}

export interface ActiveConnection {
  id: string;
  direction: "inbound" | "outbound_proxy" | "outbound_forward";
  ruleId: string;
  ruleName: string;
  protocol: InboundProtocol | "http_proxy" | "socks5";
  peerAddr: string;
  targetAddr: string;
  startedAt: string;
  bytesIn: number;
  bytesOut: number;
}

export interface LogEntry {
  id: number;
  timestamp: string;
  level: LogLevel;
  category: "system" | "tsnet" | "inbound" | "outbound" | "http_access";
  ruleId?: string;
  message: string;
  meta?: Record<string, string | number | boolean>;
}

export interface NetcheckDerpLatency {
  regionId: number;
  regionCode: string;
  regionName: string;
  latencyMs: number;
}

export interface NetcheckResult {
  checkedAt: string;
  udp: boolean;
  ipv4: boolean;
  ipv6: boolean;
  mappingVariesByDestIp: boolean | null;
  preferredDerpId: number;
  preferredDerpName: string;
  globalV4: string;
  derpLatencies: NetcheckDerpLatency[];
}

export interface AppSettings {
  language: LanguageCode;
  theme: ThemeMode;
  launchAtLogin: boolean;
  startMinimized: boolean;
  closeToTray: boolean;
  logRetentionLimit: number;     // default 2000
}

export interface NodeStatusSnapshot {
  activeProfileId: string | null;
  state: NodeState;
  lastError: string;
  loginUrl: string;              // populated when state === "needs_login"
  hostname: string;
  dnsName: string;
  tailscaleIps: string[];
  derpRegionCode: string;
  derpRegionName: string;
  derpLatencyMs: number | null;
  onlinePeersCount: number;
  totalBytesIn: number;
  totalBytesOut: number;
  totalRateInBps: number;
  totalRateOutBps: number;
  inboundStatuses: Record<string, InboundRuleStatus>;
  outbound: OutboundSnapshot;
  uptimeSec: number;
}

export interface MihomoSnippetResponse {
  controlDomain: string;
  yamlRules: string;
  jsOverrideSnippet: string;
}

export interface ConfigExportBundle {
  schemaVersion: 1;
  exportedAt: string;
  settings: AppSettings;
  profiles: Omit<Profile, "hasState">[];
  inbounds: InboundRule[];
  outboundProxyByProfile: Record<string, OutboundProxyConfig>;
  outboundForwards: OutboundForwardRule[];
}
```

---

## 4. Go Core REST API 路由冻结清单

基础前缀：`/api/v1`

| Method | Path | Request Body | Response Body | 说明 |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | - | `{"ok":true,"version":"0.1.0"}` | 健康检查（免鉴权） |
| `POST` | `/shutdown` | - | `{"ok":true}` | 优雅关闭核心进程 |
| `GET` | `/status` | - | `NodeStatusSnapshot` | 全局状态快照 |
| `GET` | `/profiles` | - | `Profile[]` | 获取全部 Profile |
| `POST` | `/profiles` | `ProfileUpsertRequest` | `Profile` | 创建 Profile |
| `PUT` | `/profiles/{id}` | `ProfileUpsertRequest` | `Profile` | 更新 Profile |
| `DELETE` | `/profiles/{id}` | - | `{"ok":true}` | 删除 Profile（含断开与状态清理） |
| `POST` | `/profiles/{id}/connect` | `ConnectRequest` | `NodeStatusSnapshot` | 启动并连接指定 Profile |
| `POST` | `/profiles/{id}/disconnect` | - | `NodeStatusSnapshot` | 断开当前连接 |
| `POST` | `/profiles/{id}/reset-state` | - | `{"ok":true}` | 清除该 Profile 的 `state-dir` 重新注册 |
| `GET` | `/inbounds?profileId={id}` | - | `InboundRule[]` | 获取入站规则列表 |
| `POST` | `/inbounds` | `Omit<InboundRule, "id"\|"createdAt"\|"updatedAt">` | `InboundRule` | 新增入站规则（已上线时立即生效） |
| `PUT` | `/inbounds/{id}` | `Partial<InboundRule>` | `InboundRule` | 修改入站规则（热重载监听） |
| `DELETE` | `/inbounds/{id}` | - | `{"ok":true}` | 删除入站规则（停止监听） |
| `POST` | `/inbounds/{id}/toggle` | `{"enabled":boolean}` | `InboundRule` | 单条规则启停 |
| `POST` | `/inbounds/{id}/probe` | - | `{"reachable":boolean,"latencyMs":number,"error":string}` | 探测目标端口可达性 |
| `GET` | `/outbound?profileId={id}` | - | `OutboundSnapshot` | 获取出站状态与规则 |
| `PUT` | `/outbound/proxy?profileId={id}` | `OutboundProxyConfig` | `OutboundSnapshot` | 开关或修改本地混合代理 |
| `POST` | `/outbound/forwards` | `Omit<OutboundForwardRule, "id">` | `OutboundForwardRule` | 新增远端端口本地映射 |
| `PUT` | `/outbound/forwards/{id}` | `Partial<OutboundForwardRule>` | `OutboundForwardRule` | 更新远端端口本地映射 |
| `DELETE` | `/outbound/forwards/{id}` | - | `{"ok":true}` | 删除远端端口本地映射 |
| `POST` | `/outbound/forwards/{id}/toggle` | `{"enabled":boolean}` | `OutboundForwardRule` | 启停单条本地映射 |
| `GET` | `/peers` | - | `PeerInfo[]` | 获取 Tailnet Peer 列表 |
| `GET` | `/connections` | - | `ActiveConnection[]` | 获取活跃连接明细 |
| `GET` | `/logs?limit=200&level=&category=&ruleId=` | - | `LogEntry[]` | 查询历史日志 |
| `DELETE` | `/logs` | - | `{"ok":true}` | 清空内存日志缓冲 |
| `POST` | `/diagnostics/netcheck` | - | `NetcheckResult` | 执行 Netcheck 诊断 |
| `GET` | `/diagnostics/export` | - | JSON 脱敏诊断报告 | 导出脱敏诊断包 |
| `GET` | `/settings` | - | `AppSettings` | 获取应用设置 |
| `PUT` | `/settings` | `AppSettings` | `AppSettings` | 更新应用设置 |
| `GET` | `/tools/mihomo-snippet?profileId={id}` | - | `MihomoSnippetResponse` | 生成 Mihomo/Clash 放行规则 |
| `GET` | `/config/export` | - | `ConfigExportBundle` | 导出脱敏配置 |
| `POST` | `/config/import` | `ConfigExportBundle` | `{"ok":true,"importedProfiles":number,"importedInbounds":number}` | 导入脱敏配置 |
| `GET` | `/events` | - | `text/event-stream` | SSE 实时事件流 |

### 4.1 入站规则兼容与映射

- 旧配置的单个 `protocol`、`listenPort` 和 `targetPort` 仍可读取。Core 返回和导出完整的 `protocols`，并保留 `protocol` 作为兼容字段（优先级为 `http`、`tcp`、`udp`）。`PUT` 只更新请求包含的字段：只传 `protocol` 会替换为单协议，只传 `listenPort` 会改为单个监听端口；同时传入对应的新字段时，以 `protocols` 或 `listenPortEnd` 为准。只传 `targetPort` 时，手动映射改为固定目标，同步映射重新计算结束端口。仅修改名称、启停或备注等字段不会改变协议和端口范围。
- 同步开启（默认）时，目标起始端口独立设置，监听 `start+i` 映射到 `targetPort+i`。`targetPortEnd` 由 Core 计算，超出 `65535` 时拒绝保存。取消同步后，省略 `targetPortEnd` 或将其设为 `targetPort` 表示所有监听端口转发至同一目标端口；否则目标范围必须与监听范围等长，逐端口映射。例如 `8080-8082` 可以映射到固定的 `9000`，或映射到 `9000-9002`，不能映射到 `9000-9001`。改变已手动映射的监听范围长度时，应同时提交有效的目标映射。
- 同一端口同时启用 `tcp` 与 `http` 时，Core 在 2 秒、8 KiB 内识别首条明文 HTTP/1.0 或 HTTP/1.1 请求行（含扩展方法，例如 `PROPFIND`）。匹配的连接进入 HTTP 反向代理并使用 `httpOptions`；TLS、HTTP/2、非 HTTP 连接以及在时限或字节上限内未匹配的连接走透明 TCP，已读取字节原样转发。仅启用 `http` 时不经过嗅探。
- 只有同一 Profile 内两条**已启用**规则在同一传输空间的监听区间重叠才返回 `409 PORT_CONFLICT`。TCP 和 HTTP 共用一个空间；UDP 独立。每个 Profile 最多可启用 128 个 TCP/HTTP 监听端口和 32 个 UDP 监听端口；同一端口上的 TCP+HTTP 只计一次。UDP 会话在整个节点（含 IPv4/IPv6）共享 1024 个名额，达到上限后暂不接受新会话。
- `POST /inbounds/{id}/probe` 只检查首个目标端口 `targetPort` 和一种传输协议：规则含 TCP 或 HTTP 时尝试建立 TCP 连接，否则发送 UDP 探测包并等待回复。结果不代表整个端口范围或其他协议可达，也不是 HTTP 应用层检查。

---

## 5. SSE 实时事件协议（`GET /api/v1/events`）

标准 SSE 格式：`event: <type>\ndata: <json>\n\n`

| Event Name | Payload | 频率/触发时机 |
| --- | --- | --- |
| `status` | `NodeStatusSnapshot` | 节点状态变更、规则启停、每秒流量更新（活跃时 1Hz） |
| `login_url` | `{"profileId":string,"url":string}` | 控制面返回交互式认证 URL 时 |
| `log` | `LogEntry` | 新系统日志或 HTTP 访问日志产生时 |
| `peers` | `PeerInfo[]` | Peer 列表显著变化或定时刷新时 |

---

## 6. Tauri v2 Commands 与前端事件桥接契约

为降低 Rust 壳与前端之间的样板耦合，采用**通用核心代理命令 + 原生系统命令**的组合：

### 6.1 Tauri `invoke` Commands

1. `core_request`: 转发任意 Go Core REST API 请求（由 Rust 注入 `127.0.0.1:<port>` 与 `Bearer <token>`）
   - 入参：`{ method: "GET" | "POST" | "PUT" | "DELETE", path: string, body?: unknown }`
   - 返回：`unknown`（解析后的 JSON）；失败时返回序列化错误字符串 `"<CODE>: <message>"`。
2. `get_sidecar_state`: 查询 Sidecar 健康与版本信息
   - 返回：`{ running: boolean, version: string, pid: number | null, lastError: string | null }`
3. `restart_sidecar`: 手动重启 Go Core Sidecar
   - 返回：`{ running: boolean, version: string, pid: number | null }`
4. `open_external_url`: 调用系统默认浏览器打开认证 URL 或文档链接
   - 入参：`{ url: string }`
5. `set_autostart`: 同步设置系统开机自启（调用 `tauri-plugin-autostart`）
   - 入参：`{ enabled: boolean }`
   - 返回：`boolean`
6. `get_autostart`: 读取当前系统开机自启状态
   - 返回：`boolean`
7. `copy_text`: 写入系统剪贴板
   - 入参：`{ text: string }`
8. `save_text_file`: 弹出系统保存对话框并写入文本（用于导出配置与诊断包）
   - 入参：`{ defaultName: string, content: string, filterName: string, extensions: string[] }`
   - 返回：`string | null`（保存路径，取消返回 `null`）
9. `open_text_file`: 弹出系统打开对话框并读取文本（用于导入配置）
   - 入参：`{ filterName: string, extensions: string[] }`
   - 返回：`string | null`（文件内容，取消返回 `null`）
10. `sync_tray_state`: 通知托盘刷新图标状态、节点 IP 与快捷规则菜单（Rust 也会在收到 SSE `status` 时自动同步）
    - 入参：`{ state: NodeState, ip: string, hostname: string, proxyEnabled: boolean }`

### 6.2 Tauri 推送至前端的 Events（`listen`）

- `core://status` → payload: `NodeStatusSnapshot`
- `core://login-url` → payload: `{ profileId: string, url: string }`
- `core://log` → payload: `LogEntry`
- `core://peers` → payload: `PeerInfo[]`
- `core://sidecar-state` → payload: `{ running: boolean, version: string, pid: number | null, lastError: string | null }`
