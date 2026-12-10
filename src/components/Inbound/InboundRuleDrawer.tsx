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
  const [protocol, setProtocol] = useState<InboundProtocol>("tcp");
  const [listenPort, setListenPort] = useState("8080");
  const [targetHost, setTargetHost] = useState("127.0.0.1");
  const [targetPort, setTargetPort] = useState("8080");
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
      setName(editing.name);
      setProtocol(editing.protocol);
      setListenPort(String(editing.listenPort));
      setTargetHost(editing.targetHost);
      setTargetPort(String(editing.targetPort));
      setNote(editing.note);
      setEnabled(editing.enabled);
      setHttpOptions(editing.httpOptions ? { ...editing.httpOptions } : { ...DEFAULT_HTTP_OPTS });
      setIdleTimeoutSec(String(editing.udpOptions?.idleTimeoutSec ?? 60));
    } else {
      setName("");
      setProtocol("tcp");
      setListenPort("8080");
      setTargetHost("127.0.0.1");
      setTargetPort("8080");
      setNote("");
      setEnabled(true);
      setHttpOptions({ ...DEFAULT_HTTP_OPTS });
      setIdleTimeoutSec("60");
    }
  }, [open, editing]);

  const validateAndSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      setError(t("inbound.errNameRequired"));
      return;
    }
    const lp = Number(listenPort);
    const tp = Number(targetPort);
    if (!Number.isInteger(lp) || lp < 1 || lp > 65535 || !Number.isInteger(tp) || tp < 1 || tp > 65535) {
      setError(t("inbound.errPortRange"));
      return;
    }
    const cleanHost = targetHost.trim();
    if (!cleanHost) {
      setError(t("inbound.errTargetHostRequired"));
      return;
    }

    // TCP & HTTP share the TCP transport port space; UDP has its own port space.
    const sameTransport = (a: InboundProtocol, b: InboundProtocol) =>
      (a === "udp" && b === "udp") || (a !== "udp" && b !== "udp");
    const conflict = existingRules.find(
      (r) =>
        r.id !== editing?.id &&
        r.profileId === profileId &&
        sameTransport(r.protocol, protocol) &&
        r.listenPort === lp,
    );
    if (conflict) {
      setError(
        t("inbound.errPortConflict", {
          protocol: protocol === "udp" ? "UDP" : "TCP/HTTP",
          port: lp,
          rule: conflict.name,
        }),
      );
      return;
    }

    const udpTimeout = Number(idleTimeoutSec);
    if (protocol === "udp" && (!Number.isInteger(udpTimeout) || udpTimeout < 5 || udpTimeout > 3600)) {
      setError(t("inbound.errUdpTimeout"));
      return;
    }

    const payload: InboundRuleCreateRequest = {
      profileId,
      name: cleanName,
      enabled,
      protocol,
      listenPort: lp,
      targetHost: cleanHost,
      targetPort: tp,
      note: note.trim(),
      ...(protocol === "http" ? { httpOptions: { ...httpOptions, hostHeaderOverride: httpOptions.hostHeaderOverride.trim() } } : {}),
      ...(protocol === "udp" ? { udpOptions: { idleTimeoutSec: udpTimeout } } : {}),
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
          <button type="submit" form="inbound-rule-form" disabled={saving} className={primaryBtnClass}>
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
            {(["tcp", "http", "udp"] as InboundProtocol[]).map((proto) => (
              <button
                key={proto}
                type="button"
                onClick={() => setProtocol(proto)}
                className={`font-mono-num rounded-md border px-3 py-1.5 text-[12px] font-semibold uppercase transition-colors ${
                  protocol === proto
                    ? "border-[#0F4C81] bg-[#EFF6FF] text-[#0F4C81] dark:border-[#38BDF8] dark:bg-[#38BDF8]/15 dark:text-[#38BDF8]"
                    : "border-[#E2E8F0] bg-[#FFFFFF] text-[#475569] hover:bg-[#F8FAFC] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#94A3B8]"
                }`}
              >
                {proto}
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldListenPort")}
            </label>
            <input
              type="number"
              min={1}
              max={65535}
              value={listenPort}
              onChange={(e) => setListenPort(e.target.value)}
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

        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldTargetPort")}
            </label>
            <input
              type="number"
              min={1}
              max={65535}
              value={targetPort}
              onChange={(e) => setTargetPort(e.target.value)}
              className={`${inputClass} font-mono-num`}
            />
          </div>
          <div className="col-span-2">
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("inbound.fieldNote")}
            </label>
            <input
              type="text"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder={t("inbound.fieldNotePlaceholder")}
              className={inputClass}
            />
          </div>
        </div>

        {protocol === "http" && (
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

        {protocol === "udp" && (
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
