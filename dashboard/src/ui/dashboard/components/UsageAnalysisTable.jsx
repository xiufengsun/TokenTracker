import React, { useEffect, useMemo, useState } from "react";
import { Download } from "lucide-react";
import { useCurrency } from "../../../hooks/useCurrency";
import { useTokenFormat } from "../../../hooks/useTokenFormat";
import { getModelTimings } from "../../../lib/api";
import { copy } from "../../../lib/copy";
import { formatUsdCurrency } from "../../../lib/format";
import { buildAllModels, isUnpricedModel, modelSpeeds } from "../../../lib/model-breakdown";
import { formatProviderDisplayName } from "../../../lib/provider-display";
import { safeWriteClipboard } from "../../../lib/safe-browser";
import { Button } from "../../components";
import { ProviderIcon } from "./ProviderIcon";

function cacheRate(tokens) {
  const reads = tokens?.cached || 0;
  const cached = reads + (tokens?.cacheCreate || 0);
  return cached ? Math.round(100 * reads / (cached + (tokens?.input || 0))) : null;
}

function csvCell(value) {
  if (value == null) return "";
  const text = typeof value === "string" && /^\s*[=+@-]/.test(value) ? "'" + value : String(value);
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

function rowsForTools(fleet) {
  return fleet.map(tool => ({
    id: tool.source, name: formatProviderDisplayName(tool.source) || tool.label, usage: tool.usage,
    output: tool.models.reduce((sum, model) => sum + (model.tokens?.output || 0), 0),
    cache: tool.cacheHitRate, cost: tool.usd,
    partial: tool.models.some(model => model.usage > 0 && isUnpricedModel(model)),
  }));
}

export function UsageAnalysisTable({ fleet, query, canTime }) {
  const [models, setModels] = useState(false);
  const [cache, setCache] = useState(true);
  const [csvOpen, setCsvOpen] = useState(false);
  const [copied, setCopied] = useState("");
  const [sort, setSort] = useState({ key: "usage", asc: false });
  const [samples, setSamples] = useState(null);
  const { formatTokens, formatTokensTooltip } = useTokenFormat();
  const { currency, rate } = useCurrency();
  const { from, to, timeZone, tzOffsetMinutes, timeWindow } = query;
  const showSpeed = canTime && models;
  useEffect(() => {
    let current = true;
    setSamples(null);
    if (!showSpeed) return;
    const params = { from, to, timeZone, tzOffsetMinutes, timeWindow };
    getModelTimings(params)
      .then(data => {
        if (!current) return;
        setSamples(data.models ?? []);
        if (data?.refreshing) {
          getModelTimings({ ...params, awaitInflight: true })
            .then(fresh => {
              if (current && Array.isArray(fresh?.models)) setSamples(fresh.models);
            })
            .catch(() => {});
        }
      })
      .catch(() => { if (current) setSamples(false); });
    return () => { current = false; };
  }, [showSpeed, from, to, timeZone, tzOffsetMinutes, timeWindow]);

  const rows = useMemo(() => {
    if (!models) return rowsForTools(fleet);
    const all = buildAllModels(fleet);
    const speeds = modelSpeeds(all, samples || []);
    return all.map(model => ({
      id: model.id, name: model.name, usage: model.usage, output: model.tokens.output,
      cache: cacheRate(model.tokens), cost: model.cost, partial: isUnpricedModel(model),
      speed: speeds.get(model.id) ?? null,
    }));
  }, [fleet, models, samples]);
  const columns = [
    ["name", copy(models ? "sessions.card.model" : "limits.profiles.tool")],
    ["usage", copy("sessions.col.tokens")], ["output", copy("usage.metric.output")],
    ...(cache ? [["cache", copy("usage.analysis.cache")]] : []),
    ...(showSpeed ? [["speed", copy("usage.analysis.speed")]] : []),
    ["cost", copy("usage.analysis.cost")],
  ];
  const sortKey = columns.some(([key]) => key === sort.key) ? sort.key : "usage";
  const sorted = [...rows].sort((a, b) => {
    const x = a[sortKey], y = b[sortKey];
    if (x == null || y == null) return Number(x == null) - Number(y == null);
    const cmp = typeof x === "number" ? x - y : String(x).localeCompare(String(y));
    return sort.asc ? cmp : -cmp;
  });
  function cell(row, key) {
    const value = row[key];
    if (key === "name") return (
      <span className="inline-flex max-w-full items-center sm:max-w-[18rem] gap-2">
        {!models && <ProviderIcon provider={row.id} size={16} />}
        <span className="truncate" title={row.name}>{row.name}</span>
      </span>
    );
    if (key === "cache") return value == null ? "—" : value + "%";
    if (key === "speed") {
      if (samples === null) return copy("trend.zoom.loading");
      if (samples === false) return "—";
      return value == null ? copy("usage.analysis.no_sample") : copy("usage.analysis.tps", { value: value.toFixed(1) });
    }
    if (key === "cost") {
      if (row.partial && !value) return copy("dashboard.cost_breakdown.unpriced_label");
      if (value == null) return "—";
      return (row.partial ? "≥ " : "") + formatUsdCurrency(value, { currency, rate });
    }
    return <span title={formatTokensTooltip(value)}>{formatTokens(value)}</span>;
  }
  const csv = csvOpen ? [
    columns.map(([key, label]) => key === "cost" ? label + " (USD)" : key === "speed" ? label + " (tok/s)" : label),
    ...sorted.map(row => columns.map(([key]) => {
      if (key === "cost" && row.partial) return row.cost ? "≥ " + row.cost : copy("dashboard.cost_breakdown.unpriced_label");
      if (key === "cache" && row.cache != null) return row.cache + "%";
      return row[key];
    })),
  ].map(values => values.map(csvCell).join(",")).join("\r\n") : "";
  useEffect(() => { setCopied(""); }, [csv]);

  if (!fleet.length) {
    return <p className="mt-4 text-sm text-oai-gray-500">{copy("usage.analysis.empty")}</p>;
  }
  return (
    <div className="mt-4 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-lg bg-oai-gray-100 p-1 dark:bg-oai-gray-800">
          {[false, true].map(group => (
            <button key={String(group)} type="button" aria-pressed={models === group} onClick={() => setModels(group)}
              className={`cursor-pointer rounded-md px-3 py-1 text-xs font-medium focus-visible:ring-2 focus-visible:ring-oai-brand-500 ${models === group ? "bg-white shadow-sm dark:bg-oai-gray-700" : "text-oai-gray-500 hover:text-oai-black dark:hover:text-white"}`}>
              {copy(group ? "usage.analysis.model" : "usage.analysis.tool")}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-oai-gray-500 dark:text-oai-gray-400">
            <input type="checkbox" className="cursor-pointer accent-emerald-600" checked={cache} onChange={event => setCache(event.target.checked)} />
            {copy("usage.analysis.cache_toggle")}
          </label>
          <Button size="sm" variant="secondary" aria-expanded={csvOpen} onClick={() => setCsvOpen(v => !v)}>
            <Download size={13} aria-hidden />{copy("usage.analysis.csv")}
          </Button>
        </div>
      </div>
      <div className="mt-3 max-h-[70dvh] overflow-auto sm:max-h-96">
        <table className="block w-full text-left text-xs tabular-nums sm:table sm:whitespace-nowrap sm:text-right sm:text-sm">
          <thead className="sticky top-0 hidden bg-white sm:table-header-group dark:bg-oai-gray-900">
            <tr>{columns.map(([key, label]) => (
              <th key={key} aria-sort={sortKey === key ? (sort.asc ? "ascending" : "descending") : "none"}
                className="px-2 py-2 text-xs font-normal text-oai-gray-500 first:text-left">
                <button type="button" className="cursor-pointer hover:text-oai-black dark:hover:text-white"
                  onClick={() => setSort({ key, asc: key === sortKey ? !sort.asc : key === "name" })}>
                  {label}{key === sortKey && (sort.asc ? " ↑" : " ↓")}
                </button>
              </th>
            ))}</tr>
          </thead>
          <tbody className="block sm:table-row-group">{sorted.map(row => (
            <tr key={row.id} className="grid grid-cols-2 gap-x-4 gap-y-2 border-t border-oai-gray-100 py-3 hover:bg-oai-gray-50 sm:table-row sm:py-0 dark:border-oai-gray-800 dark:hover:bg-oai-gray-800/50">
              {columns.map(([key, label]) => (
                <td key={key} className="min-w-0 first:col-span-2 first:text-left first:font-medium sm:px-2 sm:py-2.5">
                  {key !== "name" && <span className="block text-[11px] text-oai-gray-500 sm:hidden">{label}</span>}
                  {cell(row, key)}
                </td>
              ))}
            </tr>
          ))}</tbody>
        </table>
      </div>
      {showSpeed && <p className="mt-2 text-xs text-oai-gray-500">{copy(samples === false ? "usage.analysis.speed_failed" : "usage.analysis.speed_hint")}</p>}
      {csvOpen && (
        <div className="mt-4 space-y-2">
          <textarea readOnly aria-label={copy("usage.analysis.csv")} rows={5} value={csv} onFocus={e => e.target.select()}
            className="w-full whitespace-pre-wrap break-all rounded-lg sm:whitespace-pre border border-oai-gray-200 bg-transparent p-3 font-mono text-xs dark:border-oai-gray-700" />
          <div className="flex flex-wrap items-center justify-end gap-3">
            <a href={"data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFF" + csv)}
              download={`tokentracker-${from}-${to}.csv`} className="text-xs hover:underline">{copy("share.modal.action.download")}</a>
            <Button size="sm" onClick={async () => {
              if (await safeWriteClipboard(csv)) setCopied(csv);
            }}>{copy(copied === csv ? "settings.account.copied" : "settings.account.copy")}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
