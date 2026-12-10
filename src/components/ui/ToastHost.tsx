import React from "react";
import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { useApp } from "@/context/AppContext";

export const ToastHost: React.FC = () => {
  const { toasts, dismissToast } = useApp();
  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed right-4 bottom-10 z-[60] flex max-w-sm flex-col gap-2">
      {toasts.map((toast) => {
        const styles =
          toast.kind === "success"
            ? "border-emerald-200 bg-white text-[#0F172A] dark:border-emerald-500/30 dark:bg-[#111827] dark:text-[#F1F5F9]"
            : toast.kind === "error"
              ? "border-red-200 bg-white text-[#0F172A] dark:border-red-500/30 dark:bg-[#111827] dark:text-[#F1F5F9]"
              : "border-[#E2E8F0] bg-white text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#F1F5F9]";
        const Icon =
          toast.kind === "success" ? CheckCircle2 : toast.kind === "error" ? AlertCircle : Info;
        const iconColor =
          toast.kind === "success"
            ? "text-emerald-600 dark:text-emerald-400"
            : toast.kind === "error"
              ? "text-red-600 dark:text-red-400"
              : "text-[#0F4C81] dark:text-[#38BDF8]";

        return (
          <div
            key={toast.id}
            className={`pointer-events-auto flex items-start gap-2 rounded-md border px-3 py-2 text-[12px] shadow-lg ${styles}`}
          >
            <Icon className={`mt-0.5 h-3.5 w-3.5 shrink-0 ${iconColor}`} />
            <span className="flex-1 break-all">{toast.message}</span>
            <button
              type="button"
              onClick={() => dismissToast(toast.id)}
              className="rounded p-0.5 text-[#94A3B8] hover:text-[#0F172A] dark:hover:text-[#F1F5F9]"
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
