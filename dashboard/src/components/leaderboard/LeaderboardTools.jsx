import { useGlass } from "../../ui/foundation/AppearanceProvider.jsx";
import { CheckOption, Control, GlassTextField } from "../../ui/components/GlassControls.jsx";
import React, { useState } from "react";
import { Dialog } from "@base-ui/react/dialog";
import { ChevronDown, Columns3, Search, X } from "lucide-react";
import { copy, getCopyLocale } from "../../lib/copy";
import { cn } from "../../lib/cn";
import { formatCompactNumber } from "../../lib/format";
import { DEFAULT_TOOL_COLUMN_COUNT, TOOL_RANKING_PREVIEW_COUNT, matchesTool, toolColumn } from "../../lib/leaderboard-columns";
import { useTokenFormat } from "../../hooks/useTokenFormat";
import { ProviderIcon } from "../../ui/dashboard/components/ProviderIcon";

const muted = "text-oai-gray-500 dark:text-oai-gray-400";
const hover = "hover:bg-oai-gray-100 dark:hover:bg-oai-gray-800 active:bg-oai-gray-200 dark:active:bg-oai-gray-700";
const action = "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium sm:min-h-8";
const iconAction = cn(hover, "grid size-10 place-items-center rounded-lg sm:size-8");
const checkbox = "size-4 shrink-0 accent-oai-black dark:accent-oai-white";

function ToolMetric({ metric, onMetric }) {
  const kit = useGlass();
  if (kit) {
    return (
      <kit.GlassTabs
        size="sm"
        aria-label={copy("leaderboard.tools.title")}
        value={metric}
        onValueChange={onMetric}
        className="tt-glass-segments"
        highlightClassName="tt-glass-highlight"
        options={[
          { value: "tokens", label: copy("leaderboard.tools.tokens") },
          { value: "users", label: copy("leaderboard.tools.users") },
        ]}
      />
    );
  }
  return (
    <div className="inline-flex rounded-lg bg-oai-gray-100 p-0.5 dark:bg-oai-gray-900">
      {["tokens", "users"].map(value => (
        <button type="button" key={value} aria-pressed={value === metric}
          onClick={() => onMetric(value)}
          className={cn("h-9 rounded-md px-2.5 text-xs font-medium sm:h-7",
            metric === value ? "bg-white shadow-sm dark:bg-oai-gray-700" : muted)}>
          {value === "tokens" ? copy("leaderboard.tools.tokens") : copy("leaderboard.tools.users")}
        </button>
      ))}
    </div>
  );
}

function RankedTool({ tool, active, metric, best, onSelect }) {
  const { formatTokensTooltip } = useTokenFormat();
  const users = Number(tool.users).toLocaleString(getCopyLocale());
  const tokens = formatCompactNumber(tool.tokens);
  const byTokens = metric === "tokens";
  const description = copy("leaderboard.tools.stats", { users, tokens: formatTokensTooltip(tool.tokens) });
  return (
    <Control tile onIntent={!active} type="button" aria-pressed={active}
      aria-label={copy("leaderboard.tools.filter", { tool: tool.label })}
      aria-description={description} title={tool.label + " · " + description}
      onClick={() => onSelect(tool.source)}
      className={cn("grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 rounded-lg px-2 py-2 text-left transition-colors md:flex md:flex-col md:gap-1.5 md:px-1 md:py-2.5 xl:px-3",
        active ? "bg-oai-gray-100 ring-1 ring-inset ring-oai-gray-300 dark:bg-oai-gray-900 dark:ring-oai-gray-600" : hover)}>
      <span className="flex w-full min-w-0 items-center gap-1.5 md:gap-1 xl:gap-2">
        <span className={cn("w-5 shrink-0 text-xs font-medium tabular-nums md:w-auto", muted)}>#{tool.rank}</span>
        <ProviderIcon provider={tool.source} size={17} className="shrink-0" />
        <span className="truncate text-[13px] font-medium md:text-xs xl:text-sm">{tool.label}</span>
      </span>
      <span className="flex w-full items-baseline justify-between gap-2 tabular-nums md:gap-1">
        <span className="min-w-12 text-right text-sm font-semibold tracking-tight md:min-w-0 md:text-base">{byTokens ? tokens : users}</span>
        <span className={cn("truncate text-[11px] max-md:order-first", muted)}>
          {byTokens ? copy("leaderboard.tools.count", { users }) : copy("leaderboard.tools.volume", { tokens })}
        </span>
      </span>
      <span aria-hidden className="col-span-2 ml-6 h-[3px] overflow-hidden rounded-full md:ml-0 md:w-full bg-oai-gray-100 dark:bg-oai-gray-800">
        <span className="block h-full min-w-px rounded-full"
          style={{
            width: (tool[metric] / best * 100) + "%",
            background: tool.source === "antigravity"
              ? "linear-gradient(90deg, var(--community-gemini), var(--community-hermes))"
              : `var(--community-${tool.source}, var(--community-muted))`,
          }} />
      </span>
    </Control>
  );
}

