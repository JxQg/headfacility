import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Download,
  Pause,
  Play,
  Radar,
  RefreshCw,
  Search,
  Trash2,
} from "lucide-react";
import { coreApi, saveTextFile } from "@/api/client";
import { useApp } from "@/context/AppContext";
import {
  Badge,
  type BadgeTone,
  primaryBtnClass,
  secondaryBtnClass,
} from "@/components/ui/Primitives";
import type { ActiveConnection, LogCategory, LogLevel, NetcheckResult } from "@/types/ipc";
import {
  formatBytes,
  formatDateTime,
  formatElapsedSince,
  formatTimestamp,
  parseErrorMessage,
} from "@/utils/format";

type LogCategoryFilter = "all" | LogCategory;
type LogLevelFilter = "all" | LogLevel;

const LEVEL_TONE: Record<LogLevel, BadgeTone> = {
  debug: "slate",
  info: "blue",
  warn: "amber",
  error: "red",
};

export const DiagnosticsPage: React.FC = () => {
  const { t } = useTranslation();
  const { logs, logsPaused, setLogsPaused, clearLogs, notify } = useApp();

  const [connections, setConnections] = useState<ActiveConnection[]>([]);
  const [connLoading, setConnLoading] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [netcheck, setNetcheck] = useState<NetcheckResult | null>(null);
  const [netcheckBusy, setNetcheckBusy] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);

  const [catFilter, setCatFilter] = useState<LogCategoryFilter>("all");
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>("all");
  const [logQuery, setLogQuery] = useState("");
  const logEndRef = useRef<HTMLDivElement | null>(null);

  const fetchConnections = useCallback(async () => {
    setConnLoading(true);
    try {
      const list = await coreApi.listConnections();
      setConnections(list);
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setConnLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    void fetchConnections();
    const poll = window.setInterval(() => {
      setNowMs(Date.now());
      void coreApi.listConnections().then(setConnections).catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(poll);
  }, [fetchConnections]);

  const handleRunNetcheck = async () => {
    setNetcheckBusy(true);
    try {
      const res = await coreApi.runNetcheck();
      setNetcheck(res);
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setNetcheckBusy(false);
    }
  };

  const handleExportDiagnostics = async () => {
    setExportBusy(true);
    try {
      const data = await coreApi.exportDiagnostics();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const saved = await saveTextFile({
        defaultName: `headfacility-diagnostics-${stamp}.json`,
        content: JSON.stringify(data, null, 2),
        filterName: "JSON",
        extensions: ["json"],
      });
      if (saved) {
        notify(t("diagnostics.exportSuccess", { path: saved }), "success");
      }
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setExportBusy(false);
    }
  };

  const filteredLogs = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return logs.filter((entry) => {
      if (catFilter !== "all" && entry.category !== catFilter) return false;
      if (levelFilter !== "all" && entry.level !== levelFilter) return false;
      if (!q) return true;
      return (
        entry.message.toLowerCase().includes(q) ||
        entry.category.toLowerCase().includes(q) ||
        (entry.ruleId?.toLowerCase().includes(q) ?? false)
      );
    });
  }, [logs, catFilter, levelFilter, logQuery]);

  useEffect(() => {
    if (!logsPaused) {
      logEndRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
    }
  }, [filteredLogs.length, logsPaused]);

  const sortedDerps = useMemo(() => {
    if (!netcheck) return [];
    return [...netcheck.derpLatencies].sort((a, b) => a.latencyMs - b.latencyMs);
  }, [netcheck]);

  const maxLatency = useMemo(() => {
    if (sortedDerps.length === 0) return 100;
    return Math.max(50, ...sortedDerps.map((d) => d.latencyMs));
  }, [sortedDerps]);

  const directionLabel = (dir: ActiveConnection["direction"]) => {
    if (dir === "inbound") return t("diagnostics.dirInbound");
    if (dir === "outbound_proxy") return t("diagnostics.dirOutboundProxy");
    return t("diagnostics.dirOutboundForward");
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
            {t("diagnostics.title")}
          </h1>
          <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("diagnostics.subtitle")}
          </p>
        </div>
        <button
          type="button"
          disabled={exportBusy}
          onClick={() => void handleExportDiagnostics()}
          className={secondaryBtnClass}
        >
          <Download className="h-3.5 w-3.5" />
          {t("diagnostics.exportBundle")}
        </button>
      </div>

      {/* Section 1: Active Connections Table */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex items-center justify-between border-b border-[#E2E8F0] px-4 py-2.5 dark:border-[#1E293B]">
          <div className="flex items-center gap-2">
            <h2 className="text-[13px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("diagnostics.tabConnections")}
            </h2>
            <Badge tone="slate" mono>
              {connections.length}
            </Badge>
          </div>
          <button
            type="button"
            disabled={connLoading}
            onClick={() => void fetchConnections()}
            className={secondaryBtnClass}
          >
            <RefreshCw className={`h-3 w-3 ${connLoading ? "animate-spin" : ""}`} />
            {t("common.refresh")}
          </button>
        </div>

        {connections.length === 0 ? (
          <div className="px-4 py-7 text-center text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("diagnostics.emptyConnections")}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569] dark:border-[#1E293B] dark:bg-[#0B1120]/70 dark:text-[#94A3B8]">
                  <th className="px-3.5 py-2">{t("diagnostics.colDirection")}</th>
                  <th className="px-3 py-2">{t("diagnostics.colRule")}</th>
                  <th className="px-3 py-2">{t("common.protocol")}</th>
                  <th className="px-3 py-2">{t("diagnostics.colPeer")}</th>
                  <th className="px-3 py-2">{t("diagnostics.colTarget")}</th>
                  <th className="px-3 py-2">{t("diagnostics.colDuration")}</th>
                  <th className="px-3.5 py-2 text-right">{t("common.traffic")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
                {connections.map((c) => (
                  <tr key={c.id} className="hover:bg-[#F8FAFC]/80 dark:hover:bg-[#1E293B]/35">
                    <td className="px-3.5 py-2">
                      <Badge tone={c.direction === "inbound" ? "blue" : "emerald"}>
                        {directionLabel(c.direction)}
                      </Badge>
                    </td>
                    <td className="px-3 py-2 text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                      {c.ruleName}
                    </td>
                    <td className="px-3 py-2">
                      <Badge tone="slate" mono className="uppercase">
                        {c.protocol}
                      </Badge>
                    </td>
                    <td className="font-mono-num px-3 py-2 text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                      {c.peerAddr}
                    </td>
                    <td className="font-mono-num px-3 py-2 text-[11.5px] text-[#0F172A] dark:text-[#F1F5F9]">
                      {c.targetAddr}
                    </td>
                    <td className="font-mono-num px-3 py-2 text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                      {formatElapsedSince(c.startedAt, nowMs)}
                    </td>
                    <td className="font-mono-num px-3.5 py-2 text-right text-[11.5px] text-[#0F172A] dark:text-[#F1F5F9]">
                      ↓{formatBytes(c.bytesIn)} / ↑{formatBytes(c.bytesOut)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Section 2: Netcheck Panel */}
      <section className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-4 py-2.5 dark:border-[#1E293B]">
          <div className="flex items-center gap-2.5">
            <h2 className="text-[13px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("diagnostics.tabNetcheck")}
            </h2>
            {netcheck && (
              <span className="font-mono-num text-[11px] text-[#475569] dark:text-[#94A3B8]">
                {t("diagnostics.checkedAt")}: {formatDateTime(netcheck.checkedAt)}
              </span>
            )}
          </div>
          <button
            type="button"
            disabled={netcheckBusy}
            onClick={() => void handleRunNetcheck()}
            className={primaryBtnClass}
          >
            <Radar className={`h-3.5 w-3.5 ${netcheckBusy ? "animate-spin" : ""}`} />
            {netcheckBusy ? t("diagnostics.runningNetcheck") : t("diagnostics.runNetcheck")}
          </button>
        </div>

        {!netcheck ? (
          <div className="px-4 py-7 text-center text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("diagnostics.netcheckEmpty")}
          </div>
        ) : (
          <div className="space-y-4 p-4">
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricUdp")}
                </div>
                <div className="mt-1">
                  <Badge tone={netcheck.udp ? "emerald" : "red"} dot>
                    {netcheck.udp ? t("diagnostics.supported") : t("diagnostics.unsupported")}
                  </Badge>
                </div>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricIpv4")}
                </div>
                <div className="mt-1">
                  <Badge tone={netcheck.ipv4 ? "emerald" : "slate"} dot>
                    {netcheck.ipv4 ? t("diagnostics.supported") : t("diagnostics.unsupported")}
                  </Badge>
                </div>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricIpv6")}
                </div>
                <div className="mt-1">
                  <Badge tone={netcheck.ipv6 ? "emerald" : "slate"} dot>
                    {netcheck.ipv6 ? t("diagnostics.supported") : t("diagnostics.unsupported")}
                  </Badge>
                </div>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricNat")}
                </div>
                <div className="mt-1 text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                  {netcheck.mappingVariesByDestIp === null
                    ? t("common.unknown")
                    : netcheck.mappingVariesByDestIp
                      ? t("diagnostics.natHard")
                      : t("diagnostics.natEasy")}
                </div>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricGlobalV4")}
                </div>
                <div className="font-mono-num mt-1 truncate text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                  {netcheck.globalV4 || "--"}
                </div>
              </div>
              <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <div className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("diagnostics.metricPreferredDerp")}
                </div>
                <div className="mt-1 truncate text-[12px] font-medium text-[#0F4C81] dark:text-[#38BDF8]">
                  {netcheck.preferredDerpName || `#${netcheck.preferredDerpId}`}
                </div>
              </div>
            </div>

            {/* Sorted DERP Latency Bars */}
            <div>
              <div className="mb-2 text-[12px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("diagnostics.derpLatenciesTitle")}
              </div>
              <div className="space-y-2">
                {sortedDerps.map((item) => {
                  const pct = Math.min(100, Math.max(4, Math.round((item.latencyMs / maxLatency) * 100)));
                  const isPreferred = item.regionId === netcheck.preferredDerpId;
                  const barColor =
                    item.latencyMs <= 40
                      ? "bg-emerald-500"
                      : item.latencyMs <= 100
                        ? "bg-[#0F4C81] dark:bg-[#38BDF8]"
                        : "bg-amber-500";
                  return (
                    <div key={item.regionId} className="grid grid-cols-12 items-center gap-3 text-[12px]">
                      <div className="col-span-4 flex items-center gap-2 truncate sm:col-span-3">
                        <span className="font-mono-num w-10 shrink-0 rounded bg-[#F1F5F9] px-1.5 py-0.5 text-center text-[10.5px] font-semibold uppercase text-[#0F172A] dark:bg-[#1E293B] dark:text-[#F1F5F9]">
                          {item.regionCode}
                        </span>
                        <span
                          className={`truncate ${
                            isPreferred
                              ? "font-semibold text-[#0F4C81] dark:text-[#38BDF8]"
                              : "text-[#0F172A] dark:text-[#F1F5F9]"
                          }`}
                        >
                          {item.regionName}
                        </span>
                      </div>
                      <div className="col-span-6 h-2 overflow-hidden rounded-full bg-[#F1F5F9] sm:col-span-7 dark:bg-[#1E293B]">
                        <div className={`h-full rounded-full ${barColor}`} style={{ width: `${pct}%` }} />
                      </div>
                      <div className="font-mono-num col-span-2 text-right text-[11.5px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                        {item.latencyMs} ms
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Section 3: Live Log Viewer */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-4 py-2.5 dark:border-[#1E293B]">
          <div className="flex flex-wrap items-center gap-1">
            {(
              [
                ["all", t("diagnostics.catAll")],
                ["system", t("diagnostics.catSystem")],
                ["http_access", t("diagnostics.catHttpAccess")],
                ["inbound", t("diagnostics.catInbound")],
                ["outbound", t("diagnostics.catOutbound")],
                ["tsnet", t("diagnostics.catTsnet")],
              ] as Array<[LogCategoryFilter, string]>
            ).map(([cat, label]) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCatFilter(cat)}
                className={`rounded px-2 py-1 text-[11.5px] font-medium transition-colors ${
                  catFilter === cat
                    ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                    : "text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <select
              value={levelFilter}
              onChange={(e) => setLevelFilter(e.target.value as LogLevelFilter)}
              className="h-7 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-2 text-[11.5px] text-[#0F172A] focus:border-[#0F4C81] focus:outline-none dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9]"
            >
              <option value="all">{t("diagnostics.levelAll")}</option>
              <option value="debug">DEBUG</option>
              <option value="info">INFO</option>
              <option value="warn">WARN</option>
              <option value="error">ERROR</option>
            </select>

            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2 h-3 w-3 -translate-y-1/2 text-[#94A3B8]" />
              <input
                type="text"
                value={logQuery}
                onChange={(e) => setLogQuery(e.target.value)}
                placeholder={t("diagnostics.searchLogsPlaceholder")}
                className="h-7 w-44 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] pr-2 pl-6.5 text-[11.5px] text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F4C81] focus:outline-none dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9]"
              />
            </div>

            <button
              type="button"
              onClick={() => setLogsPaused(!logsPaused)}
              className={secondaryBtnClass}
            >
              {logsPaused ? <Play className="h-3 w-3" /> : <Pause className="h-3 w-3" />}
              {logsPaused ? t("diagnostics.resumeLogs") : t("diagnostics.pauseLogs")}
            </button>

            <button
              type="button"
              onClick={() => void clearLogs()}
              className={secondaryBtnClass}
            >
              <Trash2 className="h-3 w-3" />
              {t("diagnostics.clearLogs")}
            </button>
          </div>
        </div>

        <div className="font-mono-num h-[290px] overflow-y-auto bg-[#0F172A] p-3 text-[11.5px] leading-relaxed text-[#E2E8F0] dark:bg-[#070B14]">
          {filteredLogs.length === 0 ? (
            <div className="flex h-full items-center justify-center text-[#64748B]">
              {t("diagnostics.emptyLogs")}
            </div>
          ) : (
            <div className="space-y-1">
              {filteredLogs.map((entry) => (
                <div key={entry.id} className="flex items-start gap-2 break-all">
                  <span className="shrink-0 text-[#64748B]">{formatTimestamp(entry.timestamp)}</span>
                  <Badge tone={LEVEL_TONE[entry.level]} mono className="shrink-0 uppercase">
                    {entry.level}
                  </Badge>
                  <span className="w-[78px] shrink-0 text-[#38BDF8]">[{entry.category}]</span>
                  <span className="flex-1 text-[#F1F5F9]">{entry.message}</span>
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}
        </div>
      </section>
    </div>
  );
};
