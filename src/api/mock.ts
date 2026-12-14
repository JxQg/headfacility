import type {
  ActiveConnection,
  AppSettings,
  ConfigExportBundle,
  ConfigImportResult,
  ConnectRequest,
  CoreRequestPayload,
  HealthResponse,
  InboundRule,
  InboundRuleCreateRequest,
  InboundRuleStatus,
  InboundRuleUpdateRequest,
  LogEntry,
  LoginUrlEvent,
  MihomoSnippetResponse,
  NetcheckResult,
  NodeStatusSnapshot,
  OkResponse,
  OpenTextFilePayload,
  OutboundForwardCreateRequest,
  OutboundForwardRule,
  OutboundForwardStatus,
  OutboundForwardUpdateRequest,
  OutboundProxyConfig,
  OutboundSnapshot,
  PeerInfo,
  ProbeResult,
  Profile,
  ProfileUpsertRequest,
  RestartSidecarResult,
  SaveTextFilePayload,
  SidecarState,
  SyncTrayStatePayload,
} from "@/types/ipc";
import {
  checkInboundPortBudget,
  effectiveProtocols,
  findInboundConflict,
  formatPortRange,
  primaryProtocol,
  resolveTargetRange,
} from "../utils/inbound.ts";

type EventMap = {
  "core://status": NodeStatusSnapshot;
  "core://login-url": LoginUrlEvent;
  "core://log": LogEntry;
  "core://peers": PeerInfo[];
  "core://sidecar-state": SidecarState;
};

type EventName = keyof EventMap;
type Listener<T> = (payload: T) => void;

const nowIso = () => new Date().toISOString();
const agoIso = (sec: number) => new Date(Date.now() - sec * 1000).toISOString();

function validateProxyUrl(proxyMode: "direct" | "custom", raw?: string): string {
  if (proxyMode === "direct") return "";
  const trimmed = (raw ?? "").trim();
  if (!trimmed) {
    throw new Error("INVALID_REQUEST: customProxyUrl must be an HTTP(S) proxy URL");
  }
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    throw new Error("INVALID_REQUEST: customProxyUrl must be an HTTP(S) proxy URL");
  }
  if (
    (u.protocol !== "http:" && u.protocol !== "https:") ||
    !u.hostname ||
    (u.pathname !== "" && u.pathname !== "/") ||
    u.search !== "" ||
    u.hash !== ""
  ) {
    throw new Error("INVALID_REQUEST: customProxyUrl must be an HTTP(S) proxy URL");
  }
  return trimmed;
}

