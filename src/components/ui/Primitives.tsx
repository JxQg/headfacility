import React, { useEffect } from "react";
import { X } from "lucide-react";

export const ToggleSwitch: React.FC<{
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
  ariaLabel?: string;
  size?: "sm" | "md";
}> = ({ checked, disabled, onChange, ariaLabel, size = "md" }) => {
  const track = size === "sm" ? "h-4 w-7" : "h-5 w-9";
  const thumb = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5";
  const shift = size === "sm" ? "translate-x-3" : "translate-x-4";

  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => !disabled && onChange(!checked)}
      className={`relative inline-flex shrink-0 items-center rounded-full border transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-[#0F4C81] dark:focus-visible:ring-[#38BDF8] ${
        checked
          ? "border-emerald-600 bg-emerald-600 dark:border-emerald-500 dark:bg-emerald-500"
          : "border-[#CBD5E1] bg-[#E2E8F0] dark:border-[#334155] dark:bg-[#1E293B]"
      } ${disabled ? "opacity-50" : ""} ${track}`}
    >
      <span
        className={`pointer-events-none inline-block rounded-full bg-white shadow-xs transition-transform ${thumb} ${
          checked ? shift : "translate-x-0.5"
        }`}
      />
    </button>
  );
};

export type BadgeTone = "emerald" | "amber" | "red" | "slate" | "blue";

const TONE_MAP: Record<BadgeTone, string> = {
  emerald:
    "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-500/30 dark:bg-emerald-500/10 dark:text-emerald-300",
  amber:
    "border-amber-200 bg-amber-50 text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300",
  red:
    "border-red-200 bg-red-50 text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300",
  slate:
    "border-[#E2E8F0] bg-[#F1F5F9] text-[#475569] dark:border-[#1E293B] dark:bg-[#1E293B]/80 dark:text-[#94A3B8]",
  blue:
    "border-[#BFDBFE] bg-[#EFF6FF] text-[#0F4C81] dark:border-[#38BDF8]/30 dark:bg-[#38BDF8]/10 dark:text-[#38BDF8]",
};

export const Badge: React.FC<{
  tone?: BadgeTone;
  dot?: boolean;
  mono?: boolean;
  className?: string;
  children: React.ReactNode;
}> = ({ tone = "slate", dot = false, mono = false, className = "", children }) => {
  const dotColor =
    tone === "emerald"
      ? "bg-emerald-500"
      : tone === "amber"
        ? "bg-amber-500"
        : tone === "red"
          ? "bg-red-500"
          : tone === "blue"
            ? "bg-[#0F4C81] dark:bg-[#38BDF8]"
            : "bg-slate-400";

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded border px-1.5 py-0.5 text-[11px] font-medium leading-tight ${TONE_MAP[tone]} ${
        mono ? "font-mono-num" : ""
      } ${className}`}
    >
      {dot && <span className={`h-1.5 w-1.5 rounded-full ${dotColor}`} />}
      {children}
    </span>
  );
};

export const Modal: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  widthClass?: string;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ open, title, subtitle, onClose, widthClass = "max-w-lg", footer, children }) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={`flex max-h-[88vh] w-full flex-col rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] shadow-xl dark:border-[#1E293B] dark:bg-[#111827] ${widthClass}`}
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">{title}</h3>
            {subtitle && (
              <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="overflow-y-auto px-4 py-3.5">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] bg-[#F8FAFC] px-4 py-2.5 dark:border-[#1E293B] dark:bg-[#0B1120]/60">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

export const SlideOver: React.FC<{
  open: boolean;
  title: string;
  subtitle?: string;
  onClose: () => void;
  footer?: React.ReactNode;
  children: React.ReactNode;
}> = ({ open, title, subtitle, onClose, footer, children }) => {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-slate-950/40 backdrop-blur-[1px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className="flex h-full w-full max-w-[460px] flex-col border-l border-[#E2E8F0] bg-[#FFFFFF] shadow-2xl dark:border-[#1E293B] dark:bg-[#111827]"
      >
        <div className="flex items-start justify-between gap-4 border-b border-[#E2E8F0] px-5 py-3.5 dark:border-[#1E293B]">
          <div className="min-w-0">
            <h3 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">{title}</h3>
            {subtitle && (
              <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-[#E2E8F0] bg-[#F8FAFC] px-5 py-3 dark:border-[#1E293B] dark:bg-[#0B1120]/60">
            {footer}
          </div>
        )}
      </div>
    </div>
  );
};

export const ConfirmDialog: React.FC<{
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  cancelLabel: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}> = ({
  open,
  title,
  description,
  confirmLabel,
  cancelLabel,
  danger = false,
  busy = false,
  onConfirm,
  onCancel,
}) => (
  <Modal
    open={open}
    title={title}
    onClose={onCancel}
    widthClass="max-w-md"
    footer={
      <>
        <button
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="rounded-md border border-[#E2E8F0] bg-white px-3 py-1.5 text-[12px] font-medium text-[#0F172A] hover:bg-[#F8FAFC] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F1F5F9] dark:hover:bg-[#1E293B]"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className={`rounded-md px-3 py-1.5 text-[12px] font-medium text-white transition-colors ${
            danger
              ? "bg-red-600 hover:bg-red-700 dark:bg-red-600 dark:hover:bg-red-500"
              : "bg-[#0F4C81] hover:bg-[#0B3A63] dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]"
          } disabled:opacity-50`}
        >
          {confirmLabel}
        </button>
      </>
    }
  >
    <p className="text-[13px] leading-relaxed text-[#475569] dark:text-[#94A3B8]">{description}</p>
  </Modal>
);

export const inputClass =
  "w-full rounded-md border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 py-1.5 text-[13px] text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#0F4C81] focus:outline-none focus:ring-1 focus:ring-[#0F4C81] dark:border-[#1E293B] dark:bg-[#0B1120] dark:text-[#F1F5F9] dark:placeholder:text-[#64748B] dark:focus:border-[#38BDF8] dark:focus:ring-[#38BDF8]";

export const primaryBtnClass =
  "inline-flex items-center justify-center gap-1.5 rounded-md bg-[#0F4C81] px-3 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-[#0B3A63] disabled:opacity-50 dark:bg-[#2563EB] dark:hover:bg-[#1D4ED8]";

export const secondaryBtnClass =
  "inline-flex items-center justify-center gap-1.5 rounded-md border border-[#E2E8F0] bg-[#FFFFFF] px-2.5 py-1.5 text-[12px] font-medium text-[#0F172A] transition-colors hover:bg-[#F8FAFC] disabled:opacity-50 dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F1F5F9] dark:hover:bg-[#1E293B]";

export const iconBtnClass =
  "inline-flex items-center justify-center rounded p-1.5 text-[#475569] transition-colors hover:bg-[#F1F5F9] hover:text-[#0F172A] disabled:opacity-40 dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]";
