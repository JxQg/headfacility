import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Copy, Download, RefreshCw, Upload } from "lucide-react";
import { coreApi, openTextFile, saveTextFile } from "@/api/client";
import { useApp } from "@/context/AppContext";
import {
  ToggleSwitch,
  inputClass,
  primaryBtnClass,
  secondaryBtnClass,
} from "@/components/ui/Primitives";
import type {
  ConfigExportBundle,
  LanguageCode,
  MihomoSnippetResponse,
  ThemeMode,
} from "@/types/ipc";
import { parseErrorMessage } from "@/utils/format";

export const SettingsPage: React.FC = () => {
  const { t } = useTranslation();
  const {
    settings,
    selectedProfileId,
    updateSettings,
    refreshAll,
    copyWithToast,
    notify,
  } = useApp();

  const [retentionInput, setRetentionInput] = useState(String(settings.logRetentionLimit));
  const [snippet, setSnippet] = useState<MihomoSnippetResponse | null>(null);
  const [snippetTab, setSnippetTab] = useState<"yaml" | "js">("yaml");
  const [snippetLoading, setSnippetLoading] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);

  useEffect(() => {
    setRetentionInput(String(settings.logRetentionLimit));
  }, [settings.logRetentionLimit]);

  const loadSnippet = async () => {
    setSnippetLoading(true);
    try {
      const res = await coreApi.getMihomoSnippet(selectedProfileId ?? undefined);
      setSnippet(res);
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setSnippetLoading(false);
    }
  };

  useEffect(() => {
    void loadSnippet();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedProfileId]);

  const handleRetentionBlur = async () => {
    const parsed = Number(retentionInput);
    const clamped = Number.isFinite(parsed) ? Math.min(20000, Math.max(200, Math.round(parsed))) : 2000;
    setRetentionInput(String(clamped));
    if (clamped !== settings.logRetentionLimit) {
      await updateSettings({ ...settings, logRetentionLimit: clamped });
      notify(t("settings.settingsSavedToast"), "success");
    }
  };

  const handleExportConfig = async () => {
    setBackupBusy(true);
    try {
      const bundle = await coreApi.exportConfig();
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const saved = await saveTextFile({
        defaultName: `headfacility-config-${stamp}.json`,
        content: JSON.stringify(bundle, null, 2),
        filterName: "JSON",
        extensions: ["json"],
      });
      if (saved) {
        notify(t("settings.exportSuccess", { path: saved }), "success");
      }
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setBackupBusy(false);
    }
  };

  const handleImportConfig = async () => {
    setBackupBusy(true);
    try {
      const raw = await openTextFile({ filterName: "JSON", extensions: ["json"] });
      if (!raw) return;
      let parsed: ConfigExportBundle;
      try {
        parsed = JSON.parse(raw) as ConfigExportBundle;
      } catch {
        notify(t("settings.importInvalid"), "error");
        return;
      }
      if (!parsed || parsed.schemaVersion !== 1) {
        notify(t("settings.importInvalid"), "error");
        return;
      }
      const res = await coreApi.importConfig(parsed);
      await refreshAll();
      notify(
        t("settings.importSuccess", {
          profiles: res.importedProfiles,
          inbounds: res.importedInbounds,
        }),
        "success",
      );
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setBackupBusy(false);
    }
  };

  const currentSnippetText =
    snippetTab === "yaml" ? (snippet?.yamlRules ?? "") : (snippet?.jsOverrideSnippet ?? "");

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
          {t("settings.title")}
        </h1>
        <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
          {t("settings.subtitle")}
        </p>
      </div>

      {/* General Preferences */}
      <section className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
            {t("settings.generalTitle")}
          </h2>
        </div>

        <div className="divide-y divide-[#E2E8F0] dark:divide-[#1E293B]">
          {/* Language */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.languageLabel")}
            </div>
            <div className="inline-flex rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-0.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
              {(
                [
                  ["zh-CN", "简体中文"],
                  ["en-US", "English"],
                ] as Array<[LanguageCode, string]>
              ).map(([code, label]) => (
                <button
                  key={code}
                  type="button"
                  onClick={async () => {
                    await updateSettings({ ...settings, language: code });
                    notify(t("settings.settingsSavedToast"), "success");
                  }}
                  className={`rounded px-3 py-1 text-[12px] font-medium transition-colors ${
                    settings.language === code
                      ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                      : "text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Theme */}
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.themeLabel")}
            </div>
            <div className="inline-flex rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-0.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
              {(
                [
                  ["system", t("sidebar.themeSystem")],
                  ["light", t("sidebar.themeLight")],
                  ["dark", t("sidebar.themeDark")],
                ] as Array<[ThemeMode, string]>
              ).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  onClick={async () => {
                    await updateSettings({ ...settings, theme: mode });
                    notify(t("settings.settingsSavedToast"), "success");
                  }}
                  className={`rounded px-3 py-1 text-[12px] font-medium transition-colors ${
                    settings.theme === mode
                      ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                      : "text-[#475569] hover:text-[#0F172A] dark:text-[#94A3B8] dark:hover:text-[#F1F5F9]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* Launch at Login */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.launchAtLoginLabel")}
              </div>
              <div className="text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                {t("settings.launchAtLoginDesc")}
              </div>
            </div>
            <ToggleSwitch
              checked={settings.launchAtLogin}
              onChange={async (v) => {
                await updateSettings({ ...settings, launchAtLogin: v }, true);
                notify(t("settings.settingsSavedToast"), "success");
              }}
            />
          </div>

          {/* Start Minimized */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.startMinimizedLabel")}
              </div>
              <div className="text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                {t("settings.startMinimizedDesc")}
              </div>
            </div>
            <ToggleSwitch
              checked={settings.startMinimized}
              onChange={async (v) => {
                await updateSettings({ ...settings, startMinimized: v });
                notify(t("settings.settingsSavedToast"), "success");
              }}
            />
          </div>

          {/* Close to Tray */}
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.closeToTrayLabel")}
              </div>
              <div className="text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                {t("settings.closeToTrayDesc")}
              </div>
            </div>
            <ToggleSwitch
              checked={settings.closeToTray}
              onChange={async (v) => {
                await updateSettings({ ...settings, closeToTray: v });
                notify(t("settings.settingsSavedToast"), "success");
              }}
            />
          </div>

          {/* Log Retention */}
          <div className="flex flex-wrap items-center justify-between gap-4 px-4 py-3">
            <div>
              <div className="text-[13px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("settings.logRetentionLabel")}
              </div>
              <div className="text-[11.5px] text-[#475569] dark:text-[#94A3B8]">
                {t("settings.logRetentionDesc")}
              </div>
            </div>
            <input
              type="number"
              min={200}
              max={20000}
              step={100}
              value={retentionInput}
              onChange={(e) => setRetentionInput(e.target.value)}
              onBlur={() => void handleRetentionBlur()}
              className={`${inputClass} font-mono-num w-28 text-right`}
            />
          </div>
        </div>
      </section>

      {/* Mihomo / Clash Coexistence Helper */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#E2E8F0] px-4 py-3 dark:border-[#1E293B]">
          <div>
            <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.mihomoTitle")}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("settings.mihomoDesc")}
            </p>
          </div>
          <button
            type="button"
            disabled={snippetLoading}
            onClick={() => void loadSnippet()}
            className={secondaryBtnClass}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${snippetLoading ? "animate-spin" : ""}`} />
            {t("common.refresh")}
          </button>
        </div>

        <div className="p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-0.5 dark:border-[#1E293B] dark:bg-[#0B1120]">
                <button
                  type="button"
                  onClick={() => setSnippetTab("yaml")}
                  className={`rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    snippetTab === "yaml"
                      ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                      : "text-[#475569] dark:text-[#94A3B8]"
                  }`}
                >
                  {t("settings.mihomoYamlTab")}
                </button>
                <button
                  type="button"
                  onClick={() => setSnippetTab("js")}
                  className={`rounded px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                    snippetTab === "js"
                      ? "bg-[#0F4C81] text-white dark:bg-[#2563EB]"
                      : "text-[#475569] dark:text-[#94A3B8]"
                  }`}
                >
                  {t("settings.mihomoJsTab")}
                </button>
              </div>
              {snippet?.controlDomain && (
                <span className="font-mono-num text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("settings.mihomoControlDomain")}: <strong className="text-[#0F172A] dark:text-[#F1F5F9]">{snippet.controlDomain}</strong>
                </span>
              )}
            </div>

            <button
              type="button"
              disabled={!currentSnippetText}
              onClick={() => void copyWithToast(currentSnippetText)}
              className={secondaryBtnClass}
            >
              <Copy className="h-3.5 w-3.5" />
              {t("settings.copySnippet")}
            </button>
          </div>

          <pre className="font-mono-num max-h-[260px] overflow-auto rounded-md border border-[#E2E8F0] bg-[#0F172A] p-3.5 text-[11.5px] leading-relaxed text-[#E2E8F0] dark:border-[#1E293B] dark:bg-[#070B14]">
            {currentSnippetText || t("common.loading")}
          </pre>
        </div>
      </section>

      {/* Config Backup */}
      <section className="rounded-lg border border-[#E2E8F0] bg-[#FFFFFF] p-4 dark:border-[#1E293B] dark:bg-[#111827]">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
              {t("settings.backupTitle")}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
              {t("settings.backupDesc")}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={backupBusy}
              onClick={() => void handleExportConfig()}
              className={primaryBtnClass}
            >
              <Download className="h-3.5 w-3.5" />
              {t("settings.exportConfig")}
            </button>
            <button
              type="button"
              disabled={backupBusy}
              onClick={() => void handleImportConfig()}
              className={secondaryBtnClass}
            >
              <Upload className="h-3.5 w-3.5" />
              {t("settings.importConfig")}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
};
