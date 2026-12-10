import React from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  ArrowDownToLine,
  ArrowUpFromLine,
  Globe,
  Monitor,
  Moon,
  RefreshCw,
  Server,
  Settings,
  Sun,
} from "lucide-react";
import { type NavPage, useApp } from "@/context/AppContext";
import type { ThemeMode } from "@/types/ipc";

const NAV_ITEMS: Array<{ id: NavPage; labelKey: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: "inbound", labelKey: "nav.inbound", icon: ArrowDownToLine },
  { id: "outbound", labelKey: "nav.outbound", icon: ArrowUpFromLine },
  { id: "profiles", labelKey: "nav.profiles", icon: Server },
  { id: "diagnostics", labelKey: "nav.diagnostics", icon: Activity },
  { id: "settings", labelKey: "nav.settings", icon: Settings },
];

export const Sidebar: React.FC = () => {
  const { t } = useTranslation();
  const {
    page,
    setPage,
    sidecar,
    settings,
    setThemeMode,
    setLanguageCode,
    restartSidecar,
    isPreviewMode,
    inbounds,
    outbound,
  } = useApp();

  const cycleTheme = () => {
    const order: ThemeMode[] = ["system", "light", "dark"];
    const idx = order.indexOf(settings.theme);
    const next = order[(idx + 1) % order.length];
    void setThemeMode(next);
  };

  const toggleLang = () => {
    void setLanguageCode(settings.language === "zh-CN" ? "en-US" : "zh-CN");
  };

  const ThemeIcon =
    settings.theme === "dark" ? Moon : settings.theme === "light" ? Sun : Monitor;
  const themeLabel =
    settings.theme === "dark"
      ? t("sidebar.themeDark")
      : settings.theme === "light"
        ? t("sidebar.themeLight")
        : t("sidebar.themeSystem");

  const enabledInboundCount = inbounds.filter((r) => r.enabled).length;
  const activeOutboundCount =
    (outbound.proxyListening ? 1 : 0) +
    outbound.forwards.filter((f) => outbound.forwardStatuses[f.id]?.listening).length;

  return (
    <aside className="flex h-full w-[212px] shrink-0 flex-col border-r border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
      {/* Brand Header */}
      <div className="flex items-center gap-2.5 border-b border-[#E2E8F0] px-3.5 py-3 dark:border-[#1E293B]">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#0F4C81] text-white dark:bg-[#1D4ED8]">
          <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" aria-hidden="true">
            <circle cx="6.5" cy="6.5" r="2" fill="currentColor" />
            <circle cx="17.5" cy="6.5" r="2" fill="#7DD3FC" />
            <circle cx="6.5" cy="17.5" r="2" fill="#7DD3FC" />
            <circle cx="17.5" cy="17.5" r="2" fill="currentColor" />
            <path
              d="M8.5 6.5h7M6.5 8.5v7M17.5 8.5v7M8.5 17.5h7"
              stroke="currentColor"
              strokeOpacity="0.6"
              strokeWidth="1.5"
            />
          </svg>
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[13px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
              {t("app.name")}
            </span>
            {isPreviewMode && (
              <span className="rounded border border-amber-300 bg-amber-50 px-1 py-0.2 text-[10px] font-medium text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
                {t("app.previewBadge")}
              </span>
            )}
          </div>
          <p className="truncate text-[11px] text-[#475569] dark:text-[#94A3B8]">
            {t("app.subtitle")}
          </p>
        </div>
      </div>

      {/* Primary Navigation */}
      <nav className="flex-1 space-y-0.5 overflow-y-auto px-2 py-2.5" aria-label="Main">
        {NAV_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = page === item.id;
          const counter =
            item.id === "inbound"
              ? enabledInboundCount
              : item.id === "outbound"
                ? activeOutboundCount
                : null;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setPage(item.id)}
              className={`group flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left text-[13px] font-medium transition-colors ${
                active
                  ? "bg-[#EFF6FF] text-[#0F4C81] dark:bg-[#38BDF8]/12 dark:text-[#38BDF8]"
                  : "text-[#475569] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E293B]/60 dark:hover:text-[#F1F5F9]"
              }`}
            >
              <Icon
                className={`h-4 w-4 shrink-0 ${
                  active
                    ? "text-[#0F4C81] dark:text-[#38BDF8]"
                    : "text-[#64748B] group-hover:text-[#0F172A] dark:text-[#64748B] dark:group-hover:text-[#F1F5F9]"
                }`}
              />
              <span className="flex-1 truncate">{t(item.labelKey)}</span>
              {counter !== null && counter > 0 && (
                <span
                  className={`font-mono-num rounded px-1.5 py-0.5 text-[10px] ${
                    active
                      ? "bg-[#0F4C81]/12 text-[#0F4C81] dark:bg-[#38BDF8]/20 dark:text-[#38BDF8]"
                      : "bg-[#F1F5F9] text-[#475569] dark:bg-[#1E293B] dark:text-[#94A3B8]"
                  }`}
                >
                  {counter}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      {/* Bottom Sidecar Health & Quick Toggles */}
      <div className="border-t border-[#E2E8F0] p-2.5 dark:border-[#1E293B]">
        <div className="mb-2 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-2.5 py-2 dark:border-[#1E293B] dark:bg-[#0B1120]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  sidecar.running ? "bg-emerald-500" : "bg-red-500"
                }`}
              />
              <span className="truncate text-[11px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {sidecar.running ? t("sidebar.sidecarOnline") : t("sidebar.sidecarOffline")}
              </span>
            </div>
            <button
              type="button"
              title={t("sidebar.restartCore")}
              onClick={() => void restartSidecar()}
              className="rounded p-1 text-[#475569] hover:bg-[#E2E8F0]/70 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
            >
              <RefreshCw className="h-3 w-3" />
            </button>
          </div>
          <div className="font-mono-num mt-1 flex items-center justify-between text-[10px] text-[#475569] dark:text-[#94A3B8]">
            <span>v{sidecar.version || "0.1.0"}</span>
            <span>{sidecar.pid ? `PID ${sidecar.pid}` : "PID --"}</span>
          </div>
          {sidecar.lastError && (
            <p className="mt-1 truncate text-[10px] text-red-600 dark:text-red-400" title={sidecar.lastError}>
              {sidecar.lastError}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={cycleTheme}
            title={t("sidebar.toggleTheme")}
            className="flex items-center justify-center gap-1.5 rounded-md border border-[#E2E8F0] bg-[#FFFFFF] px-2 py-1.5 text-[11px] font-medium text-[#475569] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
          >
            <ThemeIcon className="h-3.5 w-3.5" />
            <span className="truncate">{themeLabel}</span>
          </button>
          <button
            type="button"
            onClick={toggleLang}
            title={t("sidebar.toggleLanguage")}
            className="flex items-center justify-center gap-1.5 rounded-md border border-[#E2E8F0] bg-[#FFFFFF] px-2 py-1.5 text-[11px] font-medium text-[#475569] hover:bg-[#F8FAFC] hover:text-[#0F172A] dark:border-[#1E293B] dark:bg-[#111827] dark:text-[#94A3B8] dark:hover:bg-[#1E293B] dark:hover:text-[#F1F5F9]"
          >
            <Globe className="h-3.5 w-3.5" />
            <span>{settings.language === "zh-CN" ? "中文" : "EN"}</span>
          </button>
        </div>
      </div>
    </aside>
  );
};
