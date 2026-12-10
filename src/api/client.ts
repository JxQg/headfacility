import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { mockRuntime } from "@/api/mock";
import type {
  ActiveConnection,
  AppSettings,
  ConfigExportBundle,
  ConfigImportResult,
  ConnectRequest,
  CoreHttpMethod,
  HealthResponse,
  InboundRule,
  InboundRuleCreateRequest,
  InboundRuleUpdateRequest,
  LogEntry,
  LoginUrlEvent,
  LogQueryParams,
  MihomoSnippetResponse,
  NetcheckResult,
  NodeStatusSnapshot,
  OkResponse,
  OpenTextFilePayload,
  OutboundForwardCreateRequest,
  OutboundForwardRule,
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

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

// --- 10 Tauri invoke commands (docs/ipc-contract.md Section 6.1) ---

export async function coreRequest<T>(
  method: CoreHttpMethod,
  path: string,
  body?: unknown,
): Promise<T> {
  if (!isTauriRuntime()) {
    return mockRuntime.request<T>({ method, path, body });
  }
  return invoke<T>("core_request", { method, path, body });
}

export async function getSidecarState(): Promise<SidecarState> {
  if (!isTauriRuntime()) {
    return mockRuntime.getSidecarState();
  }
  return invoke<SidecarState>("get_sidecar_state");
}

export async function restartSidecar(): Promise<RestartSidecarResult> {
  if (!isTauriRuntime()) {
    return mockRuntime.restartSidecar();
  }
  return invoke<RestartSidecarResult>("restart_sidecar");
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauriRuntime()) {
    return mockRuntime.openExternalUrl(url);
  }
  await invoke<void>("open_external_url", { url });
}

export async function setAutostart(enabled: boolean): Promise<boolean> {
  if (!isTauriRuntime()) {
    return mockRuntime.setAutostart(enabled);
  }
  return invoke<boolean>("set_autostart", { enabled });
}

export async function getAutostart(): Promise<boolean> {
  if (!isTauriRuntime()) {
    return mockRuntime.getAutostart();
  }
  return invoke<boolean>("get_autostart");
}

export async function copyText(text: string): Promise<void> {
  if (!isTauriRuntime()) {
    return mockRuntime.copyText(text);
  }
  await invoke<void>("copy_text", { text });
}

export async function saveTextFile(payload: SaveTextFilePayload): Promise<string | null> {
  if (!isTauriRuntime()) {
    return mockRuntime.saveTextFile(payload);
  }
  return invoke<string | null>("save_text_file", { ...payload });
}

export async function openTextFile(payload: OpenTextFilePayload): Promise<string | null> {
  if (!isTauriRuntime()) {
    return mockRuntime.openTextFile(payload);
  }
  return invoke<string | null>("open_text_file", { ...payload });
}

export async function syncTrayState(payload: SyncTrayStatePayload): Promise<void> {
  if (!isTauriRuntime()) {
    return mockRuntime.syncTrayState(payload);
  }
  await invoke<void>("sync_tray_state", { ...payload });
}

// --- 5 Tauri Event Listeners (docs/ipc-contract.md Section 6.2) ---

export async function onCoreStatus(cb: (payload: NodeStatusSnapshot) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return mockRuntime.subscribe("core://status", cb);
  }
  return listen<NodeStatusSnapshot>("core://status", (event) => cb(event.payload));
}

export async function onCoreLoginUrl(cb: (payload: LoginUrlEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return mockRuntime.subscribe("core://login-url", cb);
  }
  return listen<LoginUrlEvent>("core://login-url", (event) => cb(event.payload));
}

export async function onCoreLog(cb: (payload: LogEntry) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return mockRuntime.subscribe("core://log", cb);
  }
  return listen<LogEntry>("core://log", (event) => cb(event.payload));
}

export async function onCorePeers(cb: (payload: PeerInfo[]) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return mockRuntime.subscribe("core://peers", cb);
  }
  return listen<PeerInfo[]>("core://peers", (event) => cb(event.payload));
}

export async function onSidecarState(cb: (payload: SidecarState) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return mockRuntime.subscribe("core://sidecar-state", cb);
  }
  return listen<SidecarState>("core://sidecar-state", (event) => cb(event.payload));
}

// --- Typed Go Core REST API Client (docs/ipc-contract.md Section 4) ---

const API_PREFIX = "/api/v1";

