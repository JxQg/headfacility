import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Globe, Monitor, Moon, Sun } from "lucide-react";
import { isTauriRuntime } from "@/api/client";
import { BrandIcon } from "@/components/ui/BrandIcon";
import { useApp } from "@/context/AppContext";
import type { NodeState, ThemeMode } from "@/types/ipc";

export function useCustomWindowsChrome(): boolean {
  const tauri = isTauriRuntime();
  if (!tauri) return true; // Always show in browser preview mode
  if (typeof navigator === "undefined") return true;
  return !/Mac|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

function statusDotClass(state: NodeState): string {
  switch (state) {
    case "running":
      return "bg-emerald-500 shadow-[0_0_0_2.5px_rgba(16,185,129,0.2)]";
    case "starting":
    case "needs_login":
    case "stopping":
      return "bg-amber-500 shadow-[0_0_0_2.5px_rgba(245,158,11,0.2)]";
    case "error":
      return "bg-red-500 shadow-[0_0_0_2.5px_rgba(239,68,68,0.2)]";
    default:
      return "bg-slate-400 dark:bg-slate-500";
  }
}

export const WindowTitleBar: React.FC = () => {
  const showChrome = useCustomWindowsChrome();
  const { t } = useTranslation();
  const {
    activeProfile,
    status,
    sidecar,
    settings,
    isPreviewMode,
    setThemeMode,
    setLanguageCode,
    setPage,
  } = useApp();

  const [maximized, setMaximized] = useState(false);
  const [focused, setFocused] = useState(true);

  useEffect(() => {
    if (!showChrome) return;
    const onFocus = () => setFocused(true);
    const onBlur = () => setFocused(false);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [showChrome]);

  useEffect(() => {
    if (!showChrome || !isTauriRuntime()) return;
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    let mounted = true;

    void win.isMaximized().then((val) => {
      if (mounted) setMaximized(val);
    });
    void win
      .onResized(() => {
        void win.isMaximized().then((val) => {
          if (mounted) setMaximized(val);
        });
      })
      .then((fn) => {
        if (mounted) {
          unlisten = fn;
        } else {
          fn();
        }
      });

    return () => {
      mounted = false;
      if (unlisten) unlisten();
    };
  }, [showChrome]);

  if (!showChrome) return null;

  const cycleTheme = () => {
    const order: ThemeMode[] = ["system", "light", "dark"];
    const idx = order.indexOf(settings.theme);
    void setThemeMode(order[(idx + 1) % order.length]);
  };

  const toggleLang = () => {
    void setLanguageCode(settings.language === "zh-CN" ? "en-US" : "zh-CN");
  };

  const handleMinimize = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().minimize();
  };

  const handleToggleMaximize = () => {
    if (!isTauriRuntime()) {
      setMaximized((prev) => !prev);
      return;
    }
    void getCurrentWindow().toggleMaximize();
  };

  const handleClose = () => {
    if (!isTauriRuntime()) return;
    void getCurrentWindow().close();
  };

  const ThemeIcon =
    settings.theme === "dark" ? Moon : settings.theme === "light" ? Sun : Monitor;
  const themeLabel =
    settings.theme === "dark"
      ? t("sidebar.themeDark")
      : settings.theme === "light"
        ? t("sidebar.themeLight")
        : t("sidebar.themeSystem");

  const profileName = activeProfile?.name || t("topbar.noProfile");
  const nodeHost = status.hostname || activeProfile?.hostname || "";
  const versionText = sidecar.version ? `v${sidecar.version.replace(/^v/, "")}` : "v0.1.1";

  return (
    <div
      data-tauri-drag-region
      onDoubleClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        handleToggleMaximize();
      }}
      className={`flex h-[38px] shrink-0 items-center justify-between border-b border-[#E2E8F0] bg-[#F3F6FA] pl-3 select-none transition-colors dark:border-[#1E293B] dark:bg-[#0F1626] ${
        focused ? "" : "bg-[#F8FAFC] dark:bg-[#111827]"
      }`}
    >
      {/* Left: Brand Identity */}
      <div
        data-tauri-drag-region
        className={`flex min-w-0 items-center gap-2 transition-opacity ${focused ? "opacity-100" : "opacity-60"}`}
      >
        <BrandIcon size={20} />
        <span
          data-tauri-drag-region
          className="truncate text-[12.5px] font-bold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]"
        >
          {t("app.name")}
        </span>
        <span
          data-tauri-drag-region
          className="font-mono-num hidden rounded border border-[#E2E8F0] bg-white/70 px-1.5 py-0.5 text-[10px] font-medium text-[#64748B] sm:inline-block dark:border-[#243044] dark:bg-[#161F33] dark:text-[#94A3B8]"
        >
          {versionText}
        </span>
        {isPreviewMode && (
          <span className="rounded border border-amber-300/80 bg-amber-50 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
            {t("app.previewBadge")}
          </span>
        )}
      </div>

      {/* Center: Compact Live Control-Plane Context Pill */}
      <button
        type="button"
        onClick={() => setPage("profiles")}
        title={t("window.switchProfileHint")}
        className={`hidden max-w-[360px] items-center gap-2 rounded-full border border-[#E2E8F0] bg-white px-3 py-1 text-[11.5px] text-[#475569] transition-all hover:border-[#CBD5E1] hover:text-[#0F172A] md:inline-flex dark:border-[#243044] dark:bg-[#141D30] dark:text-[#94A3B8] dark:hover:border-[#334155] dark:hover:text-[#F1F5F9] ${
          focused ? "opacity-100" : "opacity-60"
        }`}
      >
        <span className={`h-[7px] w-[7px] shrink-0 rounded-full ${statusDotClass(status.state)}`} />
        <span className="truncate font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
          {profileName}
        </span>
        {nodeHost && (
          <>
            <span className="text-[#94A3B8] dark:text-[#475569]">·</span>
            <span className="font-mono-num truncate text-[11px] text-[#64748B] dark:text-[#94A3B8]">
              {nodeHost}
            </span>
          </>
        )}
      </button>

      {/* Right: Quick Toggles + Windows 11 Caption Controls */}
      <div className="flex h-full shrink-0 items-center">
        <div
          className={`flex items-center gap-0.5 pr-2 transition-opacity ${focused ? "opacity-100" : "opacity-60"}`}
        >
          <button
            type="button"
            onClick={cycleTheme}
            title={t("sidebar.toggleTheme")}
            aria-label={t("sidebar.toggleTheme")}
            className="inline-flex h-[26px] items-center gap-1.5 rounded-md px-2 text-[11px] font-medium text-[#475569] transition-colors hover:bg-black/5 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/8 dark:hover:text-[#F1F5F9]"
          >
            <ThemeIcon className="h-3.5 w-3.5" />
            <span className="hidden sm:inline">{themeLabel}</span>
          </button>
          <button
            type="button"
            onClick={toggleLang}
            title={t("sidebar.toggleLanguage")}
            aria-label={t("sidebar.toggleLanguage")}
            className="inline-flex h-[26px] items-center gap-1 rounded-md px-2 text-[11px] font-medium text-[#475569] transition-colors hover:bg-black/5 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/8 dark:hover:text-[#F1F5F9]"
          >
            <Globe className="h-3 w-3" />
            <span>{settings.language === "zh-CN" ? "中文" : "EN"}</span>
          </button>
        </div>

        <div className="h-4 w-px bg-[#DCE3EC] dark:bg-[#243044]" />

        <div className="flex h-full items-stretch">
          <button
            type="button"
            onClick={handleMinimize}
            title={t("window.minimize")}
            aria-label={t("window.minimize")}
            className="inline-flex h-full w-[46px] items-center justify-center text-[#475569] transition-colors hover:bg-black/6 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/8 dark:hover:text-[#F1F5F9]"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1 5h8" stroke="currentColor" strokeWidth="1.1" />
            </svg>
          </button>

          <button
            type="button"
            onClick={handleToggleMaximize}
            title={maximized ? t("window.restore") : t("window.maximize")}
            aria-label={maximized ? t("window.restore") : t("window.maximize")}
            className="inline-flex h-full w-[46px] items-center justify-center text-[#475569] transition-colors hover:bg-black/6 hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:bg-white/8 dark:hover:text-[#F1F5F9]"
          >
            {maximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <path
                  d="M3.2 2.2V1.5H8.5V6.8H7.8"
                  stroke="currentColor"
                  strokeWidth="1.05"
                />
                <rect
                  x="1.5"
                  y="3.2"
                  width="5.3"
                  height="5.3"
                  rx="0.7"
                  stroke="currentColor"
                  strokeWidth="1.05"
                />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect
                  x="1.5"
                  y="1.5"
                  width="7"
                  height="7"
                  rx="0.9"
                  stroke="currentColor"
                  strokeWidth="1.1"
                />
              </svg>
            )}
          </button>

          <button
            type="button"
            onClick={handleClose}
            title={t("window.close")}
            aria-label={t("window.close")}
            className="inline-flex h-full w-[46px] items-center justify-center text-[#475569] transition-colors hover:bg-[#C42B1C] hover:text-white active:bg-[#B3271A] dark:text-[#94A3B8] dark:hover:bg-[#C42B1C] dark:hover:text-white"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path d="M1.5 1.5l7 7M8.5 1.5l-7 7" stroke="currentColor" strokeWidth="1.15" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  );
};
