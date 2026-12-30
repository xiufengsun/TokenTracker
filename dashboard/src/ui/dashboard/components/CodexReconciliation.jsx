import React, { useState } from "react";
import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "../../../lib/local-api-auth";

export function compareDay({ local, official, complete, invalidLocal }, confirmed) {
  if (!complete) return { state: "incomplete" };
  if (official == null || official === 0) return { state: "noOfficial" };
  if (invalidLocal) return { state: "invalid" };
  if (local == null) return { state: "noLocal" };
  if (!confirmed) return { state: "unverified" };
  const diff = official - local;
  const ratio = Math.abs(diff) / official;
  return { state: ratio <= 0.01 ? "aligned" : "mismatch", diff, ratio };
}

const signed = new Intl.NumberFormat(undefined, { signDisplay: "exceptZero" });
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });
const ERROR_KEYS = ["missing", "timeout", "unavailable", "localRead", "auth"];

export function CodexReconciliation({ copy }) {
  const [result, setResult] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);
  const t = (key, params) => copy(`dashboard.codex_compare.${key}`, params);

  async function request(retry = true) {
    const response = await fetch("/api/codex-reconciliation", {
      method: "POST",
      headers: await getLocalApiAuthHeaders(),
      cache: "no-store",
    });
    if (response.status === 401 && retry) {
      clearLocalApiAuthToken();
      return request(false);
    }
    return response;
  }

  async function load() {
    setConfirmed(false);
    setResult(null);
    setLoading(true);
    try {
      const response = await request();
      if (response.status === 401) {
        setResult({ error: "auth" });
        return;
      }
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (Array.isArray(data.days)) setResult({ days: data.days });
      else setResult({ error: ERROR_KEYS.includes(data.error) ? data.error : "unavailable" });
    } catch {
      setResult({ error: "unavailable" });
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="mt-3 rounded-xl border border-oai-gray-200 p-4 text-sm dark:border-oai-gray-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{t("title")}</h3>
        <button type="button" className="rounded-lg border px-3 py-1.5 disabled:opacity-50"
          disabled={loading} onClick={load}>
          {t(loading ? "loading" : "load")}
        </button>
      </div>
      <p className="mt-1 text-xs opacity-75">{t("note")}</p>
      {result?.error && <p className="mt-2" role="status">{t(result.error)}</p>}
      {result?.days && (
        <>
          <label className="my-3 flex items-center gap-2">
            <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
            {t("confirm")}
          </label>
          <div className="max-h-80 overflow-auto">
            <table className="w-full whitespace-nowrap text-right text-xs tabular-nums">
              <thead>
                <tr>
                  {["date", "official", "local", "diff", "status"].map((key) => (
                    <th key={key} scope="col" className="p-2 first:text-left">{t(key)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {result.days.map((row) => {
                  const { state, diff, ratio } = compareDay(row, confirmed);
                  return (
                    <tr key={row.day} className="border-t border-oai-gray-200 dark:border-oai-gray-800">
                      <th scope="row" className="p-2 text-left font-normal">{row.day}</th>
                      <td className="p-2">{row.official?.toLocaleString() ?? t("placeholder")}</td>
                      <td className="p-2">{row.local?.toLocaleString() ?? t(row.invalidLocal ? "invalid" : "noLocal")}</td>
                      <td className="p-2">{diff == null ? t("placeholder") : t("diffValue", {
                        diff: signed.format(diff),
                        percent: percent.format(ratio),
                      })}</td>
                      <td className="p-2">{state === "noLocal" || state === "invalid" ? t("placeholder") : t(state)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
