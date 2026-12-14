import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  SlideOver,
  ToggleSwitch,
  inputClass,
  primaryBtnClass,
  secondaryBtnClass,
} from "@/components/ui/Primitives";
import type {
  HttpRuleOptions,
  InboundProtocol,
  InboundRule,
  InboundRuleCreateRequest,
} from "@/types/ipc";
import {
  checkInboundPortBudget,
  effectiveProtocols,
  findInboundConflict,
  formatPortRange,
  listenEnd,
  parsePort,
  parsePortRange,
  primaryProtocol,
  resolveTargetRange,
  syncedTargetEnd,
  targetEnd,
  usesUDP,
} from "@/utils/inbound";

interface Props {
  open: boolean;
  profileId: string;
  editing: InboundRule | null;
  existingRules: InboundRule[];
  onClose: () => void;
  onSubmit: (payload: InboundRuleCreateRequest, editingId: string | null) => Promise<void>;
}

const DEFAULT_HTTP_OPTS: HttpRuleOptions = {
  targetScheme: "http",
  hostHeaderOverride: "",
  preserveHost: false,
  passForwardedHeaders: true,
  enableAccessLog: true,
  insecureSkipVerify: false,
};

const ALL_PROTOS: InboundProtocol[] = ["tcp", "http", "udp"];

