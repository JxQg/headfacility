import React, { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  ExternalLink,
  KeyRound,
  Pencil,
  Plus,
  Power,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { coreApi, openExternalUrl } from "@/api/client";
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
import type { Profile, ProfileUpsertRequest, ProxyMode } from "@/types/ipc";
import { parseErrorMessage } from "@/utils/format";

interface ProfileFormState {
  id: string | null;
  name: string;
  controlUrl: string;
  hostname: string;
  proxyMode: ProxyMode;
  customProxyUrl: string;
  autoConnect: boolean;
}

function formatProxyUrlForDisplay(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return "";
    }
    u.username = "";
    u.password = "";
    return u.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

const EMPTY_FORM: ProfileFormState = {
  id: null,
  name: "",
  controlUrl: "https://hs.jxqg.fun",
  hostname: "work-pc",
  proxyMode: "direct",
  customProxyUrl: "",
  autoConnect: false,
};

export const ProfilesPage: React.FC = () => {
  const { t } = useTranslation();
  const {
    profiles,
    status,
    refreshProfiles,
    connectProfile,
    disconnectProfile,
    setSelectedProfileId,
    notify,
  } = useApp();

  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<ProfileFormState>(EMPTY_FORM);
  const [formErr, setFormErr] = useState("");
  const [saving, setSaving] = useState(false);

  const [authKeyTarget, setAuthKeyTarget] = useState<Profile | null>(null);
  const [authKeyValue, setAuthKeyValue] = useState("");
  const [connectingKey, setConnectingKey] = useState(false);

  const [resetTarget, setResetTarget] = useState<Profile | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Profile | null>(null);

  const openCreate = () => {
    setFormErr("");
    setForm({ ...EMPTY_FORM });
    setModalOpen(true);
  };

  const openEdit = (p: Profile) => {
    setFormErr("");
    setForm({
      id: p.id,
      name: p.name,
      controlUrl: p.controlUrl,
      hostname: p.hostname,
      proxyMode: p.proxyMode,
      customProxyUrl: p.customProxyUrl,
      autoConnect: p.autoConnect,
    });
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) {
      setFormErr(t("profiles.errNameRequired"));
      return;
    }
    if (!form.hostname.trim()) {
      setFormErr(t("profiles.errHostnameRequired"));
      return;
    }
    if (form.proxyMode === "custom" && !form.customProxyUrl.trim()) {
      setFormErr(t("profiles.errCustomProxyRequired"));
      return;
    }

    const payload: ProfileUpsertRequest = {
      name: form.name.trim(),
      controlUrl: form.controlUrl.trim(),
      hostname: form.hostname.trim(),
      proxyMode: form.proxyMode,
      customProxyUrl: form.proxyMode === "custom" ? form.customProxyUrl.trim() : "",
      autoConnect: form.autoConnect,
    };

    setSaving(true);
    setFormErr("");
    try {
      if (form.id) {
        await coreApi.updateProfile(form.id, payload);
      } else {
        const created = await coreApi.createProfile(payload);
        setSelectedProfileId(created.id);
      }
      await refreshProfiles();
      setModalOpen(false);
      notify(t("profiles.savedToast"), "success");
    } catch (err) {
      setFormErr(parseErrorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const handleConnectWithKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authKeyTarget) return;
    setConnectingKey(true);
    try {
      const trimmed = authKeyValue.trim();
      await connectProfile(authKeyTarget.id, trimmed || undefined);
      setAuthKeyValue("");
      setAuthKeyTarget(null);
    } finally {
      setConnectingKey(false);
    }
  };

  const handleConfirmReset = async () => {
    if (!resetTarget) return;
    try {
      await coreApi.resetProfileState(resetTarget.id);
      await refreshProfiles();
      notify(t("profiles.resetToast"), "info");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setResetTarget(null);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    try {
      await coreApi.deleteProfile(deleteTarget.id);
      await refreshProfiles();
      notify(t("profiles.deletedToast"), "info");
    } catch (err) {
      notify(parseErrorMessage(err), "error");
    } finally {
      setDeleteTarget(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-[16px] font-semibold tracking-tight text-[#0F172A] dark:text-[#F1F5F9]">
            {t("profiles.title")}
          </h1>
          <p className="mt-0.5 text-[12px] text-[#475569] dark:text-[#94A3B8]">
            {t("profiles.subtitle")}
          </p>
        </div>
        <button type="button" onClick={openCreate} className={primaryBtnClass}>
          <Plus className="h-3.5 w-3.5" />
          {t("profiles.addProfile")}
        </button>
      </div>

      {/* Profile List */}
      <div className="grid gap-3 md:grid-cols-2">
        {profiles.map((prof) => {
          const isActive = status.activeProfileId === prof.id;
          const isRunning = isActive && status.state === "running";
          const needsLogin = isActive && status.state === "needs_login" && Boolean(status.loginUrl);
          const isStarting = isActive && status.state === "starting";
          const isError = isActive && status.state === "error";
          const isStopping = isActive && status.state === "stopping";
          const canDisconnect = isRunning || needsLogin || isStarting;

          return (
            <div
              key={prof.id}
              className={`flex flex-col justify-between rounded-lg border bg-[#FFFFFF] p-4 transition-colors dark:bg-[#111827] ${
                isActive
                  ? "border-[#0F4C81] dark:border-[#38BDF8]"
                  : "border-[#E2E8F0] dark:border-[#1E293B]"
              }`}
            >
              <div>
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2 className="truncate text-[14px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                        {prof.name}
                      </h2>
                      {isActive && (
                        <Badge
                          tone={
                            isRunning
                              ? "emerald"
                              : needsLogin || isStarting || isStopping
                                ? "amber"
                                : isError
                                  ? "red"
                                  : "blue"
                          }
                          dot
                        >
                          {t(`state.${status.state}`)}
                        </Badge>
                      )}
                    </div>
                    <div className="font-mono-num mt-1 truncate text-[12px] text-[#475569] dark:text-[#94A3B8]">
                      {prof.controlUrl || t("profiles.officialTailscale")}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5">
                    <button
                      type="button"
                      title={t("common.edit")}
                      onClick={() => openEdit(prof)}
                      className={iconBtnClass}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      title={t("common.delete")}
                      onClick={() => setDeleteTarget(prof)}
                      className={`${iconBtnClass} hover:text-red-600 dark:hover:text-red-400`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <Badge tone="slate" mono>
                    host: {prof.hostname}
                  </Badge>
                  <Badge tone={prof.proxyMode === "direct" ? "emerald" : "amber"}>
                    {prof.proxyMode === "direct" ? t("profiles.proxyDirect") : t("profiles.proxyCustom")}
                  </Badge>
                  <Badge tone={prof.hasState ? "blue" : "slate"}>
                    {prof.hasState ? t("profiles.registered") : t("profiles.unregistered")}
                  </Badge>
                  {prof.autoConnect && <Badge tone="slate">{t("profiles.autoConnectOn")}</Badge>}
                </div>

                {prof.proxyMode === "custom" && formatProxyUrlForDisplay(prof.customProxyUrl) && (
                  <div className="font-mono-num mt-2 truncate text-[11px] text-[#475569] dark:text-[#94A3B8]">
                    Proxy: {formatProxyUrlForDisplay(prof.customProxyUrl)}
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#E2E8F0] pt-3 dark:border-[#1E293B]">
                <div className="flex flex-wrap items-center gap-1.5">
                  {canDisconnect ? (
                    <button
                      type="button"
                      disabled={isStopping}
                      onClick={() => void disconnectProfile(prof.id)}
                      className={secondaryBtnClass}
                    >
                      <Power className="h-3.5 w-3.5" />
                      {t("profiles.disconnect")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isStopping}
                      onClick={() => void connectProfile(prof.id)}
                      className={primaryBtnClass}
                    >
                      <Power className="h-3.5 w-3.5" />
                      {t("profiles.connect")}
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={isStopping}
                    onClick={() => {
                      setAuthKeyValue("");
                      setAuthKeyTarget(prof);
                    }}
                    className={secondaryBtnClass}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {t("profiles.connectWithKey")}
                  </button>

                  {needsLogin && status.loginUrl && (
                    <button
                      type="button"
                      onClick={() => void openExternalUrl(status.loginUrl).catch((e) => notify(parseErrorMessage(e), "error"))}
                      className="inline-flex items-center gap-1 rounded-md bg-amber-600 px-2.5 py-1.5 text-[12px] font-medium text-white hover:bg-amber-700 dark:bg-amber-500 dark:text-slate-950"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      {t("profiles.browserLogin")}
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  disabled={!prof.hasState}
                  onClick={() => setResetTarget(prof)}
                  title={t("profiles.resetState")}
                  className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-[#475569] hover:bg-red-50 hover:text-red-700 disabled:opacity-40 dark:text-[#94A3B8] dark:hover:bg-red-500/10 dark:hover:text-red-300"
                >
                  <RotateCcw className="h-3 w-3" />
                  {t("profiles.resetState")}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Add / Edit Profile Modal */}
      <Modal
        open={modalOpen}
        title={form.id ? t("profiles.modalEditTitle") : t("profiles.modalAddTitle")}
        onClose={() => setModalOpen(false)}
        footer={
          <>
            <button type="button" onClick={() => setModalOpen(false)} disabled={saving} className={secondaryBtnClass}>
              {t("common.cancel")}
            </button>
            <button type="submit" form="profile-form" disabled={saving} className={primaryBtnClass}>
              {t("common.save")}
            </button>
          </>
        }
      >
        <form id="profile-form" onSubmit={(e) => void handleSave(e)} className="space-y-3.5">
          {formErr && (
            <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
              {formErr}
            </div>
          )}
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.fieldName")}
            </label>
            <input
              type="text"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              placeholder={t("profiles.fieldNamePlaceholder")}
              className={inputClass}
              autoFocus
            />
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.fieldControlUrl")}
            </label>
            <input
              type="text"
              value={form.controlUrl}
              onChange={(e) => setForm((f) => ({ ...f, controlUrl: e.target.value }))}
              placeholder="https://hs.jxqg.fun"
              className={`${inputClass} font-mono-num`}
            />
            <p className="mt-1 text-[11px] text-[#475569] dark:text-[#94A3B8]">
              {t("profiles.fieldControlUrlHint")}
            </p>
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.fieldHostname")}
            </label>
            <input
              type="text"
              value={form.hostname}
              onChange={(e) => setForm((f) => ({ ...f, hostname: e.target.value }))}
              placeholder={t("profiles.fieldHostnamePlaceholder")}
              className={`${inputClass} font-mono-num`}
            />
          </div>
          <div>
            <label className="mb-1.5 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.fieldProxyMode")}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setForm((f) => ({ ...f, proxyMode: "direct" }))}
                className={`rounded-md border p-2.5 text-left transition-colors ${
                  form.proxyMode === "direct"
                    ? "border-[#0F4C81] bg-[#EFF6FF] dark:border-[#38BDF8] dark:bg-[#38BDF8]/10"
                    : "border-[#E2E8F0] hover:bg-[#F8FAFC] dark:border-[#1E293B] dark:hover:bg-[#1E293B]/50"
                }`}
              >
                <div className="text-[12px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("profiles.proxyDirect")}
                </div>
                <div className="mt-0.5 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("profiles.fieldProxyDirectDesc")}
                </div>
              </button>
              <button
                type="button"
                onClick={() => setForm((f) => ({ ...f, proxyMode: "custom" }))}
                className={`rounded-md border p-2.5 text-left transition-colors ${
                  form.proxyMode === "custom"
                    ? "border-[#0F4C81] bg-[#EFF6FF] dark:border-[#38BDF8] dark:bg-[#38BDF8]/10"
                    : "border-[#E2E8F0] hover:bg-[#F8FAFC] dark:border-[#1E293B] dark:hover:bg-[#1E293B]/50"
                }`}
              >
                <div className="text-[12px] font-semibold text-[#0F172A] dark:text-[#F1F5F9]">
                  {t("profiles.proxyCustom")}
                </div>
                <div className="mt-0.5 text-[11px] text-[#475569] dark:text-[#94A3B8]">
                  {t("profiles.fieldProxyCustomDesc")}
                </div>
              </button>
            </div>
          </div>
          {form.proxyMode === "custom" && (
            <div>
              <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
                {t("profiles.fieldCustomProxyUrl")}
              </label>
              <input
                type="text"
                value={form.customProxyUrl}
                onChange={(e) => setForm((f) => ({ ...f, customProxyUrl: e.target.value }))}
                placeholder={t("profiles.fieldCustomProxyPlaceholder")}
                className={`${inputClass} font-mono-num`}
              />
            </div>
          )}
          <div className="flex items-center justify-between rounded-md border border-[#E2E8F0] px-3 py-2 dark:border-[#1E293B]">
            <span className="text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.fieldAutoConnect")}
            </span>
            <ToggleSwitch
              checked={form.autoConnect}
              onChange={(v) => setForm((f) => ({ ...f, autoConnect: v }))}
            />
          </div>
        </form>
      </Modal>

      {/* One-Time Pre-Auth Key Connect Dialog */}
      <Modal
        open={Boolean(authKeyTarget)}
        title={t("profiles.authKeyModalTitle")}
        subtitle={authKeyTarget?.name}
        onClose={() => setAuthKeyTarget(null)}
        widthClass="max-w-md"
        footer={
          <>
            <button
              type="button"
              onClick={() => setAuthKeyTarget(null)}
              disabled={connectingKey}
              className={secondaryBtnClass}
            >
              {t("common.cancel")}
            </button>
            <button
              type="submit"
              form="auth-key-form"
              disabled={connectingKey}
              className={primaryBtnClass}
            >
              {t("profiles.connectNow")}
            </button>
          </>
        }
      >
        <form id="auth-key-form" onSubmit={(e) => void handleConnectWithKey(e)} className="space-y-3">
          <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 p-2.5 text-[11.5px] text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{t("profiles.authKeyNotice")}</span>
          </div>
          <div>
            <label className="mb-1 block text-[12px] font-medium text-[#0F172A] dark:text-[#F1F5F9]">
              {t("profiles.authKeyLabel")}
            </label>
            <input
              type="password"
              autoComplete="off"
              value={authKeyValue}
              onChange={(e) => setAuthKeyValue(e.target.value)}
              placeholder={t("profiles.authKeyPlaceholder")}
              className={`${inputClass} font-mono-num`}
              autoFocus
            />
          </div>
        </form>
      </Modal>

      <ConfirmDialog
        open={Boolean(resetTarget)}
        title={t("profiles.resetConfirmTitle")}
        description={t("profiles.resetConfirmDesc", { name: resetTarget?.name ?? "" })}
        confirmLabel={t("profiles.resetState")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => void handleConfirmReset()}
        onCancel={() => setResetTarget(null)}
      />

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        title={t("profiles.deleteConfirmTitle")}
        description={t("profiles.deleteConfirmDesc", { name: deleteTarget?.name ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        danger
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setDeleteTarget(null)}
      />
    </div>
  );
};
