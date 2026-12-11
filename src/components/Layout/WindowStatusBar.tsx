import React from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp, ExternalLink, RefreshCw } from "lucide-react";
import { openExternalUrl } from "@/api/client";
import { useApp } from "@/context/AppContext";
import { formatRate, parseErrorMessage } from "@/utils/format";

function extractControlHost(url?: string): string {
  if (!url) return "controlplane.tailscale.com";
  try {
    return new URL(url).host || url;
  } catch {
    return url.replace(/^https?:\/\//, "").split("/")[0] || url;
  }
}

/**
 * Style 1 (Neutral Engineering) Windows Bottom Status Bar (28px).
 * Consolidates sidecar health, control plane host, rule counters, online peers,
 * preferred DERP latency, live throughput, and semantic alert links.
 */
export const WindowStatusBar: React.FC = () => {
  const { t } = useTranslation();
  const {
    loading,
    sidecar,
    status,
    activeProfile,
    inbounds,
    outbound,
    restartSidecar,
    setPage,
    notify,
  } = useApp();

  const enabledInbounds = inbounds.filter((r) => r.enabled).length;
  const controlHost = extractControlHost(activeProfile?.controlUrl);
  const isSidecarDown = !loading && !sidecar.running;
  const isSidecarBooting = loading && !sidecar.running;
  const isNeedsLogin = sidecar.running && status.state === "needs_login" && Boolean(status.loginUrl);

  const handleOpenLogin = async () => {
    if (!status.loginUrl) return;
    try {
      await openExternalUrl(status.loginUrl);
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    }
  };

  // Semantic override 1: Sidecar offline / error
  if (isSidecarDown) {
    return (
      <footer className="flex h-7 shrink-0 items-center justify-between border-t border-red-200 bg-red-50 px-3 text-[11px] text-red-700 select-none dark:border-[#5C1D24] dark:bg-[#2A1215] dark:text-[#FCA5A5]">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold">
            <span className="h-1.5 w-1.5 rounded-full bg-red-500" />
            {t("sidebar.sidecarOffline")}
          </span>
          {sidecar.lastError && (
            <>
              <span className="h-3 w-px bg-current opacity-25" />
              <span className="font-mono-num truncate opacity-90" title={sidecar.lastError}>
                {sidecar.lastError}
              </span>
            </>
          )}
        </div>
        <button
          type="button"
          onClick={() => void restartSidecar()}
          className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 font-semibold transition-colors hover:bg-red-500/15"
        >
          <RefreshCw className="h-3 w-3" />
          <span>{t("statusbar.restartNow")}</span>
        </button>
      </footer>
    );
  }

  // Semantic override 2: Interactive browser login required
  if (isNeedsLogin) {
    return (
      <footer className="flex h-7 shrink-0 items-center justify-between border-t border-amber-200 bg-amber-50 px-3 text-[11px] text-amber-900 select-none dark:border-amber-500/30 dark:bg-amber-950/60 dark:text-amber-200">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="inline-flex shrink-0 items-center gap-1.5 font-semibold">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
            {t("state.needs_login")}
          </span>
          {status.loginUrl && (
            <>
              <span className="h-3 w-px bg-current opacity-25" />
              <span className="font-mono-num truncate opacity-85" title={status.loginUrl}>
                {status.loginUrl}
              </span>
            </>
          )}
        </div>
        <button
          type="button"
          disabled={!status.loginUrl}
          onClick={() => void handleOpenLogin()}
          className="inline-flex shrink-0 items-center gap-1 rounded px-2 py-0.5 font-semibold transition-colors hover:bg-amber-500/15 disabled:opacity-50"
        >
          <span>{t("statusbar.openLoginAction")}</span>
          <ExternalLink className="h-3 w-3" />
        </button>
      </footer>
    );
  }

  // Default Style 1: Neutral Engineering Slate Status Bar
  return (
    <footer className="flex h-7 shrink-0 items-center justify-between border-t border-[#E2E8F0] bg-[#F1F5F9] px-1.5 text-[11px] text-[#475569] select-none dark:border-[#1E293B] dark:bg-[#0D1424] dark:text-[#94A3B8]">
      {/* Left Group: Core Health, Control Plane, Rule Summary */}
      <div className="flex h-full min-w-0 items-center">
        <div className="inline-flex h-full items-center gap-1.5 px-2">
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              isSidecarBooting ? "bg-amber-500" : "bg-emerald-500"
            }`}
          />
          <span className="font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
            {isSidecarBooting ? t("state.starting") : t("sidebar.sidecarOnline")}
          </span>
          <span className="font-mono-num hidden text-[#64748B] sm:inline dark:text-[#94A3B8]">
            {sidecar.pid ? `PID ${sidecar.pid}` : "PID --"}
          </span>
          <button
            type="button"
            onClick={() => void restartSidecar()}
            title={t("sidebar.restartCore")}
            aria-label={t("sidebar.restartCore")}
            className="ml-0.5 rounded p-0.5 text-[#64748B] transition-colors hover:bg-black/6 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/10 dark:hover:text-[#F1F5F9]"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </div>

        <span className="h-3 w-px bg-[#CBD5E1] dark:bg-[#1E293B]" />

        <button
          type="button"
          onClick={() => setPage("profiles")}
          title={activeProfile?.controlUrl || controlHost}
          className="inline-flex h-full max-w-[200px] items-center gap-1.5 px-2 transition-colors hover:bg-black/5 hover:text-[#0F172A] dark:hover:bg-white/6 dark:hover:text-[#F1F5F9]"
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#E26B96] dark:bg-[#F8B5CB]" />
          <span className="font-mono-num truncate">{controlHost}</span>
        </button>

        <span className="hidden h-3 w-px bg-[#CBD5E1] md:inline-block dark:bg-[#1E293B]" />

        <button
          type="button"
          onClick={() => setPage("inbound")}
          className="hidden h-full items-center gap-1.5 px-2 transition-colors hover:bg-black/5 hover:text-[#0F172A] md:inline-flex dark:hover:bg-white/6 dark:hover:text-[#F1F5F9]"
        >
          <span>
            {t("statusbar.inboundSummary", { enabled: enabledInbounds, total: inbounds.length })}
          </span>
          <span className="opacity-50">·</span>
          <span>
            {outbound.proxyListening ? t("statusbar.proxyOn") : t("statusbar.proxyOff")}
          </span>
        </button>
      </div>

      {/* Right Group: Peers, DERP Latency, Live Aggregate Rate */}
      <div className="font-mono-num flex h-full shrink-0 items-center">
        <button
          type="button"
          onClick={() => setPage("outbound")}
          className="hidden h-full items-center px-2 transition-colors hover:bg-black/5 hover:text-[#0F172A] lg:inline-flex dark:hover:bg-white/6 dark:hover:text-[#F1F5F9]"
        >
          {t("statusbar.peersOnline", { count: status.onlinePeersCount })}
        </button>

        <span className="hidden h-3 w-px bg-[#CBD5E1] lg:inline-block dark:bg-[#1E293B]" />

        <button
          type="button"
          onClick={() => setPage("diagnostics")}
          title={
            status.derpRegionName
              ? `${t("topbar.derpTooltip")}: ${status.derpRegionName}`
              : t("topbar.derpTooltip")
          }
          className="inline-flex h-full items-center gap-1.5 px-2 transition-colors hover:bg-black/5 hover:text-[#0F172A] dark:hover:bg-white/6 dark:hover:text-[#F1F5F9]"
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              status.state === "running" && status.derpRegionCode
                ? "bg-emerald-500"
                : "bg-slate-400 dark:bg-slate-600"
            }`}
          />
          <span className="uppercase">
            DERP {status.derpRegionCode || "--"}
          </span>
          <span className="opacity-45">·</span>
          <span className="text-[#0F172A] dark:text-[#F1F5F9]">
            {status.derpLatencyMs !== null ? `${status.derpLatencyMs} ms` : "--"}
          </span>
        </button>

        <span className="h-3 w-px bg-[#CBD5E1] dark:bg-[#1E293B]" />

        <button
          type="button"
          onClick={() => setPage("diagnostics")}
          className="inline-flex h-full items-center gap-2.5 px-2 text-[#0F172A] transition-colors hover:bg-black/5 dark:text-[#F1F5F9] dark:hover:bg-white/6"
        >
          <span className="inline-flex items-center gap-0.5">
            <ArrowUp className="h-3 w-3 text-[#0F4C81] dark:text-[#38BDF8]" />
            {formatRate(status.totalRateOutBps)}
          </span>
          <span className="inline-flex items-center gap-0.5">
            <ArrowDown className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
            {formatRate(status.totalRateInBps)}
          </span>
        </button>
      </div>
    </footer>
  );
};
