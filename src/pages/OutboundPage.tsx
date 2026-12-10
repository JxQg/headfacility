import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ArrowRight,
  Copy,
  Info,
  Link2,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { coreApi } from "@/api/client";
import { useApp } from "@/context/AppContext";
import {
  Badge,
  ConfirmDialog,
  Modal,
  ToggleSwitch,
  iconBtnClass,
  inputClass,
  primaryBtnClass,
  secondaryBtnClass,
} from "@/components/ui/Primitives";
import type { OutboundForwardRule, PeerInfo } from "@/types/ipc";
import { formatBytes, parseErrorMessage, stripTrailingDot } from "@/utils/format";

type SnippetTab = "powershell" | "bash" | "curl";

interface ForwardDraft {
  id: string | null;
  name: string;
  localBindAddr: string;
  remoteTarget: string;
  note: string;
  enabled: boolean;
}

const EMPTY_DRAFT: ForwardDraft = {
  id: null,
  name: "",
  localBindAddr: "127.0.0.1:18080",
  remoteTarget: "",
  note: "",
  enabled: true,
};

export const OutboundPage: React.FC = () => {
  const { t } = useTranslation();
  const {
    outbound,
    peers,
    selectedProfileId,
    refreshOutbound,
    refreshPeers,
    copyWithToast,
    notify,
  } = useApp();

  const [listenAddr, setListenAddr] = useState(outbound.proxy.listenAddr || "127.0.0.1:10808");
  const [proxyBusy, setProxyBusy] = useState(false);
  const [snippetTab, setSnippetTab] = useState<SnippetTab>("powershell");

  const [modalOpen, setModalOpen] = useState(false);
  const [draft, setDraft] = useState<ForwardDraft>(EMPTY_DRAFT);
  const [formErr, setFormErr] = useState("");
  const [savingFwd, setSavingFwd] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<OutboundForwardRule | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  useEffect(() => {
    setListenAddr(outbound.proxy.listenAddr || "127.0.0.1:10808");
  }, [outbound.proxy.listenAddr]);

  const saveProxyConfig = async (enabled: boolean, addr: string) => {
    if (!selectedProfileId) return;
    setProxyBusy(true);
    try {
      await coreApi.updateOutboundProxy(selectedProfileId, {
        enabled,
        listenAddr: addr.trim() || "127.0.0.1:10808",
      });
      await refreshOutbound();
      notify(t("outbound.proxyUpdatedToast"), "success");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setProxyBusy(false);
    }
  };

  const effectiveAddr = (outbound.proxy.listenAddr || "127.0.0.1:10808").trim();
  const firstPeerIp = peers.find((p) => p.online)?.tailscaleIps[0] ?? "100.64.0.10";

  const snippets: Record<SnippetTab, string> = {
    powershell: `$env:HTTP_PROXY="http://${effectiveAddr}"
$env:HTTPS_PROXY="http://${effectiveAddr}"
$env:ALL_PROXY="socks5h://${effectiveAddr}"`,
    bash: `export http_proxy="http://${effectiveAddr}"
export https_proxy="http://${effectiveAddr}"
export all_proxy="socks5h://${effectiveAddr}"`,
    curl: `curl -x socks5h://${effectiveAddr} http://${firstPeerIp}:8080`,
  };

  const openCreateForward = (prefillPeer?: PeerInfo) => {
    setFormErr("");
    if (prefillPeer) {
      const host = prefillPeer.tailscaleIps[0] || stripTrailingDot(prefillPeer.dnsName) || prefillPeer.hostname;
      setDraft({
        id: null,
        name: `${prefillPeer.hostname} Service`,
        localBindAddr: "127.0.0.1:18080",
        remoteTarget: `${host}:8080`,
        note: `Mapped from ${prefillPeer.hostname}`,
        enabled: true,
      });
    } else {
      setDraft({ ...EMPTY_DRAFT });
    }
    setModalOpen(true);
  };

  const openEditForward = (rule: OutboundForwardRule) => {
    setFormErr("");
    setDraft({
      id: rule.id,
      name: rule.name,
      localBindAddr: rule.localBindAddr,
      remoteTarget: rule.remoteTarget,
      note: rule.note,
      enabled: rule.enabled,
    });
    setModalOpen(true);
  };

  const handleSaveForward = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedProfileId) return;
    if (!draft.name.trim() || !draft.localBindAddr.trim() || !draft.remoteTarget.trim()) {
      setFormErr("Name, local bind address, and remote target are required.");
      return;
    }
    setSavingFwd(true);
    setFormErr("");
    try {
      if (draft.id) {
        await coreApi.updateOutboundForward(draft.id, {
          name: draft.name.trim(),
          localBindAddr: draft.localBindAddr.trim(),
          remoteTarget: draft.remoteTarget.trim(),
          note: draft.note.trim(),
          enabled: draft.enabled,
        });
      } else {
        await coreApi.createOutboundForward({
          profileId: selectedProfileId,
          name: draft.name.trim(),
          localBindAddr: draft.localBindAddr.trim(),
          remoteTarget: draft.remoteTarget.trim(),
          protocol: "tcp",
          note: draft.note.trim(),
          enabled: draft.enabled,
        });
      }
      await refreshOutbound();
      setModalOpen(false);
      notify(t("outbound.forwardSavedToast"), "success");
    } catch (err) {
      setFormErr(parseErrorMessage(err));
    } finally {
      setSavingFwd(false);
    }
  };

  const handleToggleForward = async (rule: OutboundForwardRule, next: boolean) => {
    setTogglingId(rule.id);
    try {
      await coreApi.toggleOutboundForward(rule.id, next);
      await refreshOutbound();
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setTogglingId(null);
    }
  };

  const handleDeleteForward = async () => {
    if (!deleteTarget) return;
    try {
      await coreApi.deleteOutboundForward(deleteTarget.id);
      await refreshOutbound();
      notify(t("outbound.forwardDeletedToast"), "info");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div>
        <h1 className="text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
          {t("outbound.title")}
        </h1>
        <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
          {t("outbound.subtitle")}
        </p>
      </div>

      {/* Pure Userspace Coexistence Notice */}
      <div className="flex items-center gap-2.5 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] px-3.5 py-2 text-[12px] text-[#0F4C81] dark:border-[#38BDF8]/25 dark:bg-[#38BDF8]/10 dark:text-[#7DD3FC]">
        <Info className="h-4 w-4 shrink-0" />
        <span>{t("outbound.zeroIntrusionNotice")}</span>
      </div>

      {/* Section A: Local Mixed Proxy (SOCKS5 + HTTP) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                {t("outbound.proxyTitle")}
              </h2>
              <Badge tone={outbound.proxyListening ? "emerald" : "slate"} dot>
                {outbound.proxyListening ? t("outbound.proxyListening") : t("outbound.proxyStopped")}
              </Badge>
            </div>
            <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("outbound.proxyDesc")}
            </p>
          </div>
          <ToggleSwitch
            checked={outbound.proxy.enabled}
            disabled={!selectedProfileId || proxyBusy}
            onChange={(next) => void saveProxyConfig(next, listenAddr)}
            ariaLabel={t("outbound.proxyTitle")}
          />
        </div>

        <div className="grid gap-4 p-4 lg:grid-cols-12">
          <div className="space-y-3 lg:col-span-5">
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                {t("outbound.proxyListenLabel")}
              </label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={listenAddr}
                  onChange={(e) => setListenAddr(e.target.value)}
                  placeholder="127.0.0.1:10808"
                  className={`${inputClass} font-mono-num`}
                />
                <button
                  type="button"
                  disabled={!selectedProfileId || proxyBusy}
                  onClick={() => void saveProxyConfig(outbound.proxy.enabled, listenAddr)}
                  className={`${secondaryBtnClass} shrink-0`}
                >
                  {t("outbound.proxyApply")}
                </button>
              </div>
            </div>

            <div className="font-mono-num grid grid-cols-3 gap-2 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-2.5 text-[11px] dark:border-[#1E293B] dark:bg-[#0B1120]">
              <div>
                <div className="text-[10px] text-[#475569] dark:text-[#94A3B8]">
                  {t("common.connections")}
                </div>
                <div className="mt-0.5 text-[13px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {outbound.proxyActiveConnections}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#475569] dark:text-[#94A3B8]">RX</div>
                <div className="mt-0.5 text-[13px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {formatBytes(outbound.proxyBytesIn)}
                </div>
              </div>
              <div>
                <div className="text-[10px] text-[#475569] dark:text-[#94A3B8]">TX</div>
                <div className="mt-0.5 text-[13px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {formatBytes(outbound.proxyBytesOut)}
                </div>
              </div>
            </div>

            {outbound.proxyLastError && (
              <div className="font-mono-num rounded border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
                {outbound.proxyLastError}
              </div>
            )}
          </div>

          {/* Snippet Copy Tabs */}
          <div className="flex flex-col rounded-md border border-[#E2E8F0] bg-[#F8FAFC] lg:col-span-7 dark:border-[#1E293B] dark:bg-[#0B1120]">
            <div className="flex items-center justify-between border-b border-[#E2E8F0] px-2.5 py-1.5 dark:border-[#1E293B]">
              <div className="inline-flex gap-1">
                {(
                  [
                    ["powershell", t("outbound.snippetPowershell")],
                    ["bash", t("outbound.snippetBash")],
                    ["curl", t("outbound.snippetCurl")],
                  ] as Array<[SnippetTab, string]>
                ).map(([tab, label]) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setSnippetTab(tab)}
                    className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                      snippetTab === tab
                        ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                        : "text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                onClick={() => void copyWithToast(snippets[snippetTab])}
                className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-[#0F4C81] hover:bg-[#EFF6FF] dark:text-[#38BDF8] dark:hover:bg-[#38BDF8]/10"
              >
                <Copy className="h-3 w-3" />
                {t("common.copy")}
              </button>
            </div>
            <pre className="font-mono-num flex-1 overflow-x-auto p-3 text-[11.5px] leading-relaxed text-[#0F172A] dark:text-[#E2E8F0]">
              {snippets[snippetTab]}
            </pre>
          </div>
        </div>
      </section>

      {/* Section B: Remote Port Local Forwards */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <div>
            <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("outbound.forwardsTitle")}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("outbound.forwardsDesc")}
            </p>
          </div>
          <button
            type="button"
            disabled={!selectedProfileId}
            onClick={() => openCreateForward()}
            className={primaryBtnClass}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("outbound.addForward")}
          </button>
        </div>

        {outbound.forwards.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("outbound.emptyForwards")}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569] dark:border-[#1E293B] dark:bg-[#0B1120]/70 dark:text-[#94A3B8]">
                  <th className="px-3.5 py-2">{t("common.name")}</th>
                  <th className="px-3 py-2">{t("outbound.colLocalBind")}</th>
                  <th className="px-3 py-2">{t("outbound.colRemoteTarget")}</th>
                  <th className="px-3 py-2">{t("common.traffic")}</th>
                  <th className="px-3 py-2 text-center">{t("common.status")}</th>
                  <th className="px-3.5 py-2 text-right">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
                {outbound.forwards.map((rule) => {
                  const st = outbound.forwardStatuses[rule.id];
                  return (
                    <tr key={rule.id} className="hover:bg-[#F8FAFC]/80 dark:hover:bg-[#1E293B]/35">
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              st?.listening
                                ? "bg-emerald-500"
                                : st?.lastError
                                  ? "bg-red-500"
                                  : "bg-slate-300 dark:bg-slate-600"
                            }`}
                          />
                          <span className="font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                            {rule.name}
                          </span>
                        </div>
                        {rule.note && (
                          <div className="mt-0.5 pl-4 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                            {rule.note}
                          </div>
                        )}
                        {st?.lastError && (
                          <div className="font-mono-num mt-0.5 pl-4 text-[11px] text-red-600 dark:text-red-400">
                            {st.lastError}
                          </div>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-[12px] font-medium text-[#0F4C81] dark:text-[#38BDF8]">
                        {rule.localBindAddr}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
                        <span className="inline-flex items-center gap-1.5">
                          <ArrowRight className="h-3 w-3 text-[#94A3B8]" />
                          {rule.remoteTarget}
                        </span>
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                        {st?.activeConnections ?? 0} conn · {formatBytes((st?.bytesIn ?? 0) + (st?.bytesOut ?? 0))}
                      </td>
                      <td className="px-3 py-2.5 text-center">
                        <ToggleSwitch
                          size="sm"
                          checked={rule.enabled}
                          disabled={togglingId === rule.id}
                          onChange={(next) => void handleToggleForward(rule, next)}
                        />
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        <div className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            title={t("outbound.copyLocalAddr")}
                            onClick={() => void copyWithToast(rule.localBindAddr, rule.localBindAddr)}
                            className={iconBtnClass}
                          >
                            <Copy className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            title={t("common.edit")}
                            onClick={() => openEditForward(rule)}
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
      </section>

      {/* Section C: Online Tailnet Peers */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <div>
            <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("outbound.peersTitle")}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("outbound.peersDesc")}
            </p>
          </div>
          <button type="button" onClick={() => void refreshPeers()} className={secondaryBtnClass}>
            <RefreshCw className="h-3.5 w-3.5" />
            {t("common.refresh")}
          </button>
        </div>

        {peers.length === 0 ? (
          <div className="px-4 py-8 text-center text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("outbound.emptyPeers")}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569] dark:border-[#1E293B] dark:bg-[#0B1120]/70 dark:text-[#94A3B8]">
                  <th className="px-3.5 py-2">{t("outbound.colPeerHost")}</th>
                  <th className="px-3 py-2">{t("outbound.colPeerIp")}</th>
                  <th className="px-3 py-2">{t("outbound.colPeerOs")}</th>
                  <th className="px-3 py-2">{t("outbound.colPeerPath")}</th>
                  <th className="px-3 py-2">{t("outbound.colPeerTraffic")}</th>
                  <th className="px-3.5 py-2 text-right">{t("common.actions")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
                {peers.map((peer) => {
                  const ip = peer.tailscaleIps[0] ?? "--";
                  return (
                    <tr key={peer.id} className="hover:bg-[#F8FAFC]/80 dark:hover:bg-[#1E293B]/35">
                      <td className="px-3.5 py-2.5">
                        <div className="flex items-center gap-2">
                          <span
                            className={`h-2 w-2 rounded-full ${
                              peer.online ? "bg-emerald-500" : "bg-slate-300 dark:bg-slate-600"
                            }`}
                          />
                          <span className="font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                            {peer.hostname}
                          </span>
                          <Badge tone={peer.online ? "emerald" : "slate"}>
                            {peer.online ? t("outbound.onlineBadge") : t("outbound.offlineBadge")}
                          </Badge>
                        </div>
                        {peer.dnsName && (
                          <div className="font-mono-num mt-0.5 pl-4 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                            {stripTrailingDot(peer.dnsName)}
                          </div>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-[12px]">
                        <button
                          type="button"
                          onClick={() => ip !== "--" && void copyWithToast(ip, ip)}
                          className="inline-flex items-center gap-1 text-[#0F172A] hover:text-[#0F4C81] dark:text-[#F1F5F9] dark:hover:text-[#38BDF8]"
                        >
                          <span>{ip}</span>
                          {ip !== "--" && <Copy className="h-3 w-3 text-[#94A3B8]" />}
                        </button>
                      </td>
                      <td className="px-3 py-2.5 text-[12px] capitalize text-[#475569] dark:text-[#94A3B8]">
                        {peer.os || "--"}
                      </td>
                      <td className="px-3 py-2.5">
                        {peer.online ? (
                          peer.direct ? (
                            <Badge tone="emerald" dot>
                              {t("outbound.directBadge")}
                            </Badge>
                          ) : (
                            <Badge tone="amber" dot mono>
                              {t("outbound.relayBadge", { code: (peer.relay || "derp").toUpperCase() })}
                            </Badge>
                          )
                        ) : (
                          <Badge tone="slate">--</Badge>
                        )}
                      </td>
                      <td className="font-mono-num px-3 py-2.5 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                        ↓{formatBytes(peer.rxBytes)} / ↑{formatBytes(peer.txBytes)}
                      </td>
                      <td className="px-3.5 py-2.5 text-right">
                        <button
                          type="button"
                          disabled={!selectedProfileId}
                          onClick={() => openCreateForward(peer)}
                          className={secondaryBtnClass}
                        >
                          <Link2 className="h-3.5 w-3.5" />
                          {t("outbound.mapPort")}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Forward Add / Edit Modal */}
      <Modal
        open={modalOpen}
        title={draft.id ? t("outbound.forwardModalEdit") : t("outbound.forwardModalAdd")}
        onClose={() => setModalOpen(false)}
        footer={
          <>
            <button
              type="button"
              onClick={() => setModalOpen(false)}
              disabled={savingFwd}
              className={secondaryBtnClass}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              form="outbound-forward-form"
              disabled={savingFwd}
              className={primaryBtnClass}
            >
              {t("common.save")}
            </button>
          </>
        }
      >
        <form id="outbound-forward-form" onSubmit={(e) => void handleSaveForward(e)} className="space-y-3.5">
          {formErr && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
              {formErr}
            </div>
          )}
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("outbound.fieldForwardName")}
            </label>
            <input
              type="text"
              value={draft.name}
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
              placeholder={t("outbound.fieldForwardNamePlaceholder")}
              className={inputClass}
              autoFocus
            />
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("outbound.fieldLocalBind")}
              </label>
              <input
                type="text"
                value={draft.localBindAddr}
                onChange={(e) => setDraft((d) => ({ ...d, localBindAddr: e.target.value }))}
                placeholder="127.0.0.1:15432"
                className={`${inputClass} font-mono-num`}
              />
            </div>
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("outbound.fieldRemoteTarget")}
              </label>
              <input
                type="text"
                value={draft.remoteTarget}
                onChange={(e) => setDraft((d) => ({ ...d, remoteTarget: e.target.value }))}
                placeholder="100.64.0.10:5432"
                className={`${inputClass} font-mono-num`}
              />
            </div>
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("common.note")}
            </label>
            <input
              type="text"
              value={draft.note}
              onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
              className={inputClass}
            />
          </div>
          <div className="flex items-center justify-between rounded-md border border-[#E2E8F0] px-3 py-2 dark:border-[#1E293B]">
            <span className="text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("outbound.fieldForwardEnabled")}
            </span>
            <ToggleSwitch
              checked={draft.enabled}
              onChange={(v) => setDraft((d) => ({ ...d, enabled: v }))}
            />
          </div>
        </form>
      </Modal>

      {/* Delete Forward Confirm */}
      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("common.delete")}
        description={t("outbound.forwardDeleteConfirm", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => void handleDeleteForward()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
};
