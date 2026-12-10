import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Copy,
  ExternalLink,
  KeyRound,
  Power,
  Radio,
} from "lucide-react";
import { openExternalUrl } from "@/api/client";
import { useApp } from "@/context/AppContext";
import { Badge, type BadgeTone } from "@/components/ui/Primitives";
import type { NodeState } from "@/types/ipc";
import { formatRate, parseErrorMessage, stripTrailingDot } from "@/utils/format";

function stateToTone(state: NodeState): BadgeTone {
  switch (state) {
    case "running":
      return "emerald";
    case "starting":
    case "needs_login":
    case "stopping":
      return "amber";
    case "error":
      return "red";
    default:
      return "slate";
  }
}

export const TopBanner: React.FC = () => {
  const { t } = useTranslation();
  const {
    status,
    profiles,
    selectedProfileId,
    setSelectedProfileId,
    connectProfile,
    disconnectProfile,
    copyWithToast,
    notify,
  } = useApp();
  const [toggling, setToggling] = useState(false);

  const targetProfileId = selectedProfileId ?? status.activeProfileId ?? profiles[0]?.id ?? null;
  const isSelectedActive = targetProfileId !== null && status.activeProfileId === targetProfileId;
  const isConnectedOrBusy =
    isSelectedActive &&
    (status.state === "running" || status.state === "starting" || status.state === "needs_login");

  const handleToggleMaster = async () => {
    if (!targetProfileId || toggling) return;
    setToggling(true);
    try {
      if (isConnectedOrBusy) {
        await disconnectProfile(targetProfileId);
      } else {
        await connectProfile(targetProfileId);
      }
    } finally {
      setToggling(false);
    }
  };

  const handleProfileChange = (nextId: string) => {
    setSelectedProfileId(nextId || null);
  };

  const handleOpenLogin = async () => {
    if (!status.loginUrl) return;
    try {
      await openExternalUrl(status.loginUrl);
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    }
  };

  const primaryIp = status.tailscaleIps[0] ?? "";
  const cleanDns = stripTrailingDot(status.dnsName || "");

  return (
    <header className="shrink-0 border-b border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
      {/* Main Compact Status Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
        {/* Left: Profile Selector + Master Connect Toggle + State Pill */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label={t("topbar.selectProfile")}
            value={targetProfileId ?? ""}
            onChange={(e) => handleProfileChange(e.target.value)}
            className="h-8 max-w-[210px] rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 text-[12px] font-medium text-[#0F172A] focus:border-[#0F4C81] focus:outline-none dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9] dark:focus:border-[#38BDF8]"
          >
            {profiles.length === 0 ? (
              <option value="">{t("topbar.noProfile")}</option>
            ) : (
              profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))
            )}
          </select>

          <button
            type="button"
            disabled={!targetProfileId || toggling || status.state === "stopping"}
            onClick={() => void handleToggleMaster()}
            className={`inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-[12px] font-medium transition-colors disabled:opacity-50 ${
              isConnectedOrBusy
                ? "border border-[#E2E8F0] bg-[#F8FAFC] text-[#0F172A] hover:border-red-300 hover:bg-red-50 hover:text-red-700 dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9] dark:hover:border-red-500/40 dark:hover:bg-red-500/10 dark:hover:text-red-300"
                : "bg-[#0F4C81] text-white hover:bg-[#0B3A63] dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
            }`}
          >
            <Power className="h-3.5 w-3.5" />
            <span>{isConnectedOrBusy ? t("topbar.disconnect") : t("topbar.connect")}</span>
          </button>

          <Badge tone={stateToTone(status.state)} dot>
            {t(`state.${status.state}`)}
          </Badge>
        </div>

        {/* Right: Tailnet IP / MagicDNS Chips + DERP + Live Traffic */}
        <div className="flex flex-wrap items-center gap-2">
          {primaryIp && (
            <button
              type="button"
              title={t("topbar.copyIp")}
              onClick={() => void copyWithToast(primaryIp, primaryIp)}
              className="font-mono-num inline-flex h-7 items-center gap-1.5 rounded border border-[#E2E8F0] bg-[#F8FAFC] px-2 text-[11px] font-medium text-[#0F172A] transition-colors hover:border-[#0F4C81] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9] dark:hover:border-[#38BDF8]"
            >
              <span>{primaryIp}</span>
              <Copy className="h-3 w-3 text-[#64748B]" />
            </button>
          )}

          {cleanDns && status.state === "running" && (
            <button
              type="button"
              title={t("topbar.copyDns")}
              onClick={() => void copyWithToast(cleanDns, cleanDns)}
              className="font-mono-num hidden h-7 max-w-[200px] items-center gap-1.5 rounded border border-[#E2E8F0] bg-[#F8FAFC] px-2 text-[11px] text-[#475569] transition-colors hover:border-[#0F4C81] hover:text-[#0F172A] xl:inline-flex dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#94A3B8] dark:hover:border-[#38BDF8] dark:hover:text-[#F1F5F9]"
            >
              <span className="truncate">{cleanDns}</span>
              <Copy className="h-3 w-3 shrink-0 text-[#64748B]" />
            </button>
          )}

          {status.state === "running" && status.derpRegionCode && (
            <div
              title={`${t("topbar.derpTooltip")}: ${status.derpRegionName}`}
              className="font-mono-num inline-flex h-7 items-center gap-1.5 rounded border border-[#E2E8F0] bg-[#F8FAFC] px-2 text-[11px] text-[#475569] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#94A3B8]"
            >
              <Radio className="h-3 w-3 text-emerald-500" />
              <span className="uppercase">{status.derpRegionCode}</span>
              <span className="text-[#94A3B8] dark:text-[#475569]">/</span>
              <span className="text-[#0F172A] dark:text-[#F1F5F9]">
                {status.derpLatencyMs !== null ? `${status.derpLatencyMs} ms` : "--"}
              </span>
            </div>
          )}

          <div className="font-mono-num flex h-7 items-center gap-2.5 rounded border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 text-[11px] dark:border-[#1E293B] dark:bg-[#0B1120]">
            <span className="inline-flex items-center gap-1 text-[#0F172A] dark:text-[#F1F5F9]">
              <ArrowUp className="h-3 w-3 text-[#0F4C81] dark:text-[#38BDF8]" />
              {formatRate(status.totalRateOutBps)}
            </span>
            <span className="inline-flex items-center gap-1 text-[#0F172A] dark:text-[#F1F5F9]">
              <ArrowDown className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
              {formatRate(status.totalRateInBps)}
            </span>
          </div>
        </div>
      </div>

      {/* Prominent Interactive Browser Login Banner when state === "needs_login" */}
      {status.state === "needs_login" && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-amber-200 bg-amber-50 px-4 py-2.5 dark:border-amber-500/30 dark:bg-amber-500/10">
          <div className="flex min-w-0 items-center gap-2.5">
            <KeyRound className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0">
              <div className="text-[12px] font-semibold text-amber-900 dark:text-amber-200">
                {t("topbar.loginRequiredTitle")}
              </div>
              <div className="truncate text-[11px] text-amber-800/90 dark:text-amber-300/80">
                {status.loginUrl || t("topbar.loginRequiredDesc")}
              </div>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => void handleOpenLogin()}
              disabled={!status.loginUrl}
              className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-amber-700 disabled:opacity-50 dark:bg-amber-500 dark:text-slate-950 dark:hover:bg-amber-400"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {t("topbar.openBrowserLogin")}
            </button>
            <button
              type="button"
              onClick={() => status.loginUrl && void copyWithToast(status.loginUrl)}
              disabled={!status.loginUrl}
              className="inline-flex items-center gap-1.5 rounded-md border border-amber-300 bg-white px-2.5 py-1.5 text-[12px] font-medium text-amber-900 hover:bg-amber-100/60 disabled:opacity-50 dark:border-amber-500/40 dark:bg-[#111827] dark:text-amber-200 dark:hover:bg-amber-500/15"
            >
              <Copy className="h-3.5 w-3.5" />
              {t("topbar.copyLoginUrl")}
            </button>
          </div>
        </div>
      )}

      {/* Error strip when node reports error */}
      {status.state === "error" && status.lastError && (
        <div className="flex items-center gap-2 border-t border-red-200 bg-red-50 px-4 py-2 text-[12px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span className="font-medium">{t("topbar.nodeErrorPrefix")}:</span>
          <span className="font-mono-num truncate">{status.lastError}</span>
        </div>
      )}
    </header>
  );
};
