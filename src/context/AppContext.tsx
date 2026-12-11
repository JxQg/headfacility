import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  copyText,
  coreApi,
  getAutostart,
  getSidecarState,
  isTauriRuntime,
  onCoreLog,
  onCoreLoginUrl,
  onCorePeers,
  onCoreStatus,
  onSidecarState,
  restartSidecar as restartSidecarCmd,
  setAutostart,
  syncTrayState,
} from "@/api/client";
import type {
  AppSettings,
  InboundRule,
  LanguageCode,
  LogEntry,
  NodeStatusSnapshot,
  OutboundSnapshot,
  PeerInfo,
  Profile,
  SidecarState,
  ThemeMode,
} from "@/types/ipc";
import { parseErrorMessage } from "@/utils/format";

export type NavPage = "inbound" | "outbound" | "profiles" | "diagnostics" | "settings";

export interface ToastItem {
  id: string;
  kind: "info" | "success" | "error";
  message: string;
}

const DEFAULT_SETTINGS: AppSettings = {
  language: "zh-CN",
  theme: "system",
  launchAtLogin: false,
  startMinimized: false,
  closeToTray: true,
  logRetentionLimit: 2000,
};

const DEFAULT_OUTBOUND: OutboundSnapshot = {
  proxy: { enabled: false, listenAddr: "127.0.0.1:10808" },
  proxyListening: false,
  proxyLastError: "",
  proxyActiveConnections: 0,
  proxyBytesIn: 0,
  proxyBytesOut: 0,
  forwards: [],
  forwardStatuses: {},
};

const DEFAULT_STATUS: NodeStatusSnapshot = {
  activeProfileId: null,
  state: "stopped",
  lastError: "",
  loginUrl: "",
  hostname: "",
  dnsName: "",
  tailscaleIps: [],
  derpRegionCode: "",
  derpRegionName: "",
  derpLatencyMs: null,
  onlinePeersCount: 0,
  totalBytesIn: 0,
  totalBytesOut: 0,
  totalRateInBps: 0,
  totalRateOutBps: 0,
  inboundStatuses: {},
  outbound: DEFAULT_OUTBOUND,
  uptimeSec: 0,
};

interface AppContextValue {
  page: NavPage;
  setPage: (p: NavPage) => void;
  isPreviewMode: boolean;
  loading: boolean;
  sidecar: SidecarState;
  status: NodeStatusSnapshot;
  profiles: Profile[];
  selectedProfileId: string | null;
  setSelectedProfileId: (id: string | null) => void;
  activeProfile: Profile | null;
  inbounds: InboundRule[];
  outbound: OutboundSnapshot;
  peers: PeerInfo[];
  logs: LogEntry[];
  logsPaused: boolean;
  setLogsPaused: (paused: boolean) => void;
  settings: AppSettings;
  toasts: ToastItem[];
  notify: (message: string, kind?: ToastItem["kind"]) => void;
  dismissToast: (id: string) => void;
  copyWithToast: (text: string, label?: string) => Promise<void>;
  refreshAll: () => Promise<void>;
  refreshProfiles: () => Promise<void>;
  refreshInbounds: (profileId?: string | null) => Promise<void>;
  refreshOutbound: (profileId?: string | null) => Promise<void>;
  refreshPeers: () => Promise<void>;
  refreshLogs: () => Promise<void>;
  clearLogs: () => Promise<void>;
  connectProfile: (profileId: string, authKey?: string) => Promise<void>;
  disconnectProfile: (profileId: string) => Promise<void>;
  updateSettings: (next: AppSettings, syncSystemAutostart?: boolean) => Promise<void>;
  setThemeMode: (mode: ThemeMode) => Promise<void>;
  setLanguageCode: (lang: LanguageCode) => Promise<void>;
  restartSidecar: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

function applyThemeToDom(theme: ThemeMode) {
  const root = document.documentElement;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const isDark = theme === "dark" || (theme === "system" && prefersDark);
  root.classList.toggle("dark", isDark);
  try {
    localStorage.setItem("headfacility.theme", theme);
  } catch {
    // ignore storage errors
  }
  if (isTauriRuntime()) {
    void getCurrentWindow()
      .setTheme(theme === "system" ? null : theme)
      .catch(() => undefined);
  }
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { t, i18n } = useTranslation();
  const [page, setPage] = useState<NavPage>("inbound");
  const [loading, setLoading] = useState(true);
  const [sidecar, setSidecar] = useState<SidecarState>({
    running: false,
    version: "0.1.1",
    pid: null,
    lastError: null,
  });
  const [status, setStatus] = useState<NodeStatusSnapshot>(DEFAULT_STATUS);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [inbounds, setInbounds] = useState<InboundRule[]>([]);
  const [outbound, setOutbound] = useState<OutboundSnapshot>(DEFAULT_OUTBOUND);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [logsPaused, setLogsPaused] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const logsPausedRef = useRef(logsPaused);
  logsPausedRef.current = logsPaused;
  const retentionRef = useRef(settings.logRetentionLimit);
  retentionRef.current = settings.logRetentionLimit;
  const selectedProfileIdRef = useRef(selectedProfileId);
  selectedProfileIdRef.current = selectedProfileId;

  const isPreviewMode = !isTauriRuntime();

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback(
    (message: string, kind: ToastItem["kind"] = "info") => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      setToasts((prev) => [...prev.slice(-4), { id, kind, message }]);
      window.setTimeout(() => dismissToast(id), 3200);
    },
    [dismissToast],
  );

