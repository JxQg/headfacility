import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";
import { Copy } from "lucide-react";
import { Modal, secondaryBtnClass } from "@/components/ui/Primitives";
import type { InboundRule } from "@/types/ipc";
import { buildServiceEndpoint } from "@/utils/format";
import { effectiveProtocols } from "@/utils/inbound";

interface Props {
  rule: InboundRule | null;
  tailnetIp: string;
  magicDns: string;
  onClose: () => void;
  onCopy: (text: string) => void;
}

export const InboundQrModal: React.FC<Props> = ({ rule, tailnetIp, magicDns, onClose, onCopy }) => {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"ip" | "dns">("ip");
  const [svgMarkup, setSvgMarkup] = useState<string>("");

  const hasIp = Boolean(tailnetIp);
  const hasDns = Boolean(magicDns);

  useEffect(() => {
    if (rule) {
      setMode(hasIp ? "ip" : "dns");
    }
  }, [rule, hasIp]);

  const host = mode === "ip" ? tailnetIp : magicDns;
  // The Tailnet HTTP listener always serves plaintext HTTP inside WireGuard.
  const primary = rule ? (effectiveProtocols(rule).includes("http") ? "http" : effectiveProtocols(rule).includes("tcp") ? "tcp" : "udp") : "tcp";
  const endpoint = rule && host ? buildServiceEndpoint(host, rule.listenPort, primary, "http") : "";

  useEffect(() => {
    let active = true;
    if (!endpoint) {
      setSvgMarkup("");
      return;
    }
    QRCode.toString(endpoint, {
      type: "svg",
      margin: 2,
      width: 220,
      color: { dark: "#0F172A", light: "#FFFFFF" },
    })
      .then((svg) => {
        if (active) setSvgMarkup(svg);
      })
      .catch(() => {
        if (active) setSvgMarkup("");
      });
    return () => {
      active = false;
    };
  }, [endpoint]);

  return (
    <Modal
      open={Boolean(rule)}
      title={rule ? `${t("inbound.qrTitle")} · ${rule.name}` : t("inbound.qrTitle")}
      subtitle={t("inbound.qrDesc")}
      onClose={onClose}
      widthClass="max-w-sm"
      footer={
        <>
          <button
            type="button"
            disabled={!endpoint}
            onClick={() => endpoint && onCopy(endpoint)}
            className={secondaryBtnClass}
          >
            <Copy className="h-3.5 w-3.5" />
            {t("common.copy")}
          </button>
          <button type="button" onClick={onClose} className={secondaryBtnClass}>
            {t("common.close")}
          </button>
        </>
      }
    >
      <div className="flex flex-col items-center gap-3">
        <div className="inline-flex rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-0.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
          <button
            type="button"
            disabled={!hasIp}
            onClick={() => setMode("ip")}
            className={`rounded px-3 py-1 text-[12px] font-medium transition-colors disabled:opacity-40 ${
              mode === "ip"
                ? "bg-white text-[#0F172A] shadow-xs dark:bg-[#1E293B] dark:text-[#F1F5F9]"
                : "text-[#475569] dark:text-[#94A3B8]"
            }`}
          >
            {t("inbound.qrUseIp")}
          </button>
          <button
            type="button"
            disabled={!hasDns}
            onClick={() => setMode("dns")}
            className={`rounded px-3 py-1 text-[12px] font-medium transition-colors disabled:opacity-40 ${
              mode === "dns"
                ? "bg-white text-[#0F172A] shadow-xs dark:bg-[#1E293B] dark:text-[#F1F5F9]"
                : "text-[#475569] dark:text-[#94A3B8]"
            }`}
          >
            {t("inbound.qrUseDns")}
          </button>
        </div>

        {endpoint && svgMarkup ? (
          <>
            <div
              className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white p-2"
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
            <div className="font-mono-num w-full break-all rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-center text-[12px] text-[#0F172A] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9]">
              {endpoint}
            </div>
          </>
        ) : (
          <div className="w-full rounded-md border border-dashed border-[#CBD5E1] bg-[#F8FAFC] px-4 py-8 text-center text-[12px] text-[#475569] dark:border-[#334155] dark:bg-[#0B1120] dark:text-[#94A3B8]">
            {t("inbound.qrNodeOfflineHint")}
          </div>
        )}
      </div>
    </Modal>
  );
};