export const coreApi = {
  getHealth: () => coreRequest<HealthResponse>("GET", `${API_PREFIX}/health`),
  shutdown: () => coreRequest<OkResponse>("POST", `${API_PREFIX}/shutdown`),
  getStatus: () => coreRequest<NodeStatusSnapshot>("GET", `${API_PREFIX}/status`),

  // Profiles
  listProfiles: () => coreRequest<Profile[]>("GET", `${API_PREFIX}/profiles`),
  createProfile: (req: ProfileUpsertRequest) =>
    coreRequest<Profile>("POST", `${API_PREFIX}/profiles`, req),
  updateProfile: (id: string, req: ProfileUpsertRequest) =>
    coreRequest<Profile>("PUT", `${API_PREFIX}/profiles/${encodeURIComponent(id)}`, req),
  deleteProfile: (id: string) =>
    coreRequest<OkResponse>("DELETE", `${API_PREFIX}/profiles/${encodeURIComponent(id)}`),
  connectProfile: (id: string, req: ConnectRequest = {}) =>
    coreRequest<NodeStatusSnapshot>("POST", `${API_PREFIX}/profiles/${encodeURIComponent(id)}/connect`, req),
  disconnectProfile: (id: string) =>
    coreRequest<NodeStatusSnapshot>("POST", `${API_PREFIX}/profiles/${encodeURIComponent(id)}/disconnect`),
  resetProfileState: (id: string) =>
    coreRequest<OkResponse>("POST", `${API_PREFIX}/profiles/${encodeURIComponent(id)}/reset-state`),

  // Inbounds
  listInbounds: (profileId?: string) => {
    const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : "";
    return coreRequest<InboundRule[]>("GET", `${API_PREFIX}/inbounds${query}`);
  },
  createInbound: (req: InboundRuleCreateRequest) =>
    coreRequest<InboundRule>("POST", `${API_PREFIX}/inbounds`, req),
  updateInbound: (id: string, req: InboundRuleUpdateRequest) =>
    coreRequest<InboundRule>("PUT", `${API_PREFIX}/inbounds/${encodeURIComponent(id)}`, req),
  deleteInbound: (id: string) =>
    coreRequest<OkResponse>("DELETE", `${API_PREFIX}/inbounds/${encodeURIComponent(id)}`),
  toggleInbound: (id: string, enabled: boolean) =>
    coreRequest<InboundRule>("POST", `${API_PREFIX}/inbounds/${encodeURIComponent(id)}/toggle`, { enabled }),
  probeInbound: (id: string) =>
    coreRequest<ProbeResult>("POST", `${API_PREFIX}/inbounds/${encodeURIComponent(id)}/probe`),

  // Outbound
  getOutbound: (profileId?: string) => {
    const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : "";
    return coreRequest<OutboundSnapshot>("GET", `${API_PREFIX}/outbound${query}`);
  },
  updateOutboundProxy: (profileId: string, config: OutboundProxyConfig) =>
    coreRequest<OutboundSnapshot>(
      "PUT",
      `${API_PREFIX}/outbound/proxy?profileId=${encodeURIComponent(profileId)}`,
      config,
    ),
  createOutboundForward: (req: OutboundForwardCreateRequest) =>
    coreRequest<OutboundForwardRule>("POST", `${API_PREFIX}/outbound/forwards`, req),
  updateOutboundForward: (id: string, req: OutboundForwardUpdateRequest) =>
    coreRequest<OutboundForwardRule>("PUT", `${API_PREFIX}/outbound/forwards/${encodeURIComponent(id)}`, req),
  deleteOutboundForward: (id: string) =>
    coreRequest<OkResponse>("DELETE", `${API_PREFIX}/outbound/forwards/${encodeURIComponent(id)}`),
  toggleOutboundForward: (id: string, enabled: boolean) =>
    coreRequest<OutboundForwardRule>(
      "POST",
      `${API_PREFIX}/outbound/forwards/${encodeURIComponent(id)}/toggle`,
      { enabled },
    ),

  // Peers, Connections, Logs, Diagnostics
  listPeers: () => coreRequest<PeerInfo[]>("GET", `${API_PREFIX}/peers`),
  listConnections: () => coreRequest<ActiveConnection[]>("GET", `${API_PREFIX}/connections`),
  listLogs: (params: LogQueryParams = {}) => {
    const sp = new URLSearchParams();
    sp.set("limit", String(params.limit ?? 200));
    if (params.level) sp.set("level", params.level);
    if (params.category) sp.set("category", params.category);
    if (params.ruleId) sp.set("ruleId", params.ruleId);
    return coreRequest<LogEntry[]>("GET", `${API_PREFIX}/logs?${sp.toString()}`);
  },
  clearLogs: () => coreRequest<OkResponse>("DELETE", `${API_PREFIX}/logs`),
  runNetcheck: () => coreRequest<NetcheckResult>("POST", `${API_PREFIX}/diagnostics/netcheck`),
  exportDiagnostics: () => coreRequest<unknown>("GET", `${API_PREFIX}/diagnostics/export`),

  // Settings, Tools, Config Backup
  getSettings: () => coreRequest<AppSettings>("GET", `${API_PREFIX}/settings`),
  updateSettings: (settings: AppSettings) =>
    coreRequest<AppSettings>("PUT", `${API_PREFIX}/settings`, settings),
  getMihomoSnippet: (profileId?: string) => {
    const query = profileId ? `?profileId=${encodeURIComponent(profileId)}` : "";
    return coreRequest<MihomoSnippetResponse>("GET", `${API_PREFIX}/tools/mihomo-snippet${query}`);
  },
  exportConfig: () => coreRequest<ConfigExportBundle>("GET", `${API_PREFIX}/config/export`),
  importConfig: (bundle: ConfigExportBundle) =>
    coreRequest<ConfigImportResult>("POST", `${API_PREFIX}/config/import`, bundle),
};