  const copyWithToast = useCallback(
    async (text: string, label?: string) => {
      try {
        await copyText(text);
        notify(label ? `${t("common.copied")}: ${label}` : t("common.copied"), "success");
      } catch (err) {
        notify(parseErrorMessage(err), "error");
      }
    },
    [notify, t],
  );

  const refreshInbounds = useCallback(async (profileId?: string | null) => {
    const pid = profileId ?? selectedProfileIdRef.current;
    if (!pid) {
      setInbounds([]);
      return;
    }
    const list = await coreApi.listInbounds(pid);
    setInbounds(list);
  }, []);

  const refreshOutbound = useCallback(async (profileId?: string | null) => {
    const pid = profileId ?? selectedProfileIdRef.current;
    if (!pid) {
      setOutbound(DEFAULT_OUTBOUND);
      return;
    }
    const snap = await coreApi.getOutbound(pid);
    setOutbound(snap);
  }, []);

  const refreshPeers = useCallback(async () => {
    const list = await coreApi.listPeers();
    setPeers(list);
  }, []);

  const refreshLogs = useCallback(async () => {
    const list = await coreApi.listLogs({ limit: 300 });
    setLogs(list);
  }, []);

  const refreshProfiles = useCallback(async () => {
    const list = await coreApi.listProfiles();
    setProfiles(list);
    return;
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      const sc = await getSidecarState();
      setSidecar(sc);
      if (isTauriRuntime() && !sc.running) {
        return;
      }
      const [st, profList, cfg, autoEnabled] = await Promise.all([
        coreApi.getStatus(),
        coreApi.listProfiles(),
        coreApi.getSettings(),
        getAutostart().catch(() => false),
      ]);
      setStatus(st);
      setProfiles(profList);
      const mergedSettings: AppSettings = { ...cfg, launchAtLogin: autoEnabled };
      setSettings(mergedSettings);
      applyThemeToDom(mergedSettings.theme);
      if (mergedSettings.language !== i18n.language) {
        await i18n.changeLanguage(mergedSettings.language);
      }
      const targetProfileId =
        st.activeProfileId ??
        selectedProfileIdRef.current ??
        profList[0]?.id ??
        null;
      setSelectedProfileId(targetProfileId);
      if (targetProfileId) {
        const [inList, outSnap, peerList, logList] = await Promise.all([
          coreApi.listInbounds(targetProfileId),
          coreApi.getOutbound(targetProfileId),
          coreApi.listPeers(),
          coreApi.listLogs({ limit: 300 }),
        ]);
        setInbounds(inList);
        setOutbound(outSnap);
        setPeers(peerList);
        setLogs(logList);
      } else {
        setInbounds([]);
        setOutbound(DEFAULT_OUTBOUND);
        setPeers([]);
        const logList = await coreApi.listLogs({ limit: 300 });
        setLogs(logList);
      }
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setLoading(false);
    }
  }, [i18n, notify]);

  // Initial bootstrap & Tauri event listeners
  useEffect(() => {
    void refreshAll();
    const unlisteners: Array<() => void> = [];
    let disposed = false;

    async function subscribeAll() {
      const u1 = await onCoreStatus((snap) => {
        setStatus(snap);
        if (snap.activeProfileId && snap.activeProfileId === selectedProfileIdRef.current) {
          setOutbound(snap.outbound);
        }
        void syncTrayState({
          state: snap.state,
          ip: snap.tailscaleIps[0] ?? "",
          hostname: snap.hostname,
          proxyEnabled: snap.outbound.proxy.enabled,
        }).catch(() => undefined);
      });
      const u2 = await onCoreLoginUrl((ev) => {
        if (!ev.url) return;
        setStatus((prev) => ({
          ...prev,
          activeProfileId: ev.profileId,
          state: "needs_login",
          lastError: "",
          loginUrl: ev.url,
        }));
      });
      const u3 = await onCoreLog((entry) => {
        if (logsPausedRef.current) return;
        setLogs((prev) => {
          const next = [...prev, entry];
          const max = Math.max(200, retentionRef.current || 2000);
          return next.length > max ? next.slice(-max) : next;
        });
      });
      const u4 = await onCorePeers((list) => {
        setPeers(list);
      });
      const u5 = await onSidecarState((sc) => {
        setSidecar((prev) => {
          if (!prev.running && sc.running) {
            void refreshAll();
          }
          return sc;
        });
      });
      if (disposed) {
        u1();
        u2();
        u3();
        u4();
        u5();
      } else {
        unlisteners.push(u1, u2, u3, u4, u5);
      }
    }

    void subscribeAll();
    return () => {
      disposed = true;
      for (const un of unlisteners) un();
    };
  }, [refreshAll]);

  // Refresh profile metadata (e.g. hasState) when active profile enters auth/running states
  useEffect(() => {
    if (loading || !status.activeProfileId) return;
    if (status.state === "running" || status.state === "needs_login") {
      void refreshProfiles().catch(() => undefined);
    }
  }, [loading, status.activeProfileId, status.state, refreshProfiles]);

  // Reload profile-scoped rules when switching selectedProfileId
  useEffect(() => {
    if (!selectedProfileId) return;
    void Promise.all([refreshInbounds(selectedProfileId), refreshOutbound(selectedProfileId)]).catch(
      () => undefined,
    );
  }, [selectedProfileId, refreshInbounds, refreshOutbound]);

  // Listen to OS color-scheme change when theme === "system"
  useEffect(() => {
    applyThemeToDom(settings.theme);
    if (settings.theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const handler = () => applyThemeToDom("system");
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, [settings.theme]);

  const connectProfile = useCallback(
    async (profileId: string, authKey?: string) => {
      try {
        setSelectedProfileId(profileId);
        const nextStatus = await coreApi.connectProfile(profileId, authKey ? { authKey } : {});
        setStatus(nextStatus);
        setOutbound(nextStatus.outbound);
        await Promise.all([refreshProfiles(), refreshInbounds(profileId), refreshPeers()]);
      } catch (err) {
        notify(parseErrorMessage(err), "error");
      }
    },
    [notify, refreshInbounds, refreshPeers, refreshProfiles],
  );

  const disconnectProfile = useCallback(
    async (profileId: string) => {
      try {
        const nextStatus = await coreApi.disconnectProfile(profileId);
        setStatus(nextStatus);
        setOutbound(nextStatus.outbound);
        await refreshPeers();
      } catch (err) {
        notify(parseErrorMessage(err), "error");
      }
    },
    [notify, refreshPeers],
  );

  const updateSettings = useCallback(
    async (next: AppSettings, syncSystemAutostart = false) => {
      try {
        let launchAtLogin = next.launchAtLogin;
        if (syncSystemAutostart) {
          launchAtLogin = await setAutostart(next.launchAtLogin);
        }
        const payload: AppSettings = { ...next, launchAtLogin };
        const saved = await coreApi.updateSettings(payload);
        setSettings(saved);
        applyThemeToDom(saved.theme);
        if (saved.language !== i18n.language) {
          await i18n.changeLanguage(saved.language);
          try {
            localStorage.setItem("headfacility.lang", saved.language);
          } catch {
            // ignore
          }
        }
      } catch (err) {
        notify(parseErrorMessage(err), "error");
      }
    },
    [i18n, notify],
  );

  const setThemeMode = useCallback(
    async (mode: ThemeMode) => {
      await updateSettings({ ...settings, theme: mode });
    },
    [settings, updateSettings],
  );

  const setLanguageCode = useCallback(
    async (lang: LanguageCode) => {
      await updateSettings({ ...settings, language: lang });
    },
    [settings, updateSettings],
  );

  const restartSidecar = useCallback(async () => {
    try {
      const res = await restartSidecarCmd();
      setSidecar({ running: res.running, version: res.version, pid: res.pid, lastError: null });
      notify(t("sidebar.sidecarRestarted"), "success");
      await refreshAll();
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    }
  }, [notify, refreshAll, t]);

  const clearLogs = useCallback(async () => {
    try {
      await coreApi.clearLogs();
      setLogs([]);
      notify(t("diagnostics.logsClearedToast"), "info");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    }
  }, [notify, t]);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === (selectedProfileId ?? status.activeProfileId)) ?? null,
    [profiles, selectedProfileId, status.activeProfileId],
  );

  const value = useMemo<AppContextValue>(
    () => ({
      page,
      setPage,
      isPreviewMode,
      loading,
      sidecar,
      status,
      profiles,
      selectedProfileId,
      setSelectedProfileId,
      activeProfile,
      inbounds,
      outbound,
      peers,
      logs,
      logsPaused,
      setLogsPaused,
      settings,
      toasts,
      notify,
      dismissToast,
      copyWithToast,
      refreshAll,
      refreshProfiles,
      refreshInbounds,
      refreshOutbound,
      refreshPeers,
      refreshLogs,
      clearLogs,
      connectProfile,
      disconnectProfile,
      updateSettings,
      setThemeMode,
      setLanguageCode,
      restartSidecar,
    }),
    [
      page,
      isPreviewMode,
      loading,
      sidecar,
      status,
      profiles,
      selectedProfileId,
      activeProfile,
      inbounds,
      outbound,
      peers,
      logs,
      logsPaused,
      settings,
      toasts,
      notify,
      dismissToast,
      copyWithToast,
      refreshAll,
      refreshProfiles,
      refreshInbounds,
      refreshOutbound,
      refreshPeers,
      refreshLogs,
      clearLogs,
      connectProfile,
      disconnectProfile,
      updateSettings,
      setThemeMode,
      setLanguageCode,
      restartSidecar,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error("useApp must be used inside AppProvider");
  return ctx;
}
