import React, { useCallback, useEffect, useRef, useState } from "react";
import { copy, getCopyLocale } from "../lib/copy";
import { limitProfiles } from "../lib/limit-profiles";
import { Pencil, RefreshCw, X } from "lucide-react";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { limitProviderIconKey, limitProviderName } from "../lib/limits-providers";
import { Button } from "../ui/components/Button.jsx";
import { GlassTextField } from "../ui/components/GlassControls.jsx";
import { LimitProfileWindows } from "../ui/dashboard/components/UsageLimitsPanel.jsx";
import { SectionCard, SETTINGS_INPUT_CLASS } from "./settings/Controls.jsx";

const roots = { codex: "CODEX_HOME", qoder: "QODER_CONFIG_DIR", qoderCn: "QODERCN_CONFIG_DIR", antigravity: "HOME" };
export function visibleProfileProviders(visibility) {
  return Object.keys(roots).filter(id => visibility?.[id] !== false);
}

const profileErrors = {
  signin: "limits.profiles.signin",
  invalid_response: "limits.profiles.invalid_response",
  disabled: "limits.antigravity.status.disabled",
  not_installed: "limits.antigravity.status.not_installed",
  unsupported: "limits.antigravity.status.unavailable",
  rate_limited: "limits.profiles.rate_limited",
};
const formatTime = (value) => new Date(value).toLocaleString(getCopyLocale(), { dateStyle: "short", timeStyle: "short" });
const count = (n) => n.toLocaleString(getCopyLocale(), { maximumFractionDigits: 3 });