function ToolSearch({ search, setSearch }) {
  const kit = useGlass();
  if (kit) {
    return (
      <GlassTextField type="search" start={<Search aria-hidden />} clearable
        aria-label={copy("leaderboard.tools.search")} placeholder={copy("leaderboard.tools.search")}
        value={search} onValueChange={setSearch} />
    );
  }
  return (
    <label className="flex min-h-10 min-w-0 flex-1 items-center gap-2 rounded-lg border border-oai-gray-200 px-2.5 focus-within:ring-2 focus-within:ring-oai-gray-500/50 dark:border-oai-gray-800 sm:min-h-9">
      <Search size={15} className={cn(muted, "shrink-0")} />
      <input type="search" aria-label={copy("leaderboard.tools.search")}
        placeholder={copy("leaderboard.tools.search")} value={search}
        onChange={event => setSearch(event.target.value)}
        className="min-w-0 flex-1 bg-transparent text-sm outline-none" />
    </label>
  );
}

function ToolRanking({ tools, agent, onAgent, metric, onMetric }) {
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const hasMore = tools.length > TOOL_RANKING_PREVIEW_COUNT;
  const showAll = hasMore && expanded;
  const visible = showAll
    ? tools.filter(tool => { return matchesTool(tool, search); })
    : tools.slice(0, TOOL_RANKING_PREVIEW_COUNT);
  return (
    <section className="mb-5 rounded-2xl border border-oai-gray-200 p-2 dark:border-oai-gray-800">
      <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1.5 sm:px-3">
        <h2 className="text-sm font-semibold sm:text-base">
          {copy("leaderboard.tools.title")}
        </h2>
        <div className="flex items-center gap-1 sm:gap-3">
          <ToolMetric metric={metric} onMetric={onMetric} />
          {hasMore && (
            <Control type="button" className={cn(action, hover, muted, "gap-1 px-2.5")} aria-expanded={showAll}
              onClick={() => { setExpanded(!expanded); setSearch(""); }}>
              {showAll ? copy("leaderboard.tools.collapse") : copy("leaderboard.tools.browse", { count: tools.length })}
              <ChevronDown size={14} className={cn(showAll && "rotate-180")} />
            </Control>
          )}
        </div>
      </div>
      {showAll && <div className="flex px-2 py-1 sm:px-3"><ToolSearch search={search} setSearch={setSearch} /></div>}
      <div key={search} className={cn("oai-scrollbar grid grid-cols-1 gap-0.5 md:grid-cols-5 md:gap-1 xl:gap-x-2",
        showAll && "max-h-[50dvh] overflow-y-auto")}>
        {visible.map(tool => (
          <RankedTool key={tool.source} tool={tool} active={agent === tool.source} metric={metric}
            best={tools[0][metric]} onSelect={source => { setSearch(""); setExpanded(false); onAgent(source); }} />
        ))}
        {!visible.length && <p role="status" className={cn("col-span-full py-4 text-center text-sm", muted)}>
          {copy("leaderboard.tools.no_results")}
        </p>}
      </div>
    </section>
  );
}

function ColumnGroup({ label, options, chosen, onToggle }) {
  if (!options.length) return null;
  const checked = options.filter(tool => { return chosen.has(tool.source); }).length;
  const indeterminate = checked !== 0 && checked !== options.length;
  return (
    <div className="mb-3 last:mb-0">
      <label className={cn(muted, "flex min-h-10 cursor-pointer items-center gap-2.5 px-2 text-xs font-medium")}>
        <input type="checkbox" className={checkbox} checked={checked === options.length}
          ref={node => { if (node) node.indeterminate = indeterminate; }}
          onChange={event => onToggle(options, event.target.checked)} />
        {label}
        <span className="tabular-nums">{checked} / {options.length}</span>
      </label>
      <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
        {options.map(tool => (
          <CheckOption key={tool.source} className={cn("flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-sm sm:min-h-10", hover)}
            label={tool.label} checked={chosen.has(tool.source)} inputClassName={checkbox}
            onChange={(next) => onToggle([tool], next)}>
            <ProviderIcon provider={tool.source} size={17} className="shrink-0" />
            <span className="truncate" title={tool.label}>{tool.label}</span>
          </CheckOption>
        ))}
      </div>
    </div>
  );
}

