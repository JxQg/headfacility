import React, { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Copy,
  Globe,
  Pencil,
  Plus,
  QrCode,
  Radar,
  Search,
  Trash2,
} from "lucide-react";
import { coreApi } from "@/api/client";
import { useApp } from "@/context/AppContext";
import {
  Badge,
  ConfirmDialog,
  ToggleSwitch,
  iconBtnClass,
  primaryBtnClass,
} from "@/components/ui/Primitives";
import { InboundQrModal } from "@/components/Inbound/InboundQrModal";
import { InboundRuleDrawer } from "@/components/Inbound/InboundRuleDrawer";
import type { InboundProtocol, InboundRule, InboundRuleCreateRequest } from "@/types/ipc";
import {
  buildServiceEndpoint,
  formatBytes,
  formatRate,
  parseErrorMessage,
  stripTrailingDot,
} from "@/utils/format";
import {
  effectiveProtocols,
  formatPortRange,
  listenEnd,
  protocolBadgeLabel,
  targetEnd,
} from "@/utils/inbound";

type FilterProto = "all" | InboundProtocol;

export const InboundPage: React.FC = () => {
  const { t } = useTranslation();
  const {
    inbounds,
    status,
    selectedProfileId,
    refreshInbounds,
    copyWithToast,
    notify,
  } = useApp();

  const [protoFilter, setProtoFilter] = useState<FilterProto>("all");
  const [query, setQuery] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingRule, setEditingRule] = useState<InboundRule | null>(null);
  const [qrRule, setQrRule] = useState<InboundRule | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<InboundRule | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const tailnetIp = status.tailscaleIps[0] ?? "";
  const magicDns = stripTrailingDot(status.dnsName || "");

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return inbounds.filter((rule) => {
      if (protoFilter !== "all" && !effectiveProtocols(rule).includes(protoFilter)) return false;
      if (!q) return true;
      return (
        rule.name.toLowerCase().includes(q) ||
        rule.note.toLowerCase().includes(q) ||
        rule.targetHost.toLowerCase().includes(q) ||
        formatPortRange(rule.listenPort, listenEnd(rule)).includes(q) ||
        formatPortRange(rule.targetPort, targetEnd(rule)).includes(q) ||
        protocolBadgeLabel(effectiveProtocols(rule)).toLowerCase().includes(q)
      );
    });
  }, [inbounds, protoFilter, query]);

  const counts = useMemo(
    () => ({
      all: inbounds.length,
      tcp: inbounds.filter((r) => effectiveProtocols(r).includes("tcp")).length,
      http: inbounds.filter((r) => effectiveProtocols(r).includes("http")).length,
      udp: inbounds.filter((r) => effectiveProtocols(r).includes("udp")).length,
    }),
    [inbounds],
  );

  const handleSaveRule = async (payload: InboundRuleCreateRequest, editingId: string | null) => {
    if (editingId) {
      await coreApi.updateInbound(editingId, payload);
    } else {
      await coreApi.createInbound(payload);
    }
    await refreshInbounds();
    notify(t("inbound.savedToast"), "success");
  };

  const handleToggle = async (rule: InboundRule, next: boolean) => {
    setTogglingId(rule.id);
    try {
      await coreApi.toggleInbound(rule.id, next);
      await refreshInbounds();
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handleProbe = async (rule: InboundRule) => {
    setProbingId(rule.id);
    try {
      const res = await coreApi.probeInbound(rule.id);
      if (res.reachable) {
        notify(t("inbound.probeOkToast", { ms: res.latencyMs }), "success");
      } else {
        notify(t("inbound.probeFailToast", { error: res.error || "unreachable" }), "error");
      }
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setProbingId(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await coreApi.deleteInbound(deleteTarget.id);
      await refreshInbounds();
      notify(t("inbound.deletedToast"), "info");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setDeleteTarget(null);
    }
  };

  const copyEndpoint = (rule: InboundRule, useDns: boolean) => {
    const host = useDns ? magicDns : tailnetIp;
    if (!host) {
      notify(t("inbound.qrNodeOfflineHint"), "error");
      return;
    }
    // The Tailnet HTTP listener always serves plaintext HTTP inside WireGuard.
    const primary = effectiveProtocols(rule).includes("http") ? "http" : effectiveProtocols(rule).includes("tcp") ? "tcp" : "udp";
    const ep = buildServiceEndpoint(host, rule.listenPort, primary, "http");
    void copyWithToast(ep, ep);
  };

  return (
    <div className="space-y-4">
      {/* Page Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
            {t("inbound.title")}
          </h1>
          <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("inbound.subtitle")}
          </p>
        </div>
        <button
          type="button"
          disabled={!selectedProfileId}
          onClick={() => {
            setEditingRule(null);
            setDrawerOpen(true);
          }}
          className={primaryBtnClass}
        >
          <Plus className="h-3.5 w-3.5" />
          {t("inbound.addService")}
        </button>
      </div>

      {/* Filter Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="inline-flex items-center rounded-md border border-[#E2E8F0] bg-[#FFFFFF] p-0.5 dark:border-[#1E293B] dark:bg-[#111827]">
          {(["all", "tcp", "http", "udp"] as FilterProto[]).map((proto) => (
            <button
              key={proto}
              type="button"
              onClick={() => setProtoFilter(proto)}
              className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 text-[12px] font-medium transition-colors ${
                protoFilter === proto
                  ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                  : "text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9]"
              }`}
            >
              <span>{proto === "all" ? t("common.all") : proto.toUpperCase()}</span>
              <span
                className={`font-mono-num text-[10px] ${
                  protoFilter === proto ? "text-white/80" : "text-[#94A3B8] dark:text-[#64748B]"
                }`}
              >
                {counts[proto]}
              </span>
            </button>
          ))}
        </div>

        <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[#94A3B8]" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("inbound.searchPlaceholder")}
            className="w-full rounded-md border border-[#E2E8F0] bg-[#FFFFFF] py-1.5 pr-3 pl-8 text-[12px] text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F4C81] focus:outline-none dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F1F5F9] dark:focus:border-[#38BDF8]"
          />
        </div>
      </div>

      {/* High-density Service Table */}
      <div className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        {filtered.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
            <p className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.emptyTitle")}
            </p>
            <p className="mt-1 max-w-md text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("inbound.emptyDesc")}
            </p>
            {selectedProfileId && (
              <button
                type="button"
                onClick={() => {
                  setEditingRule(null);
                  setDrawerOpen(true);
                }}
                className={`${primaryBtnClass} mt-4`}
              >
                <Plus className="h-3.5 w-3.5" />
                {t("inbound.addService")}
              </button>
            )}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569] dark:border-[#1E293B] dark:bg-[#0B1120]/70 dark:text-[#94A3B8]">
                  <th className="px-3.5 py-2.5">{t("inbound.colService")}</th>
                  <th className="px-3 py-2.5">{t("inbound.colProtocol")}</th>
                  <th className="px-3 py-2.5">{t("inbound.colMapping")}</th>
                  <th className="px-3 py-2.5">{t("inbound.colHealth")}</th>
                  <th className="px-3 py-2.5">{t("inbound.colLive")}</th>
                  <th className="px-3 py-2.5 text-center">{t("inbound.colSwitch")}</th>
                  <th className="px-3.5 py-2.5 text-right">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
                {filtered.map((rule) => {
                  const st = status.inboundStatuses[rule.id];
                  const listening = Boolean(st?.listening);
                  const probe = st?.targetReachable ?? null;
                  const protos = effectiveProtocols(rule);
                  const protoTone =
                    protos.includes("http")
                      ? "blue"
                      : protos.includes("udp") && !protos.includes("tcp")
                        ? "amber"
                        : "slate";
                  const probeDot =
                    probe === true
                      ? "bg-emerald-500"
                      : probe === false
                        ? "bg-red-500"
                        : "bg-slate-400";
                  const probeLabel =
                    probe === true
                      ? t("inbound.probeReachable")
                      : probe === false
                        ? t("inbound.probeUnreachable")
                        : t("inbound.probeUnknown");

                  return (
                    <tr
                      key={rule.id}
                      className="transition-colors hover:bg-[#F8FAFC]/80 dark:hover:bg-[#1E293B]/35"
                    >
                      <td className="max-w-[240px] px-3.5 py-2.5 align-middle">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 shrink-0 rounded-full ${
                              listening
                                ? "bg-emerald-500"
                                : st?.lastError
                                  ? "bg-red-500"
                                  : "bg-slate-300 dark:bg-slate-600"
                            }`}
                            title={listening ? t("inbound.listening") : st?.lastError || t("inbound.idle")}
                          />
                          <span className="truncate text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                            {rule.name}
                          </span>
                        </div>
                        {rule.note && (
                          <p className="mt-0.5 truncate pl-4 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                            {rule.note}
                          </p>
                        )}
                        {st?.lastError && (
                          <p className="font-mono-num mt-0.5 truncate pl-4 text-[11px] text-red-600 dark:text-red-400">
                            {st.lastError}
                          </p>
                        )}
                      </td>

                      <td className="px-3 py-2.5 align-middle">
                        <Badge tone={protoTone} mono className="uppercase">
                          {protocolBadgeLabel(protos)}
                        </Badge>
                      </td>

                      <td className="font-mono-num px-3 py-2.5 align-middle text-[12px]">
                        <div className="inline-flex items-center gap-1.5">
                          <span className="font-semibold text-[#0F4C81] dark:text-[#38BDF8]">
                            :{formatPortRange(rule.listenPort, listenEnd(rule))}
                          </span>
                          <ArrowRight className="h-3 w-3 text-[#94A3B8]" />
                          <span className="text-[#0F172A] dark:text-[#F1F5F9]">
                            {protos.includes("http") && rule.httpOptions
                              ? `${rule.httpOptions.targetScheme}://`
                              : ""}
                            {rule.targetHost}:{formatPortRange(rule.targetPort, targetEnd(rule))}
                          </span>
                        </div>
                      </td>

                      <td className="px-3 py-2.5 align-middle">
                        <div className="inline-flex items-center gap-1.5">
                          <span className={`h-2 w-2 rounded-full ${probeDot}`} />
                          <span className="text-[11px] text-[#475569] dark:text-[#94A3B8]">
                            {probeLabel}
                          </span>
                          <button
                            type="button"
                            title={t("inbound.probeNow")}
                            disabled={probingId === rule.id}
                            onClick={() => void handleProbe(rule)}
                            className={`${iconBtnClass} ml-0.5`}
                          >
                            <Radar
                              className={`h-3.5 w-3.5 ${probingId === rule.id ? "animate-spin text-[#0F4C81] dark:text-[#38BDF8]" : ""}`}
                            />
                          </button>
                        </div>
                      </td>

                      <td className="font-mono-num px-3 py-2.5 align-middle text-[11px]">
                        <div className="flex items-center gap-2 text-[#0F172A] dark:text-[#F1F5F9]">
                          <span>{st?.activeConnections ?? 0} conn</span>
                          <span className="text-[#CBD5E1] dark:text-[#334155]">|</span>
                          <span>
                            ↑{formatRate(st?.rateOutBps ?? 0)} ↓{formatRate(st?.rateInBps ?? 0)}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[10px] text-[#475569] dark:text-[#94A3B8]">
                          Σ {formatBytes((st?.bytesIn ?? 0) + (st?.bytesOut ?? 0))}
                        </div>
                      </td>

                      <td className="px-3 py-2.5 text-center align-middle">
                        <ToggleSwitch
                          size="sm"
                          checked={rule.enabled}
                          disabled={togglingId === rule.id}
                          onChange={(next) => void handleToggle(rule, next)}
                          ariaLabel={rule.name}
                        />
                      </td>

                      <td className="px-3.5 py-2.5 text-right align-middle">
                        <div className="inline-flex items-center justify-end gap-0.5">
                          <button
                            type="button"
                            title={t("inbound.copyIpAddr")}
                            onClick={() => copyEndpoint(rule, false)}
                            className={iconBtnClass}
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("inbound.copyDnsAddr")}
                            disabled={!magicDns}
                            onClick={() => copyEndpoint(rule, true)}
                            className={iconBtnClass}
                          >
                            <Globe className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("inbound.showQr")}
                            onClick={() => setQrRule(rule)}
                            className={iconBtnClass}
                          >
                            <QrCode className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("common.edit")}
                            onClick={() => {
                              setEditingRule(rule);
                              setDrawerOpen(true);
                            }}
                            className={iconBtnClass}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("common.delete")}
                            onClick={() => setDeleteTarget(rule)}
                            className={`${iconBtnClass} hover:text-red-600 dark:hover:text-red-400`}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Add / Edit Slide-Over Drawer */}
      {selectedProfileId && (
        <InboundRuleDrawer
          open={drawerOpen}
          profileId={selectedProfileId}
          editing={editingRule}
          existingRules={inbounds}
          onClose={() => setDrawerOpen(false)}
          onSubmit={handleSaveRule}
        />
      )}

      {/* QR Code Modal */}
      <InboundQrModal
        rule={qrRule}
        tailnetIp={tailnetIp}
        magicDns={magicDns}
        onClose={() => setQrRule(null)}
        onCopy={(text) => void copyWithToast(text, text)}
      />

      {/* Delete Confirm */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("inbound.deleteConfirmTitle")}
        description={t("inbound.deleteConfirmDesc", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
};