function sanitizeProxyUrlForExport(raw: string): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return "";
    }
    u.username = "";
    u.password = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}`;
}

function normalizeInbound(rule: InboundRule): InboundRule {
  if (rule.protocols !== undefined && (rule.protocols.length === 0 || rule.protocols.some(
    (p) => p !== "tcp" && p !== "http" && p !== "udp",
  ))) {
    throw new Error("INVALID_REQUEST: Invalid inbound protocol");
  }
  const protocols = effectiveProtocols(rule);
  if (!protocols.length) throw new Error("INVALID_REQUEST: Invalid inbound protocol");
  const start = rule.listenPort;
  const end = rule.listenPortEnd || start;
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > 65535) {
    throw new Error("INVALID_REQUEST: Invalid listen port range");
  }
  const targetPortSync = rule.targetPortSync !== false;
  const target = resolveTargetRange({ start, end }, rule.targetPort, rule.targetPortEnd || undefined, targetPortSync);
  if (typeof target === "string") {
    const message = {
      errPortRange: "Invalid target port range",
      errTargetRangeLength: "Manual target must be a single port or match the listen range length",
      errSyncedTargetOverflow: "Synced target port range exceeds 65535",
    }[target];
    throw new Error(`INVALID_REQUEST: ${message}`);
  }
  return {
    ...rule,
    protocol: primaryProtocol(protocols),
    protocols,
    listenPortEnd: end,
    targetPortEnd: target.end,
    targetPortSync,
    httpOptions: protocols.includes("http") ? rule.httpOptions : undefined,
    udpOptions: protocols.includes("udp") ? rule.udpOptions : undefined,
  };
}

class MockCoreRuntime {
  private listeners: { [K in EventName]: Set<Listener<EventMap[K]>> } = {
    "core://status": new Set(),
    "core://login-url": new Set(),
    "core://log": new Set(),
    "core://peers": new Set(),
    "core://sidecar-state": new Set(),
  };

  private timer: number | null = null;
  private logSeq = 100;
  private autostart = false;

  private sidecar: SidecarState = {
    running: true,
    version: "0.1.1-preview",
    pid: 28416,
    lastError: null,
  };

  private settings: AppSettings = {
    language: "zh-CN",
    theme: "system",
    launchAtLogin: false,
    startMinimized: false,
    closeToTray: true,
    logRetentionLimit: 2000,
  };

  private profiles: Profile[] = [
    {
      id: "prof_hs_main",
      name: "Headscale 自建控制面",
      controlUrl: "https://hs.jxqg.fun",
      hostname: "work-pc",
      nodeMode: "single",
      proxyMode: "direct",
      customProxyUrl: "",
      autoConnect: true,
      hasState: true,
      createdAt: agoIso(86400 * 14),
      updatedAt: agoIso(3600 * 3),
    },
    {
      id: "prof_ts_official",
      name: "Official Tailscale",
      controlUrl: "",
      hostname: "work-pc-ts",
      nodeMode: "single",
      proxyMode: "custom",
      customProxyUrl: "http://127.0.0.1:7897",
      autoConnect: false,
      hasState: false,
      createdAt: agoIso(86400 * 5),
      updatedAt: agoIso(86400 * 2),
    },
  ];

  private inbounds: InboundRule[] = [
    {
      id: "in_orca_ws",
      profileId: "prof_hs_main",
      name: "Orca Gateway",
      enabled: true,
      protocol: "tcp",
      listenPort: 6768,
      targetHost: "127.0.0.1",
      targetPort: 6768,
      note: "移动端 Orca 配对与实时控制通道",
      createdAt: agoIso(86400 * 10),
      updatedAt: agoIso(7200),
    },
    {
      id: "in_vite_admin",
      profileId: "prof_hs_main",
      name: "内部报表开发预览",
      enabled: true,
      protocol: "http",
      listenPort: 8080,
      targetHost: "127.0.0.1",
      targetPort: 5173,
      httpOptions: {
        targetScheme: "http",
        hostHeaderOverride: "",
        preserveHost: false,
        passForwardedHeaders: true,
        enableAccessLog: true,
        insecureSkipVerify: false,
      },
      note: "前端联调 HTTP 反向代理",
      createdAt: agoIso(86400 * 6),
      updatedAt: agoIso(1800),
    },
    {
      id: "in_erp_lan",
      profileId: "prof_hs_main",
      name: "ERP 局域网测试库",
      enabled: true,
      protocol: "tcp",
      listenPort: 1433,
      targetHost: "192.168.11.170",
      targetPort: 1433,
      note: "转发公司内网 SQL Server 测试实例",
      createdAt: agoIso(86400 * 4),
      updatedAt: agoIso(900),
    },
    {
      id: "in_udp_dns",
      profileId: "prof_hs_main",
      name: "内网 DNS 透传",
      enabled: false,
      protocol: "udp",
      listenPort: 5353,
      targetHost: "192.168.11.170",
      targetPort: 53,
      udpOptions: {
        idleTimeoutSec: 45,
      },
      note: "按需开启 UDP 内部解析转发",
      createdAt: agoIso(86400 * 2),
      updatedAt: agoIso(300),
    },
  ];

  private inboundStatuses: Record<string, InboundRuleStatus> = {
    in_orca_ws: {
      ruleId: "in_orca_ws",
      listening: true,
      lastError: "",
      activeConnections: 2,
      bytesIn: 14_820_410,
      bytesOut: 42_115_904,
      rateInBps: 18_432,
      rateOutBps: 52_224,
      targetReachable: true,
      lastProbeAt: agoIso(25),
    },
    in_vite_admin: {
      ruleId: "in_vite_admin",
      listening: true,
      lastError: "",
      activeConnections: 1,
      bytesIn: 3_214_590,
      bytesOut: 19_884_211,
      rateInBps: 4_096,
      rateOutBps: 29_696,
      targetReachable: true,
      lastProbeAt: agoIso(25),
    },
    in_erp_lan: {
      ruleId: "in_erp_lan",
      listening: true,
      lastError: "",
      activeConnections: 0,
      bytesIn: 842_100,
      bytesOut: 1_904_320,
      rateInBps: 0,
      rateOutBps: 0,
      targetReachable: false,
      lastProbeAt: agoIso(120),
    },
    in_udp_dns: {
      ruleId: "in_udp_dns",
      listening: false,
      lastError: "",
      activeConnections: 0,
      bytesIn: 12_840,
      bytesOut: 18_290,
      rateInBps: 0,
      rateOutBps: 0,
      targetReachable: null,
      lastProbeAt: null,
    },
  };

  private outboundProxyByProfile: Record<string, OutboundProxyConfig> = {
    prof_hs_main: {
      enabled: true,
      listenAddr: "127.0.0.1:10808",
    },
    prof_ts_official: {
      enabled: false,
      listenAddr: "127.0.0.1:10808",
    },
  };

  private outboundForwards: OutboundForwardRule[] = [
    {
      id: "out_nas_pg",
      profileId: "prof_hs_main",
      name: "Home NAS PostgreSQL",
      enabled: true,
      localBindAddr: "127.0.0.1:15432",
      remoteTarget: "100.64.0.10:5432",
      protocol: "tcp",
      note: "直连家中 NAS 数据库",
    },
    {
      id: "out_sha_ssh",
      profileId: "prof_hs_main",
      name: "上海 BGP 管理节点",
      enabled: false,
      localBindAddr: "127.0.0.1:22022",
      remoteTarget: "tencent-sha-bgp:22",
      protocol: "tcp",
      note: "通过 Tailnet 隧道访问 SSH",
    },
  ];

  private forwardStatuses: Record<string, OutboundForwardStatus> = {
    out_nas_pg: {
      ruleId: "out_nas_pg",
      listening: true,
      lastError: "",
      activeConnections: 1,
      bytesIn: 2_450_112,
      bytesOut: 6_180_420,
      rateInBps: 3_072,
      rateOutBps: 11_264,
    },
    out_sha_ssh: {
      ruleId: "out_sha_ssh",
      listening: false,
      lastError: "",
      activeConnections: 0,
      bytesIn: 0,
      bytesOut: 0,
      rateInBps: 0,
      rateOutBps: 0,
    },
  };

  private peers: PeerInfo[] = [
    {
      id: "peer_xiaomi",
      hostname: "xiaomi-17-pro",
      dnsName: "xiaomi-17-pro.tailnet.internal.",
      tailscaleIps: ["100.64.0.18"],
      os: "android",
      online: true,
      direct: true,
      relay: "sha",
      curAddr: "223.104.212.44:41641",
      rxBytes: 18_420_311,
      txBytes: 51_024_900,
      lastSeen: nowIso(),
    },
    {
      id: "peer_nas",
      hostname: "home-nas",
      dnsName: "home-nas.tailnet.internal.",
      tailscaleIps: ["100.64.0.10"],
      os: "linux",
      online: true,
      direct: true,
      relay: "sha",
      curAddr: "116.228.91.12:41641",
      rxBytes: 88_120_004,
      txBytes: 34_902_110,
      lastSeen: nowIso(),
    },
    {
      id: "peer_sha",
      hostname: "tencent-sha-bgp",
      dnsName: "tencent-sha-bgp.tailnet.internal.",
      tailscaleIps: ["100.64.0.1"],
      os: "linux",
      online: true,
      direct: false,
      relay: "sha",
      curAddr: "",
      rxBytes: 4_120_880,
      txBytes: 3_812_400,
      lastSeen: nowIso(),
    },
    {
      id: "peer_mac",
      hostname: "macbook-air",
      dnsName: "macbook-air.tailnet.internal.",
      tailscaleIps: ["100.64.0.23"],
      os: "macOS",
      online: false,
      direct: false,
      relay: "hkg",
      curAddr: "",
      rxBytes: 912_400,
      txBytes: 1_240_100,
      lastSeen: agoIso(5400),
    },
  ];

  private logs: LogEntry[] = [
    {
      id: 94,
      timestamp: agoIso(180),
      level: "info",
      category: "system",
      message: "headfacility-core started (preview mock runtime)",
      meta: { version: "0.1.1-preview", pid: 28416 },
    },
    {
      id: 95,
      timestamp: agoIso(175),
      level: "info",
      category: "tsnet",
      message: "Connected to control plane https://hs.jxqg.fun as work-pc (100.64.0.12)",
      meta: { derp: "sha", latencyMs: 14 },
    },
    {
      id: 96,
      timestamp: agoIso(170),
      level: "info",
      category: "inbound",
      ruleId: "in_orca_ws",
      message: "TCP listener active on tailnet :6768 -> 127.0.0.1:6768",
    },
    {
      id: 97,
      timestamp: agoIso(120),
      level: "warn",
      category: "inbound",
      ruleId: "in_erp_lan",
      message: "Target health probe timed out for 192.168.11.170:1433 (dial tcp i/o timeout)",
    },
    {
      id: 98,
      timestamp: agoIso(42),
      level: "info",
      category: "outbound",
      message: "Local mixed proxy listening on 127.0.0.1:10808 (SOCKS5 + HTTP)",
    },
    {
      id: 99,
      timestamp: agoIso(15),
      level: "info",
      category: "http_access",
      ruleId: "in_vite_admin",
      message: "GET /api/dashboard/summary 200 18ms (100.64.0.18 -> 127.0.0.1:5173)",
      meta: { status: 200, durationMs: 18 },
    },
  ];

  private status: NodeStatusSnapshot;

  constructor() {
    this.status = this.buildStatus("prof_hs_main", "running");
    this.startTicker();
  }

  private buildOutboundSnapshot(profileId: string | null): OutboundSnapshot {
    const pid = profileId ?? this.profiles[0]?.id ?? "";
    const proxy = this.outboundProxyByProfile[pid] ?? { enabled: false, listenAddr: "127.0.0.1:10808" };
    const forwards = this.outboundForwards.filter((f) => f.profileId === pid);
    const forwardStatuses: Record<string, OutboundForwardStatus> = {};
    for (const f of forwards) {
      forwardStatuses[f.id] = this.forwardStatuses[f.id] ?? {
        ruleId: f.id,
        listening: false,
        lastError: "",
        activeConnections: 0,
        bytesIn: 0,
        bytesOut: 0,
        rateInBps: 0,
        rateOutBps: 0,
      };
    }
    const running = this.status ? this.status.state === "running" : true;
    return {
      proxy: { ...proxy },
      proxyListening: running && proxy.enabled,
      proxyLastError: "",
      proxyActiveConnections: running && proxy.enabled ? 2 : 0,
      proxyBytesIn: 5_410_220,
      proxyBytesOut: 12_880_940,
      forwards: forwards.map((f) => ({ ...f })),
      forwardStatuses,
    };
  }

  private buildStatus(profileId: string | null, state: NodeStatusSnapshot["state"]): NodeStatusSnapshot {
    const profile = this.profiles.find((p) => p.id === profileId) ?? null;
    const isRunning = state === "running";
    const outbound = this.buildOutboundSnapshot(profileId);
    const inboundStatuses: Record<string, InboundRuleStatus> = {};
    let totalIn = outbound.proxyBytesIn;
    let totalOut = outbound.proxyBytesOut;
    let rateIn = 0;
    let rateOut = 0;
    for (const rule of this.inbounds.filter((r) => r.profileId === profileId)) {
      const st = this.inboundStatuses[rule.id] ?? {
        ruleId: rule.id,
        listening: false,
        lastError: "",
        activeConnections: 0,
        bytesIn: 0,
        bytesOut: 0,
        rateInBps: 0,
        rateOutBps: 0,
        targetReachable: null,
        lastProbeAt: null,
      };
      const effective: InboundRuleStatus = {
        ...st,
        listening: isRunning && rule.enabled,
        rateInBps: isRunning && rule.enabled ? st.rateInBps : 0,
        rateOutBps: isRunning && rule.enabled ? st.rateOutBps : 0,
        activeConnections: isRunning && rule.enabled ? st.activeConnections : 0,
      };
      inboundStatuses[rule.id] = effective;
      totalIn += effective.bytesIn;
      totalOut += effective.bytesOut;
      rateIn += effective.rateInBps;
      rateOut += effective.rateOutBps;
    }
    if (isRunning && outbound.proxy.enabled) {
      rateIn += 6_400;
      rateOut += 14_800;
    }
    for (const st of Object.values(outbound.forwardStatuses)) {
      totalIn += st.bytesIn;
      totalOut += st.bytesOut;
      if (isRunning && st.listening) {
        rateIn += st.rateInBps;
        rateOut += st.rateOutBps;
      }
    }

    return {
      activeProfileId: profile?.id ?? null,
      state,
      lastError: "",
      loginUrl:
        state === "needs_login"
          ? `${profile?.controlUrl || "https://login.tailscale.com"}/register/mkey:9f28b7a4c1d0e8f5a2b3`
          : "",
      hostname: profile?.hostname ?? "",
      dnsName: profile ? `${profile.hostname}.tailnet.internal.` : "",
      tailscaleIps: isRunning ? ["100.64.0.12"] : [],
      derpRegionCode: isRunning ? "sha" : "",
      derpRegionName: isRunning ? "Shanghai BGP (Custom)" : "",
      derpLatencyMs: isRunning ? 14 : null,
      onlinePeersCount: isRunning ? this.peers.filter((p) => p.online).length : 0,
      totalBytesIn: totalIn,
      totalBytesOut: totalOut,
      totalRateInBps: rateIn,
      totalRateOutBps: rateOut,
      inboundStatuses,
      outbound,
      uptimeSec: isRunning ? 4820 : 0,
    };
  }

  private startTicker() {
    if (this.timer !== null || typeof window === "undefined") return;
    this.timer = window.setInterval(() => {
      if (this.status.state !== "running") return;
      this.status.uptimeSec += 1;
      let rateIn = 0;
      let rateOut = 0;
      for (const rule of this.inbounds.filter((r) => r.profileId === this.status.activeProfileId)) {
        const st = this.inboundStatuses[rule.id];
        if (!st) continue;
        if (rule.enabled && st.activeConnections > 0) {
          const deltaIn = Math.floor(2048 + Math.random() * 24_000);
          const deltaOut = Math.floor(6144 + Math.random() * 58_000);
          st.bytesIn += deltaIn;
          st.bytesOut += deltaOut;
          st.rateInBps = deltaIn;
          st.rateOutBps = deltaOut;
          rateIn += deltaIn;
          rateOut += deltaOut;
        } else {
          st.rateInBps = 0;
          st.rateOutBps = 0;
        }
      }
      if (this.status.outbound.proxyListening) {
        const pIn = Math.floor(1024 + Math.random() * 9000);
        const pOut = Math.floor(2048 + Math.random() * 16000);
        this.status.outbound.proxyBytesIn += pIn;
        this.status.outbound.proxyBytesOut += pOut;
        rateIn += pIn;
        rateOut += pOut;
      }
      this.status.totalBytesIn += rateIn;
      this.status.totalBytesOut += rateOut;
      this.status.totalRateInBps = rateIn;
      this.status.totalRateOutBps = rateOut;
      this.status.derpLatencyMs = 12 + Math.floor(Math.random() * 6);
      this.status.inboundStatuses = { ...this.inboundStatuses };
      this.emit("core://status", structuredClone(this.status));
    }, 1000);
  }

  private emit<K extends EventName>(event: K, payload: EventMap[K]) {
    for (const cb of this.listeners[event]) {
      cb(payload);
    }
  }

  private pushLog(entry: Omit<LogEntry, "id" | "timestamp">) {
    const full: LogEntry = {
      id: ++this.logSeq,
      timestamp: nowIso(),
      ...entry,
    };
    this.logs.push(full);
    if (this.logs.length > this.settings.logRetentionLimit) {
      this.logs = this.logs.slice(-this.settings.logRetentionLimit);
    }
    this.emit("core://log", full);
  }

  subscribe<K extends EventName>(event: K, cb: Listener<EventMap[K]>): () => void {
    this.listeners[event].add(cb);
    return () => {
      this.listeners[event].delete(cb);
    };
  }

  async getSidecarState(): Promise<SidecarState> {
    return { ...this.sidecar };
  }

  async restartSidecar(): Promise<RestartSidecarResult> {
    this.sidecar = { ...this.sidecar, running: true, pid: 28416 + Math.floor(Math.random() * 900), lastError: null };
    this.emit("core://sidecar-state", { ...this.sidecar });
    this.pushLog({ level: "info", category: "system", message: `Sidecar restarted (pid=${this.sidecar.pid})` });
    return { running: this.sidecar.running, version: this.sidecar.version, pid: this.sidecar.pid };
  }

  async getAutostart(): Promise<boolean> {
    return this.autostart;
  }

  async setAutostart(enabled: boolean): Promise<boolean> {
    this.autostart = enabled;
    this.settings.launchAtLogin = enabled;
    return this.autostart;
  }

  async copyText(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text).catch(() => undefined);
    }
  }

  async openExternalUrl(url: string): Promise<void> {
    window.open(url, "_blank", "noopener,noreferrer");
  }

  async saveTextFile(payload: SaveTextFilePayload): Promise<string | null> {
    const blob = new Blob([payload.content], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = payload.defaultName;
    a.click();
    URL.revokeObjectURL(url);
    return payload.defaultName;
  }

  async openTextFile(_payload: OpenTextFilePayload): Promise<string | null> {
    return new Promise((resolve) => {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".json,application/json";
      input.onchange = async () => {
        const file = input.files?.[0];
        if (!file) {
          resolve(null);
          return;
        }
        const text = await file.text();
        resolve(text);
      };
      input.oncancel = () => resolve(null);
      input.click();
    });
  }

  async syncTrayState(_payload: SyncTrayStatePayload): Promise<void> {
    // No-op in browser preview
  }

  private validateInbound(candidate: InboundRule, rules = this.inbounds) {
    const conflict = findInboundConflict(candidate, rules, candidate.id);
    if (conflict) {
      const ports = formatPortRange(conflict.start, conflict.end);
      throw new Error(`PORT_CONFLICT: ${conflict.transport} port ${ports} is already in use by rule '${conflict.rule.name}'`);
    }
    const budget = checkInboundPortBudget(candidate, rules, candidate.id);
    if (budget) {
      throw new Error(`INVALID_REQUEST: At most ${budget.limit} ${budget.transport} inbound ports may be enabled per profile`);
    }
  }
  async request<T>({ method, path, body }: CoreRequestPayload): Promise<T> {
    const url = new URL(path.startsWith("http") ? path : `http://local${path}`);
    const p = url.pathname.replace(/^\/api\/v1/, "");
    const q = url.searchParams;

    if (method === "GET" && p === "/health") {
      return { ok: true, version: this.sidecar.version } as HealthResponse as T;
    }
    if (method === "POST" && p === "/shutdown") {
      return { ok: true } as OkResponse as T;
    }
    if (method === "GET" && p === "/status") {
      return structuredClone(this.status) as T;
    }
    if (method === "GET" && p === "/profiles") {
      return structuredClone(this.profiles) as T;
    }
    if (method === "POST" && p === "/profiles") {
      const req = body as ProfileUpsertRequest;
      const proxyMode = req.proxyMode === "custom" ? "custom" : "direct";
      const customProxyUrl = validateProxyUrl(proxyMode, req.customProxyUrl);
      const item: Profile = {
        id: makeId("prof"),
        name: req.name,
        controlUrl: req.controlUrl,
        hostname: req.hostname,
        nodeMode: "single",
        proxyMode,
        customProxyUrl,
        autoConnect: Boolean(req.autoConnect),
        hasState: false,
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      this.profiles.push(item);
      this.outboundProxyByProfile[item.id] = { enabled: false, listenAddr: "127.0.0.1:10808" };
      this.pushLog({ level: "info", category: "system", message: `Created profile '${item.name}'` });
      return structuredClone(item) as T;
    }
    const profMatch = p.match(/^\/profiles\/([^/]+)$/);
    if (profMatch && method === "PUT") {
      const id = profMatch[1];
      const req = body as ProfileUpsertRequest;
      const idx = this.profiles.findIndex((x) => x.id === id);
      if (idx === -1) throw new Error("NOT_FOUND: Profile not found");
      const proxyMode = req.proxyMode === "custom" ? "custom" : "direct";
      const customProxyUrl = validateProxyUrl(proxyMode, req.customProxyUrl);
      this.profiles[idx] = {
        ...this.profiles[idx],
        name: req.name,
        controlUrl: req.controlUrl,
        hostname: req.hostname,
        proxyMode,
        customProxyUrl,
        autoConnect: Boolean(req.autoConnect),
        updatedAt: nowIso(),
      };
      return structuredClone(this.profiles[idx]) as T;
    }
    if (profMatch && method === "DELETE") {
      const id = profMatch[1];
      this.profiles = this.profiles.filter((x) => x.id !== id);
      this.inbounds = this.inbounds.filter((x) => x.profileId !== id);
      this.outboundForwards = this.outboundForwards.filter((x) => x.profileId !== id);
      if (this.status.activeProfileId === id) {
        this.status = this.buildStatus(this.profiles[0]?.id ?? null, "stopped");
        this.emit("core://status", structuredClone(this.status));
      }
      return { ok: true } as OkResponse as T;
    }
    const profAction = p.match(/^\/profiles\/([^/]+)\/(connect|disconnect|reset-state)$/);
    if (profAction && method === "POST") {
      const [, id, action] = profAction;
      const prof = this.profiles.find((x) => x.id === id);
      if (!prof) throw new Error("NOT_FOUND: Profile not found");
      if (action === "connect") {
        const req = (body ?? {}) as ConnectRequest;
        const needsInteractive = !prof.hasState && !req.authKey;
        if (needsInteractive) {
          this.status = this.buildStatus(id, "needs_login");
          this.emit("core://status", structuredClone(this.status));
          this.emit("core://login-url", { profileId: id, url: this.status.loginUrl });
          this.pushLog({
            level: "warn",
            category: "tsnet",
            message: `Interactive login required for '${prof.name}'`,
          });
        } else {
          prof.hasState = true;
          this.status = this.buildStatus(id, "running");
          this.emit("core://status", structuredClone(this.status));
          this.emit("core://peers", structuredClone(this.peers));
          this.pushLog({
            level: "info",
            category: "tsnet",
            message: `Connected profile '${prof.name}' as ${prof.hostname}`,
          });
        }
        return structuredClone(this.status) as T;
      }
      if (action === "disconnect") {
        this.status = this.buildStatus(id, "stopped");
        this.emit("core://status", structuredClone(this.status));
        this.pushLog({ level: "info", category: "tsnet", message: `Disconnected profile '${prof.name}'` });
        return structuredClone(this.status) as T;
      }
      if (action === "reset-state") {
        prof.hasState = false;
        if (this.status.activeProfileId === id) {
          this.status = this.buildStatus(id, "stopped");
          this.emit("core://status", structuredClone(this.status));
        }
        this.pushLog({ level: "warn", category: "tsnet", message: `Cleared node state for '${prof.name}'` });
        return { ok: true } as OkResponse as T;
      }
    }

    // Inbounds
    if (method === "GET" && p === "/inbounds") {
      const profileId = q.get("profileId");
      const list = profileId ? this.inbounds.filter((r) => r.profileId === profileId) : this.inbounds;
      return structuredClone(list) as T;
    }
    if (method === "POST" && p === "/inbounds") {
      const req = body as InboundRuleCreateRequest;
      const created = normalizeInbound({
        ...req,
        id: makeId("in"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      });
      this.validateInbound(created);
      this.inbounds.push(created);
      this.inboundStatuses[created.id] = {
        ruleId: created.id,
        listening: this.status.state === "running" && created.enabled,
        lastError: "",
        activeConnections: 0,
        bytesIn: 0,
        bytesOut: 0,
        rateInBps: 0,
        rateOutBps: 0,
        targetReachable: null,
        lastProbeAt: null,
      };
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      this.pushLog({
        level: "info",
        category: "inbound",
        ruleId: created.id,
        message: `Added ${created.protocol.toUpperCase()} rule '${created.name}' (:${created.listenPort} -> ${created.targetHost}:${created.targetPort})`,
      });
      return structuredClone(created) as T;
    }
    const inMatch = p.match(/^\/inbounds\/([^/]+)$/);
    if (inMatch && method === "PUT") {
      const id = inMatch[1];
      const patch = body as InboundRuleUpdateRequest;
      const idx = this.inbounds.findIndex((r) => r.id === id);
      if (idx === -1) throw new Error("NOT_FOUND: Inbound rule not found");
      const previous = this.inbounds[idx];
      const candidate = { ...previous, ...patch, id, createdAt: previous.createdAt, updatedAt: nowIso() };
      if ("protocol" in patch && !("protocols" in patch)) candidate.protocols = undefined;
      if ("listenPort" in patch && !("listenPortEnd" in patch)) candidate.listenPortEnd = undefined;
      if ("targetPort" in patch && !("targetPortEnd" in patch)) candidate.targetPortEnd = undefined;
      const merged = normalizeInbound(candidate);
      this.validateInbound(merged);
      this.inbounds[idx] = merged;
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return structuredClone(merged) as T;
    }
    if (inMatch && method === "DELETE") {
      const id = inMatch[1];
      this.inbounds = this.inbounds.filter((r) => r.id !== id);
      delete this.inboundStatuses[id];
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return { ok: true } as OkResponse as T;
    }
    const inAction = p.match(/^\/inbounds\/([^/]+)\/(toggle|probe)$/);
    if (inAction && method === "POST") {
      const [, id, action] = inAction;
      const rule = this.inbounds.find((r) => r.id === id);
      if (!rule) throw new Error("NOT_FOUND: Inbound rule not found");
      if (action === "toggle") {
        const enabled = (body as { enabled?: unknown } | null)?.enabled;
        if (typeof enabled !== "boolean") throw new Error("INVALID_REQUEST: enabled is required");
        this.validateInbound({ ...rule, enabled });
        rule.enabled = enabled;
        rule.updatedAt = nowIso();
        if (this.inboundStatuses[id]) {
          this.inboundStatuses[id].listening = this.status.state === "running" && rule.enabled;
        }
        this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
        this.emit("core://status", structuredClone(this.status));
        return structuredClone(rule) as T;
      }
      if (action === "probe") {
        const reachable = rule.targetHost === "127.0.0.1" || rule.targetPort !== 1433;
        const latencyMs = reachable ? 2 + Math.floor(Math.random() * 8) : 0;
        const result: ProbeResult = {
          reachable,
          latencyMs,
          error: reachable ? "" : `dial tcp ${rule.targetHost}:${rule.targetPort}: connectex timeout`,
        };
        if (this.inboundStatuses[id]) {
          this.inboundStatuses[id].targetReachable = reachable;
          this.inboundStatuses[id].lastProbeAt = nowIso();
        }
        this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
        this.emit("core://status", structuredClone(this.status));
        return result as T;
      }
    }

    // Outbound
    if (method === "GET" && p === "/outbound") {
      const profileId = q.get("profileId") ?? this.status.activeProfileId;
      return this.buildOutboundSnapshot(profileId) as T;
    }
    if (method === "PUT" && p === "/outbound/proxy") {
      const profileId = q.get("profileId") ?? this.status.activeProfileId ?? this.profiles[0]?.id ?? "";
      const cfg = body as OutboundProxyConfig;
      this.outboundProxyByProfile[profileId] = { ...cfg };
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      this.pushLog({
        level: "info",
        category: "outbound",
        message: cfg.enabled
          ? `Enabled local mixed proxy at ${cfg.listenAddr}`
          : "Disabled local mixed proxy",
      });
      return structuredClone(this.status.outbound) as T;
    }
    if (method === "POST" && p === "/outbound/forwards") {
      const req = body as OutboundForwardCreateRequest;
      const created: OutboundForwardRule = { ...req, id: makeId("out") };
      this.outboundForwards.push(created);
      this.forwardStatuses[created.id] = {
        ruleId: created.id,
        listening: this.status.state === "running" && created.enabled,
        lastError: "",
        activeConnections: 0,
        bytesIn: 0,
        bytesOut: 0,
        rateInBps: 0,
        rateOutBps: 0,
      };
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return structuredClone(created) as T;
    }
    const fwdMatch = p.match(/^\/outbound\/forwards\/([^/]+)$/);
    if (fwdMatch && method === "PUT") {
      const id = fwdMatch[1];
      const idx = this.outboundForwards.findIndex((f) => f.id === id);
      if (idx === -1) throw new Error("NOT_FOUND: Forward rule not found");
      this.outboundForwards[idx] = { ...this.outboundForwards[idx], ...(body as OutboundForwardUpdateRequest) };
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return structuredClone(this.outboundForwards[idx]) as T;
    }
    if (fwdMatch && method === "DELETE") {
      const id = fwdMatch[1];
      this.outboundForwards = this.outboundForwards.filter((f) => f.id !== id);
      delete this.forwardStatuses[id];
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return { ok: true } as OkResponse as T;
    }
    const fwdToggle = p.match(/^\/outbound\/forwards\/([^/]+)\/toggle$/);
    if (fwdToggle && method === "POST") {
      const id = fwdToggle[1];
      const item = this.outboundForwards.find((f) => f.id === id);
      if (!item) throw new Error("NOT_FOUND: Forward rule not found");
      item.enabled = Boolean((body as { enabled: boolean }).enabled);
      if (this.forwardStatuses[id]) {
        this.forwardStatuses[id].listening = this.status.state === "running" && item.enabled;
      }
      this.status = this.buildStatus(this.status.activeProfileId, this.status.state);
      this.emit("core://status", structuredClone(this.status));
      return structuredClone(item) as T;
    }

    // Peers & Connections & Diagnostics
    if (method === "GET" && p === "/peers") {
      return (this.status.state === "running" ? structuredClone(this.peers) : []) as T;
    }
    if (method === "GET" && p === "/connections") {
      if (this.status.state !== "running") return [] as unknown as T;
      const list: ActiveConnection[] = [
        {
          id: "conn_1",
          direction: "inbound",
          ruleId: "in_orca_ws",
          ruleName: "Orca Gateway",
          protocol: "tcp",
          peerAddr: "100.64.0.18:52410",
          targetAddr: "127.0.0.1:6768",
          startedAt: agoIso(940),
          bytesIn: 4_820_110,
          bytesOut: 14_215_900,
        },
        {
          id: "conn_2",
          direction: "inbound",
          ruleId: "in_vite_admin",
          ruleName: "内部报表开发预览",
          protocol: "http",
          peerAddr: "100.64.0.18:52988",
          targetAddr: "127.0.0.1:5173",
          startedAt: agoIso(82),
          bytesIn: 245_120,
          bytesOut: 1_920_400,
        },
        {
          id: "conn_3",
          direction: "outbound_forward",
          ruleId: "out_nas_pg",
          ruleName: "Home NAS PostgreSQL",
          protocol: "tcp",
          peerAddr: "127.0.0.1:61422",
          targetAddr: "100.64.0.10:5432",
          startedAt: agoIso(310),
          bytesIn: 890_400,
          bytesOut: 2_310_820,
        },
        {
          id: "conn_4",
          direction: "outbound_proxy",
          ruleId: "proxy",
          ruleName: "Local Mixed Proxy",
          protocol: "socks5",
          peerAddr: "127.0.0.1:61804",
          targetAddr: "home-nas.tailnet.internal:8443",
          startedAt: agoIso(44),
          bytesIn: 142_000,
          bytesOut: 618_200,
        },
      ];
      return list as T;
    }
    if (method === "GET" && p === "/logs") {
      const limit = Number(q.get("limit") || "200");
      const level = q.get("level") || "";
      const category = q.get("category") || "";
      const ruleId = q.get("ruleId") || "";
      const filtered = this.logs.filter((entry) => {
        if (level && entry.level !== level) return false;
        if (category && entry.category !== category) return false;
        if (ruleId && entry.ruleId !== ruleId) return false;
        return true;
      });
      return structuredClone(filtered.slice(-limit)) as T;
    }
    if (method === "DELETE" && p === "/logs") {
      this.logs = [];
      return { ok: true } as OkResponse as T;
    }
    if (method === "POST" && p === "/diagnostics/netcheck") {
      const result: NetcheckResult = {
        checkedAt: nowIso(),
        udp: true,
        ipv4: true,
        ipv6: false,
        mappingVariesByDestIp: false,
        preferredDerpId: 999,
        preferredDerpName: "Shanghai BGP (Custom)",
        globalV4: "116.228.44.19:51820",
        derpLatencies: [
          { regionId: 999, regionCode: "sha", regionName: "Shanghai BGP (Custom)", latencyMs: 14 },
          { regionId: 20, regionCode: "hkg", regionName: "Hong Kong", latencyMs: 39 },
          { regionId: 8, regionCode: "tok", regionName: "Tokyo", latencyMs: 62 },
          { regionId: 9, regionCode: "sin", regionName: "Singapore", latencyMs: 84 },
          { regionId: 12, regionCode: "sjc", regionName: "San Jose", latencyMs: 168 },
        ],
      };
      this.pushLog({ level: "info", category: "system", message: "Netcheck completed: preferred DERP sha (14 ms)" });
      return result as T;
    }
    if (method === "GET" && p === "/diagnostics/export") {
      return {
        exportedAt: nowIso(),
        sidecar: this.sidecar,
        status: this.status,
        peers: this.peers,
        logs: this.logs.slice(-200),
      } as T;
    }

    // Settings & Tools & Config
    if (method === "GET" && p === "/settings") {
      return { ...this.settings } as T;
    }
    if (method === "PUT" && p === "/settings") {
      this.settings = { ...(body as AppSettings) };
      return { ...this.settings } as T;
    }
    if (method === "GET" && p === "/tools/mihomo-snippet") {
      const profileId = q.get("profileId") ?? this.status.activeProfileId;
      const prof = this.profiles.find((x) => x.id === profileId) ?? this.profiles[0];
      let controlDomain = "controlplane.tailscale.com";
      if (prof?.controlUrl) {
        try {
          controlDomain = new URL(prof.controlUrl).hostname;
        } catch {
          controlDomain = prof.controlUrl;
        }
      }
      const resp: MihomoSnippetResponse = {
        controlDomain,
        yamlRules: [
          "# HeadFacility / Tailnet Mihomo Coexistence Rules",
          "rules:",
          `  - DOMAIN,${controlDomain},DIRECT`,
          "  - PROCESS-NAME,headfacility-core.exe,DIRECT",
          "  - PROCESS-NAME,headfacility-core,DIRECT",
          "  - IP-CIDR,100.64.0.0/10,DIRECT,no-resolve",
          "",
          "dns:",
          "  fake-ip-filter:",
          `    - \"${controlDomain}\"`,
          "    - \"+.ts.net\"",
          "    - \"+.tailnet.internal\"",
        ].join("\n"),
        jsOverrideSnippet: [
          "// Mihomo / Clash Verge / Bettbox Override Script Snippet",
          "function main(config) {",
          "  config.rules = config.rules || [];",
          "  const hfRules = [",
          `    \"DOMAIN,${controlDomain},DIRECT\",`,
          "    \"PROCESS-NAME,headfacility-core.exe,DIRECT\",",
          "    \"PROCESS-NAME,headfacility-core,DIRECT\",",
          "    \"IP-CIDR,100.64.0.0/10,DIRECT,no-resolve\",",
          "  ];",
          "  config.rules.unshift(...hfRules);",
          "  config.dns = config.dns || {};",
          "  config.dns['fake-ip-filter'] = config.dns['fake-ip-filter'] || [];",
          `  for (const d of [\"${controlDomain}\", \"+.ts.net\", \"+.tailnet.internal\"]) {`,
          "    if (!config.dns['fake-ip-filter'].includes(d)) {",
          "      config.dns['fake-ip-filter'].push(d);",
          "    }",
          "  }",
          "  return config;",
          "}",
        ].join("\n"),
      };
      return resp as T;
    }
    if (method === "GET" && p === "/config/export") {
      const bundle: ConfigExportBundle = {
        schemaVersion: 1,
        exportedAt: nowIso(),
        settings: { ...this.settings },
        profiles: this.profiles.map((prof) => ({
          id: prof.id,
          name: prof.name,
          controlUrl: prof.controlUrl,
          hostname: prof.hostname,
          nodeMode: prof.nodeMode,
          proxyMode: prof.proxyMode,
          customProxyUrl: sanitizeProxyUrlForExport(prof.customProxyUrl),
          autoConnect: prof.autoConnect,
          createdAt: prof.createdAt,
          updatedAt: prof.updatedAt,
        })),
        inbounds: structuredClone(this.inbounds),
        outboundProxyByProfile: structuredClone(this.outboundProxyByProfile),
        outboundForwards: structuredClone(this.outboundForwards),
      };
      return bundle as T;
    }
    if (method === "POST" && p === "/config/import") {
      const bundle = body as ConfigExportBundle;
      if (!bundle || bundle.schemaVersion !== 1) {
        throw new Error("INVALID_BUNDLE: Unsupported config schemaVersion");
      }
      const nextSettings = { ...this.settings, ...bundle.settings };
      const nextProfiles: Profile[] = (bundle.profiles ?? []).map((pItem) => {
        const proxyMode: Profile["proxyMode"] = pItem.proxyMode === "custom" ? "custom" : "direct";
        const customProxyUrl = validateProxyUrl(proxyMode, pItem.customProxyUrl);
        const existing = this.profiles.find((old) => old.id === pItem.id);
        return {
          id: pItem.id,
          name: pItem.name,
          controlUrl: pItem.controlUrl ?? "",
          hostname: pItem.hostname,
          nodeMode: "single" as const,
          proxyMode,
          customProxyUrl,
          autoConnect: Boolean(pItem.autoConnect),
          hasState: existing?.hasState ?? false,
          createdAt: pItem.createdAt || nowIso(),
          updatedAt: pItem.updatedAt || nowIso(),
        };
      });
      const nextInbounds = structuredClone(bundle.inbounds ?? []).map(normalizeInbound);
      for (const rule of nextInbounds) this.validateInbound(rule, nextInbounds);
      const nextOutboundProxyByProfile = structuredClone(bundle.outboundProxyByProfile ?? {});
      const nextOutboundForwards = structuredClone(bundle.outboundForwards ?? []);
      this.settings = nextSettings;
      this.profiles = nextProfiles;
      this.inbounds = nextInbounds;
      this.outboundProxyByProfile = nextOutboundProxyByProfile;
      this.outboundForwards = nextOutboundForwards;
      const res: ConfigImportResult = {
        ok: true,
        importedProfiles: this.profiles.length,
        importedInbounds: this.inbounds.length,
      };
      return res as T;
    }

    throw new Error(`NOT_IMPLEMENTED: ${method} ${path}`);
  }
}

export const mockRuntime = new MockCoreRuntime();