function ColumnDialog({ columns, onClose, onApply }) {
  const [search, setSearch] = useState("");
  const [draft, setDraft] = useState(columns.custom);
  const chosen = new Set(draft ?? columns.defaults);
  const matches = sources => sources.map(toolColumn).filter(tool => matchesTool(tool, search));
  const active = matches(columns.active);
  const inactive = matches(columns.inactive).sort((a, b) => a.label.localeCompare(b.label, getCopyLocale()));
  function toggle(options, show) {
    const next = new Set(chosen);
    for (const { source } of options) {
      if (show) next.add(source);
      else next.delete(source);
    }
    setDraft([...next]);
  }
  function reset() {
    onApply(null);
  }
  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-[100] bg-black/40 backdrop-blur-[2px]" />
        <Dialog.Viewport className="fixed inset-0 z-[101] flex items-center justify-center p-3">
          <Dialog.Popup className="flex max-h-[min(86dvh,42rem)] w-full max-w-lg flex-col rounded-2xl bg-white text-oai-black shadow-xl ring-1 ring-oai-gray-200 dark:bg-oai-gray-950 dark:text-oai-white dark:ring-oai-gray-800">
            <div className="flex items-center justify-between gap-2 px-5 pt-4">
              <Dialog.Title className="text-lg font-semibold">{copy("leaderboard.tools.columns")}</Dialog.Title>
              <Dialog.Close aria-label={copy("shared.dialog.close")} className={iconAction}><X size={17} /></Dialog.Close>
            </div>
            <Dialog.Description className={cn("px-5 pt-1 text-sm", muted)}>
              {copy("leaderboard.tools.columns_hint", { count: DEFAULT_TOOL_COLUMN_COUNT })}
            </Dialog.Description>
            <div className="flex px-5 py-3">
              <ToolSearch search={search} setSearch={setSearch} />
            </div>
            <div key={search} className="oai-scrollbar min-h-0 overflow-y-auto px-3 pb-3">
              {!active.length && !inactive.length && <p role="status" className={cn("py-10 text-center text-sm", muted)}>
                {copy("leaderboard.tools.no_results")}
              </p>}
              <ColumnGroup label={copy("leaderboard.tools.active")} options={active} chosen={chosen} onToggle={toggle} />
              <ColumnGroup label={copy("leaderboard.tools.inactive")} options={inactive} chosen={chosen} onToggle={toggle} />
            </div>
            <div className="flex items-center justify-between gap-2 border-t border-oai-gray-200 p-4 dark:border-oai-gray-800">
              <Control type="button" className={cn(action, hover, muted)} onClick={reset}>
                {copy("leaderboard.tools.reset", { count: DEFAULT_TOOL_COLUMN_COUNT })}
              </Control>
              <Control material="tinted" type="button" className={cn(action, "bg-oai-black px-4 text-white dark:bg-oai-white dark:text-oai-black")}
                onClick={() => onApply(draft)}>
                {copy("leaderboard.tools.apply", { count: chosen.size })}
              </Control>
            </div>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function LeaderboardTools({ tools, columns, agent, onAgent, metric, onMetric, loading, available, editing, onEdit }) {
  const selected = agent && toolColumn(agent);
  function apply(selection) {
    columns.save(selection);
    onEdit(false);
  }
  return (
    <>
      {Boolean(tools.length) && (
        <ToolRanking tools={tools} agent={agent} onAgent={onAgent} metric={metric} onMetric={onMetric} />
      )}
      {(available || agent) && (
        <div className="mb-2 flex min-w-0 items-center justify-between gap-1 sm:mb-3">
          <div className="flex min-w-0 items-center gap-2 sm:gap-3">
            <h2 className="shrink-0 text-sm font-semibold sm:text-base">{copy("leaderboard.tools.members")}</h2>
            {selected && (
              <Control type="button" onClick={() => onAgent(null)} aria-label={copy("leaderboard.tools.clear")}
                className={cn(action, "min-w-0 bg-oai-gray-100 text-oai-gray-800 dark:bg-oai-gray-800 dark:text-oai-gray-100")}>
                <ProviderIcon provider={agent} size={15} className="shrink-0" />
                <span className="truncate">{selected.label}</span><X size={14} className="shrink-0" />
              </Control>
            )}
          </div>
          <Control type="button" className={cn(action, hover, muted, "shrink-0 border border-oai-gray-200 dark:border-oai-gray-800")}
            aria-haspopup="dialog" onClick={() => onEdit(true)} disabled={loading}>
            <Columns3 size={14} />{copy("leaderboard.tools.columns")}
          </Control>
        </div>
      )}
      {editing && <ColumnDialog columns={columns} onClose={() => onEdit(false)} onApply={apply} />}
    </>
  );
}