function CreditHistory({ history }) {
  if (!history?.length) return null;
  return (
    <details className="text-xs text-oai-gray-500">
      <summary className="cursor-pointer py-1">{copy("limits.profiles.history")}</summary>
      <div className="mt-2 flex h-10 items-end gap-1" aria-hidden>
        {history.map(({ fetched_at, plan, addon }) => {
          const quota = plan || addon;
          return <div key={fetched_at} title={formatTime(fetched_at) + " · " + count(quota.used_percent) + "%"}
            className="min-w-0 max-w-10 flex-1 rounded-t-sm bg-emerald-500/70" style={{ height: Math.max(2, Math.min(100, quota.used_percent)) + "%" }} />;
        })}
      </div>
      <div className="mt-2 max-h-52 space-y-2 overflow-auto tabular-nums">
        {[...history].reverse().map((point) => (
          <div key={point.fetched_at} className="flex flex-wrap justify-between gap-x-2">
            <time dateTime={point.fetched_at}>{formatTime(point.fetched_at)}</time>
            <div>
              {[point.plan, point.addon].map((w, i) => {
                if (!w || ![w.used_credits, w.limit_credits, w.remaining_credits].every(Number.isFinite)) return null;
                return <div key={i}>
                  {copy(i ? "limits.label.qoder_addon_credits" : "limits.label.qoder_credits")} · {copy("limits.codex_credits.detail", {
                    used: count(w.used_credits), limit: count(w.limit_credits), remaining: count(w.remaining_credits),
                  })}
                </div>;
              })}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

function LimitProfile({ profile, mode, refreshTick, onEdit, onRemove, disabled }) {
  const { id, provider, name } = profile;
  const [confirm, setConfirm] = useState(false);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const version = useRef(0);
  const reload = useCallback(async (force) => {
    const request = ++version.current;
    setBusy(true);
    try {
      const result = await limitProfiles({ action: "refresh", id, force });
      if (version.current === request) setData(result);
    } catch {
      if (version.current === request) setData({ status: "unavailable" });
    } finally {
      if (version.current === request) setBusy(false);
    }
  }, [id]);
  useEffect(() => {
    void reload(refreshTick !== 0);
    const timer = setInterval(() => {
      if (!document.hidden) void reload(false);
    }, 120000);
    return () => { ++version.current; clearInterval(timer); };
  }, [reload, refreshTick]);
  const problem = profileErrors[data?.status] || "limits.page.refresh_failed";

  return (
    <div className="space-y-2 py-3">
      <div className="flex items-center gap-3">
        <ProviderIcon provider={provider === "trae-cn" ? "TRAE-CN" : limitProviderIconKey(provider)} size={22} className="shrink-0" />
        <div className="min-w-0 flex-1">
          <h3 className="break-words text-sm font-medium">{name}</h3>
          <p className="text-xs text-oai-gray-500">
            {[provider === "trae-cn" ? null : limitProviderName(provider), data?.plan_label?.replaceAll("_", " "),
              data?.fetched_at && copy("limits.page.refreshed_at", { time: formatTime(data.fetched_at) })].filter(Boolean).join(" · ")}
          </p>
        </div>
        <div className="flex shrink-0 items-center">
          {[[RefreshCw, "usage.button.refresh", () => reload(true), busy], [Pencil, "subscriptions.edit", onEdit, disabled],
            [X, "skills.select.bulk_remove", onRemove && (() => setConfirm(!confirm)), disabled]].filter(([, , action]) => action).map(([Icon, key, action, blocked]) => (
            <button key={key} type="button" aria-label={copy(key)} title={copy(key)} disabled={blocked} onClick={action}
              className="inline-grid h-8 w-8 cursor-pointer place-items-center rounded-lg text-oai-gray-500 transition-colors hover:bg-oai-gray-100 hover:text-oai-black focus-visible:ring-2 focus-visible:ring-oai-brand-500 disabled:opacity-50 dark:hover:bg-oai-gray-800 dark:hover:text-oai-white">
              <Icon className={Icon === RefreshCw && busy ? "animate-spin" : ""} size={15} aria-hidden />
            </button>
          ))}
        </div>
      </div>
      {confirm && <div className="flex flex-wrap items-center gap-2 rounded-lg bg-oai-gray-50 p-2 text-xs dark:bg-oai-gray-800">
        <span className="flex-1">{copy(provider === "qoder" || provider === "qoderCn" ? "limits.profiles.remove_history" : "limits.profiles.remove")}</span>
        <Button size="sm" variant="secondary" disabled={disabled} onClick={() => setConfirm(false)}>{copy("settings.local_data.cancel")}</Button>
        <Button size="sm" disabled={disabled} onClick={onRemove}>{copy("skills.select.bulk_remove")}</Button>
      </div>}
      {data?.status === "ok" ? (
        <>
          <LimitProfileWindows provider={provider} data={data} mode={mode} />
          <CreditHistory history={data.history} />
          {data.grants?.length ? (
            <details className="text-xs text-oai-gray-500">
              <summary className="cursor-pointer py-1">{copy("limits.profiles.grants")}</summary>
              {data.grants.map((grant, i) => (
                <div className="flex flex-wrap justify-between gap-2 py-1" key={i}>
                  <span>{grant.title}</span>
                  <span>{copy("limits.profiles.left", { count: count(grant.remaining_credits) })}</span>
                  {grant.expires_at && <span>{copy("limits.hover.expires_at", { time: formatTime(grant.expires_at) })}</span>}
                </div>
              ))}
            </details>
          ) : null}
        </>
      ) : <p role="status" className="text-xs text-oai-gray-500">{copy(data ? problem : "quota.loading")}</p>}
    </div>
  );
}

export function LocalLimitProfiles({ mode, visibility, refreshTick = 0, adding = false, onClose }) {
  const [list, setList] = useState(null);
  const [draft, setDraft] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    let current = true;
    limitProfiles().then(result => { if (current) setList(result); })
      .catch(() => { if (current) setError("limits.profiles.load_failed"); });
    return () => { current = false; };
  }, [retry]);
  const providers = visibleProfileProviders(visibility);
  const rows = (list?.profiles || []).filter(row => providers.includes(row.provider));
  const first = providers[0];
  useEffect(() => {
    if (adding && first) setDraft({ provider: first, name: "", root: "" });
    if (!adding) setDraft(prev => prev?.id ? prev : null);
  }, [adding, first]);
  const begin = (item) => { onClose?.(); setDraft(item); setError(""); };
  async function change(input) {
    setBusy(true);
    try {
      setList(await limitProfiles(input));
      begin(null);
    } catch (err) {
      setError(err.code === "duplicate" ? "limits.profiles.duplicate" : "limits.profiles.error");
    } finally { setBusy(false); }
  }
  if (!list && !error) return null;
  if (!rows.length && !list?.traeCnEnabled && !draft && !error) return null;
  return (
    <div className="mb-4">
      <SectionCard title={copy("limits.profiles.title")}>
        {draft && <form className="space-y-3 py-3" onSubmit={e => {
          e.preventDefault();
          void change({ action: draft.id ? "rename" : "add", ...draft });
        }}>
          <fieldset disabled={busy} className="grid gap-3 text-xs sm:grid-cols-2">
            {!draft.id && <label className="space-y-1">
              <span>{copy("limits.profiles.tool")}</span>
              <select className={SETTINGS_INPUT_CLASS + " cursor-pointer"} value={draft.provider}
                onChange={e => setDraft({ ...draft, provider: e.target.value, root: "" })}>
                {providers.map(id => <option key={id} value={id}>{limitProviderName(id)}</option>)}
              </select>
            </label>}
            <label className="min-w-0 space-y-1">
              <span>{copy("limits.profiles.name")}</span>
              <GlassTextField required maxLength={60} autoComplete="off" className={SETTINGS_INPUT_CLASS}
                value={draft.name} onValueChange={name => setDraft({ ...draft, name })} />
            </label>
            {!draft.id && <label className="min-w-0 space-y-1 sm:col-span-2">
              <span>{copy("limits.profiles.directory")} · {roots[draft.provider]}</span>
              <GlassTextField required autoComplete="off" spellCheck={false} className={SETTINGS_INPUT_CLASS}
                value={draft.root} onValueChange={root => setDraft({ ...draft, root })} />
            </label>}
          </fieldset>
          {!draft.id && <p className="text-xs text-oai-gray-500">
            {copy(draft.provider === "antigravity" ? "limits.profiles.antigravity_consent" : "limits.profiles.consent")}
          </p>}
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={busy}>{copy("subscriptions.save")}</Button>
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => begin(null)}>{copy("settings.local_data.cancel")}</Button>
          </div>
        </form>}
        {error && <div role="status" className="py-2 text-xs">
          {copy(error)}
          {!list && <Button size="sm" variant="secondary" onClick={() => setRetry(retry + 1)}>{copy("sessions.error.retry")}</Button>}
        </div>}
        {rows.map(row => <LimitProfile key={row.id} profile={row} mode={mode} refreshTick={refreshTick} disabled={busy}
          onEdit={() => begin(row)} onRemove={() => change({ action: "remove", id: row.id })} />)}
        {list?.traeCnEnabled && <LimitProfile mode={mode} refreshTick={refreshTick}
          profile={{ id: "trae-cn", provider: "trae-cn", name: copy("limits.profiles.trae") }} />}
      </SectionCard>
    </div>
  );
}