export const InboundRuleDrawer: React.FC<Props> = ({
  open,
  profileId,
  editing,
  existingRules,
  onClose,
  onSubmit,
}) => {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const [protocols, setProtocols] = useState<InboundProtocol[]>(["tcp"]);
  const [listenPorts, setListenPorts] = useState("8080");
  const [targetHost, setTargetHost] = useState("127.0.0.1");
  const [targetStart, setTargetStart] = useState("8080");
  const [manualEnd, setManualEnd] = useState("");
  const [targetSync, setTargetSync] = useState(true);
  const [note, setNote] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [httpOptions, setHttpOptions] = useState<HttpRuleOptions>(DEFAULT_HTTP_OPTS);
  const [idleTimeoutSec, setIdleTimeoutSec] = useState("60");
  const [error, setError] = useState<string>("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError("");
    if (editing) {
      const selected = effectiveProtocols(editing);
      setName(editing.name);
      setProtocols(selected.length ? selected : ["tcp"]);
      setListenPorts(formatPortRange(editing.listenPort, listenEnd(editing)));
      setTargetHost(editing.targetHost);
      setTargetStart(String(editing.targetPort));
      const end = targetEnd(editing);
      setManualEnd(editing.targetPortSync === false && end !== editing.targetPort ? String(end) : "");
      setTargetSync(editing.targetPortSync !== false);
      setNote(editing.note);
      setEnabled(editing.enabled);
      setHttpOptions(editing.httpOptions ? { ...editing.httpOptions } : { ...DEFAULT_HTTP_OPTS });
      setIdleTimeoutSec(String(editing.udpOptions?.idleTimeoutSec ?? 60));
    } else {
      setName("");
      setProtocols(["tcp"]);
      setListenPorts("8080");
      setTargetHost("127.0.0.1");
      setTargetStart("8080");
      setManualEnd("");
      setTargetSync(true);
      setNote("");
      setEnabled(true);
      setHttpOptions({ ...DEFAULT_HTTP_OPTS });
      setIdleTimeoutSec("60");
    }
  }, [open, editing]);

  const listen = parsePortRange(listenPorts);
  const targetStartPort = parsePort(targetStart);
  const syncedEnd = listen && targetStartPort !== null ? syncedTargetEnd(listen, targetStartPort) : null;
  const syncedOverflow = targetSync && syncedEnd !== null && syncedEnd > 65535;

  const toggleProtocol = (proto: InboundProtocol) => {
    setProtocols((prev) => {
      if (prev.includes(proto)) {
        if (prev.length === 1) return prev;
        return prev.filter((p) => p !== proto);
      }
      return [...prev, proto];
    });
  };

  const validateAndSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setError(t("inbound.errNameRequired"));
      return;
    }
    if (protocols.length === 0) {
      setError(t("inbound.errProtocolRequired"));
      return;
    }
    const manualEndPort = !targetSync && manualEnd.trim() ? parsePort(manualEnd) : undefined;
    if (!listen || targetStartPort === null || manualEndPort === null) {
      setError(t("inbound.errPortRange"));
      return;
    }
    const target = resolveTargetRange(listen, targetStartPort, manualEndPort, targetSync);
    if (typeof target === "string") {
      setError(t(`inbound.${target}`));
      return;
    }
    const cleanHost = targetHost.trim();
    if (!cleanHost) {
      setError(t("inbound.errTargetHostRequired"));
      return;
    }

    const binding = {
      profileId, enabled, protocols, protocol: primaryProtocol(protocols),
      listenPort: listen.start, listenPortEnd: listen.end,
    };
    const conflict = findInboundConflict(binding, existingRules, editing?.id);
    if (conflict) {
      setError(
        t("inbound.errPortConflict", {
          protocol: conflict.transport,
          port: formatPortRange(conflict.start, conflict.end),
          rule: conflict.rule.name,
        }),
      );
      return;
    }
    const budget = checkInboundPortBudget(binding, existingRules, editing?.id);
    if (budget) {
      setError(t("inbound.errPortBudget", budget));
      return;
    }

    const udpTimeout = Number(idleTimeoutSec);
    if (usesUDP(protocols) && (!Number.isInteger(udpTimeout) || udpTimeout < 5 || udpTimeout > 3600)) {
      setError(t("inbound.errUdpTimeout"));
      return;
    }

    const payload: InboundRuleCreateRequest = {
      ...binding,
      name: cleanName,
      targetHost: cleanHost,
      targetPort: target.start,
      targetPortEnd: target.end,
      targetPortSync: targetSync,
      note: note.trim(),
      ...(protocols.includes("http")
        ? { httpOptions: { ...httpOptions, hostHeaderOverride: httpOptions.hostHeaderOverride.trim() } }
        : {}),
      ...(usesUDP(protocols) ? { udpOptions: { idleTimeoutSec: udpTimeout } } : {}),
    };

    setSaving(true);
    setError("");
    try {
      await onSubmit(payload, editing?.id ?? null);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SlideOver
      open={open}
      title={editing ? t("inbound.drawerEditTitle") : t("inbound.drawerAddTitle")}
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={saving} className={secondaryBtnClass}>
            {t("common.cancel")}
          </button>
          <button type="submit" form="inbound-rule-form" disabled={saving || syncedOverflow} className={primaryBtnClass}>
            {t("common.save")}
          </button>
        </>
      }
    >
      <form id="inbound-rule-form" onSubmit={(e) => void validateAndSubmit(e)} className="space-y-4">
        {error && (
          <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
            {error}
          </div>
        )}

        <div>
          <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
            {t("inbound.fieldName")}
          </label>
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("inbound.fieldNamePlaceholder")}
            className={inputClass}
            autoFocus
          />
        </div>

        <div>
          <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
            {t("inbound.fieldProtocol")}
          </label>
          <div className="grid grid-cols-3 gap-1.5">
            {ALL_PROTOS.map((proto) => {
              const active = protocols.includes(proto);
              return (
                <button
                  key={proto}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleProtocol(proto)}
                  className={`font-mono-num rounded-md border px-3 py-1.5 text-[12px] font-semibold uppercase transition-colors ${
                    active
                      ? "border-[#0F4C81] bg-[#EFF6FF] text-[#0F4C81] dark:border-[#38BDF8] dark:bg-[#38BDF8]/15 dark:text-[#38BDF8]"
                      : "border-[#E2E8F0] bg-[#FFFFFF] text-[#475569] hover:bg-[#F8FAFC] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#94A3B8]"
                  }`}
                >
                  {proto}
                </button>
              );
            })}
          </div>
          {protocols.includes("tcp") && protocols.includes("http") && (
            <p className="mt-1.5 text-[11px] text-[#475569] dark:text-[#94A3B8]">{t("inbound.sniffHint")}</p>
          )}
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldListenPort")}
            </label>
            <input
              type="text"
              value={listenPorts}
              onChange={(e) => setListenPorts(e.target.value)}
              placeholder="8080-8090"
              className={`${inputClass} font-mono-num`}
            />
          </div>
          <div className="col-span-2">
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldTargetHost")}
            </label>
            <input
              type="text"
              value={targetHost}
              onChange={(e) => setTargetHost(e.target.value)}
              placeholder="127.0.0.1"
              className={`${inputClass} font-mono-num`}
            />
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <label>
            <span className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldTargetStart")}
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={targetStart}
              onChange={(e) => setTargetStart(e.target.value)}
              className={`${inputClass} font-mono-num`}
            />
          </label>
          <label>
            <span className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldTargetEnd")}
            </span>
            <input
              type="text"
              inputMode="numeric"
              value={targetSync ? (syncedEnd ?? "") : manualEnd}
              onChange={(e) => setManualEnd(e.target.value)}
              readOnly={targetSync}
              aria-invalid={syncedOverflow}
              className={`${inputClass} font-mono-num read-only:opacity-75`}
            />
          </label>
        </div>

        <div className="rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
          <label className="flex items-center justify-between gap-3 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
            <span>{t("inbound.fieldTargetSync")}</span>
            <ToggleSwitch size="sm" checked={targetSync} onChange={setTargetSync} ariaLabel={t("inbound.fieldTargetSync")} />
          </label>
          <p className="mt-1 text-[11px] text-[#475569] dark:text-[#94A3B8]">
            {targetSync ? t("inbound.targetSyncOnHint") : t("inbound.targetSyncOffHint")}
          </p>
          {syncedOverflow && <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">{t("inbound.errSyncedTargetOverflow")}</p>}
        </div>

        <label className="block">
          <span className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
            {t("inbound.fieldNote")}
          </span>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("inbound.fieldNotePlaceholder")} className={inputClass} />
        </label>

        {protocols.includes("http") && (
          <div className="space-y-3 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-3.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
            <div className="text-[12px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.httpSection")}
            </div>
            <div className="grid grid-cols-3 gap-2.5">
              <div>
                <label className="mb-1 block text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                  {t("inbound.fieldTargetScheme")}
                </label>
                <select
                  value={httpOptions.targetScheme}
                  onChange={(e) =>
                    setHttpOptions((prev) => ({
                      ...prev,
                      targetScheme: e.target.value as "http" | "https",
                    }))
                  }
                  className={`${inputClass} font-mono-num`}
                >
                  <option value="http">http</option>
                  <option value="https">https</option>
                </select>
              </div>
              <div className="col-span-2">
                <label className="mb-1 block text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                  {t("inbound.fieldHostOverride")}
                </label>
                <input
                  type="text"
                  value={httpOptions.hostHeaderOverride}
                  onChange={(e) =>
                    setHttpOptions((prev) => ({ ...prev, hostHeaderOverride: e.target.value }))
                  }
                  placeholder={t("inbound.fieldHostOverridePlaceholder")}
                  className={`${inputClass} font-mono-num`}
                />
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              <label className="flex items-center justify-between gap-3 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
                <span>{t("inbound.fieldPreserveHost")}</span>
                <ToggleSwitch
                  size="sm"
                  checked={httpOptions.preserveHost}
                  onChange={(v) => setHttpOptions((prev) => ({ ...prev, preserveHost: v }))}
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
                <span>{t("inbound.fieldPassForwarded")}</span>
                <ToggleSwitch
                  size="sm"
                  checked={httpOptions.passForwardedHeaders}
                  onChange={(v) => setHttpOptions((prev) => ({ ...prev, passForwardedHeaders: v }))}
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
                <span>{t("inbound.fieldEnableAccessLog")}</span>
                <ToggleSwitch
                  size="sm"
                  checked={httpOptions.enableAccessLog}
                  onChange={(v) => setHttpOptions((prev) => ({ ...prev, enableAccessLog: v }))}
                />
              </label>
              <label className="flex items-center justify-between gap-3 text-[12px] text-[#0F172A] dark:text-[#F1F5F9]">
                <span>{t("inbound.fieldInsecureSkipVerify")}</span>
                <ToggleSwitch
                  size="sm"
                  checked={httpOptions.insecureSkipVerify}
                  onChange={(v) => setHttpOptions((prev) => ({ ...prev, insecureSkipVerify: v }))}
                />
              </label>
            </div>
          </div>
        )}

        {usesUDP(protocols) && (
          <div className="space-y-2.5 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-3.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
            <div className="text-[12px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.udpSection")}
            </div>
            <div>
              <label className="mb-1 block text-[11px] font-medium text-[#475569] dark:text-[#94A3B8]">
                {t("inbound.fieldIdleTimeout")}
              </label>
              <input
                type="number"
                min={5}
                max={3600}
                value={idleTimeoutSec}
                onChange={(e) => setIdleTimeoutSec(e.target.value)}
                className={`${inputClass} font-mono-num max-w-[160px]`}
              />
            </div>
          </div>
        )}

        <div className="flex items-center justify-between rounded-md border border-[#E2E8F0] px-3 py-2.5 dark:border-[#1E293B]">
          <span className="text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
            {t("inbound.fieldEnabled")}
          </span>
          <ToggleSwitch checked={enabled} onChange={setEnabled} />
        </div>
      </form>
    </SlideOver>
  );
};
