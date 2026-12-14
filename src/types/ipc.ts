// HeadFacility IPC & Sidecar Interface Contract (v1)
// Strictly conforms to docs/ipc-contract.md Section 3, 4, 5, 6.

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
export type LogCategory = "system" | "tsnet" | "inbound" | "outbound" | "http_access";

export interface Profile {
  id: string;
  name: string;
  controlUrl: string;
  hostname: string;
  nodeMode: "single";
  proxyMode: ProxyMode;
  customProxyUrl: string;
  autoConnect: boolean;
  hasState: boolean;
  createdAt: string;
  updatedAt: string;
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
  authKey?: string;
}

export interface HttpRuleOptions {
  targetScheme: "http" | "https";
  hostHeaderOverride: string;
  preserveHost: boolean;
  passForwardedHeaders: boolean;
  enableAccessLog: boolean;
  insecureSkipVerify: boolean;
}

export interface UdpRuleOptions {
  idleTimeoutSec: number;
}

export interface InboundRule {
  id: string;
  profileId: string;
  name: string;
  enabled: boolean;
  protocol: InboundProtocol;
  /** Selected protocols. Legacy configs may omit this and only set `protocol`. */
  protocols?: InboundProtocol[];
  listenPort: number;
  /** Inclusive end of listen range; omitted or equal to listenPort means single port. */
  listenPortEnd?: number;
  targetHost: string;
  targetPort: number;
  /** Derived when synced; otherwise equal to targetPort or part of an equal-length range. */
  targetPortEnd?: number;
  /** Default true: target ports follow listen-range offsets. */
  targetPortSync?: boolean;
  httpOptions?: HttpRuleOptions;
  udpOptions?: UdpRuleOptions;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export type InboundRuleCreateRequest = Omit<InboundRule, "id" | "createdAt" | "updatedAt">;
export type InboundRuleUpdateRequest = Partial<InboundRule>;

export interface InboundRuleStatus {
  ruleId: string;
  listening: boolean;
  lastError: string;
  activeConnections: number;
  bytesIn: number;
  bytesOut: number;
  rateInBps: number;
  rateOutBps: number;
  targetReachable: boolean | null;
  lastProbeAt: string | null;
}

export interface OutboundProxyConfig {
  enabled: boolean;
  listenAddr: string;
}

export interface OutboundForwardRule {
  id: string;
  profileId: string;
  name: string;
  enabled: boolean;
  localBindAddr: string;
  remoteTarget: string;
  protocol: "tcp";
  note: string;
}

export type OutboundForwardCreateRequest = Omit<OutboundForwardRule, "id">;
export type OutboundForwardUpdateRequest = Partial<OutboundForwardRule>;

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
  relay: string;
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
  category: LogCategory;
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
  logRetentionLimit: number;
}

export interface NodeStatusSnapshot {
  activeProfileId: string | null;
  state: NodeState;
  lastError: string;
  loginUrl: string;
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

// Additional REST & Tauri Bridge Payloads

export interface OkResponse {
  ok: boolean;
}

export interface HealthResponse {
  ok: boolean;
  version: string;
}

export interface ProbeResult {
  reachable: boolean;
  latencyMs: number;
  error: string;
}

export interface ConfigImportResult {
  ok: boolean;
  importedProfiles: number;
  importedInbounds: number;
}

export interface SidecarState {
  running: boolean;
  version: string;
  pid: number | null;
  lastError: string | null;
}

export interface RestartSidecarResult {
  running: boolean;
  version: string;
  pid: number | null;
}

export interface LoginUrlEvent {
  profileId: string;
  url: string;
}

export type CoreHttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface CoreRequestPayload {
  method: CoreHttpMethod;
  path: string;
  body?: unknown;
}

export interface SaveTextFilePayload {
  defaultName: string;
  content: string;
  filterName: string;
  extensions: string[];
}

export interface OpenTextFilePayload {
  filterName: string;
  extensions: string[];
}

export interface SyncTrayStatePayload {
  state: NodeState;
  ip: string;
  hostname: string;
  proxyEnabled: boolean;
}

export interface LogQueryParams {
  limit?: number;
  level?: LogLevel | "";
  category?: LogCategory | "";
  ruleId?: string;
}
