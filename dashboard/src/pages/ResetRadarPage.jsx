import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Radar,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { copy, getCopyLocale } from "../lib/copy";
import { cn } from "../lib/cn";
import { isLocalDashboardHost } from "../lib/host-mode";
import { Control } from "../ui/components/GlassControls.jsx";
import { SegmentedControl } from "../components/settings/Controls.jsx";
import { ProviderIcon } from "../ui/dashboard/components/ProviderIcon.jsx";
import { FadeIn } from "../ui/foundation/FadeIn.jsx";

const PUBLIC_RADAR_FALLBACK_URL = "https://api.tokentracker.cc/functions/tokentracker-reset-radar";

const TRACKED_SOURCES = [
  {
    id: "codex-tibo",
    provider: "codex",
    label: "OpenAI Codex Engineering",
    handle: "@thsottiaux",
    url: "https://x.com/thsottiaux",
  },
  {
    id: "claude-devs",
    provider: "claude",
    label: "Anthropic Developer Platform",
    handle: "@ClaudeDevs",
    url: "https://x.com/ClaudeDevs",
  },
  {
    id: "claude-code-lead",
    provider: "claude",
    label: "Claude Code Engineering",
    handle: "@lydiahallie",
    url: "https://x.com/lydiahallie",
  },
  {
    id: "antigravity-lead",
    provider: "antigravity",
    label: "Antigravity Engineering",
    handle: "@_mohansolo",
    url: "https://x.com/_mohansolo",
  },
  {
    id: "reset-beacon",
    provider: "multi",
    label: "Reset Beacon",
    handle: "resetbeacon.com",
    url: "https://resetbeacon.com",
  },
];

const SOURCE_LABEL_BY_ID = Object.fromEntries(TRACKED_SOURCES.map((s) => [s.id, s.label]));
const DEMO_STAGE_ORDER = ["announced", "rolling_out", "confirmed"];

function formatLocalTimestamp(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Intl.DateTimeFormat(getCopyLocale(), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toLocaleString();
  }
}

function stageDotClass(stage) {
  if (stage === "confirmed") return "bg-emerald-500";
  if (stage === "rolling_out") return "bg-amber-500";
  return "bg-sky-500";
}

function stageBadgeClass(stage) {
  if (stage === "confirmed") {
    return "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300";
  }
  if (stage === "rolling_out") {
    return "bg-amber-500/10 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300";
  }
  return "bg-sky-500/10 text-sky-700 dark:bg-sky-500/15 dark:text-sky-300";
}

function stageLabel(stage) {
  if (stage === "confirmed") return copy("radar.stage.confirmed");
  if (stage === "rolling_out") return copy("radar.stage.rolling_out");
  return copy("radar.stage.announced");
}

function providerIconKey(provider) {
  if (provider === "codex") return "CODEX";
  if (provider === "claude") return "CLAUDE";
  if (provider === "antigravity") return "ANTIGRAVITY";
  return null;
}

export function ResetRadarPage() {
  const [payload, setPayload] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [demoMode, setDemoMode] = useState(false);
  const [demoStage, setDemoStage] = useState("rolling_out");

  const loadFeed = useCallback(async (force = false) => {
    setRefreshing(true);
    const endpoint = isLocalDashboardHost()
      ? `/functions/tokentracker-reset-radar${force ? "?refresh=1" : ""}`
      : `${PUBLIC_RADAR_FALLBACK_URL}${force ? "?refresh=1" : ""}`;
    try {
      const res = await fetch(endpoint, { headers: { Accept: "application/json" } });
      if (res.ok) {
        const data = await res.json();
        setPayload(data);
      }
    } catch {
      // Degrade calmly to the monitored source directory when offline.
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadFeed(false);
    const id = window.setInterval(() => void loadFeed(false), 5 * 60_000);
    return () => window.clearInterval(id);
  }, [loadFeed]);

  const demoEvents = useMemo(() => {
    const nowIso = new Date().toISOString();
    return [
      {
        id: "demo-codex-banked",
        provider: "codex",
        kind: "banked_reset_credit",
        title: copy("radar.demo.codex_title"),
        summary: copy("radar.demo.codex_summary"),
        source_handle: "@thsottiaux",
        source_url: "https://x.com/thsottiaux",
        effective_at: nowIso,
        stage: demoStage,
      },
      {
        id: "demo-claude-weekly",
        provider: "claude",
        kind: "global_reset",
        title: copy("radar.demo.claude_title"),
        summary: copy("radar.demo.claude_summary"),
        source_handle: "@ClaudeDevs",
        source_url: "https://x.com/ClaudeDevs",
        effective_at: nowIso,
        stage: demoStage === "announced" ? "announced" : demoStage,
      },
    ];
  }, [demoStage]);

  const activeEvents = demoMode
    ? demoEvents
    : Array.isArray(payload?.events)
      ? payload.events
      : [];

  const sources = (
    Array.isArray(payload?.sources) && payload.sources.length
      ? payload.sources
      : TRACKED_SOURCES.map((s) => ({ ...s, ok: true }))
  ).map((src) => ({
    ...src,
    displayLabel: SOURCE_LABEL_BY_ID[src.id] || src.label,
  }));

  const healthySources = Number(payload?.healthy_sources ?? 0);
  const totalSources = Number(payload?.total_sources ?? TRACKED_SOURCES.length);

  return (
    <div className="flex flex-1 flex-col font-oai text-oai-black antialiased dark:text-oai-white">
      <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-16 pt-7 sm:px-6 sm:pt-9">
        <FadeIn y={8}>
          {/* Single clean header */}
          <div className="mb-8 flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
            <div className="min-w-0 max-w-2xl">
              <h1 className="text-balance text-2xl font-semibold tracking-tight text-oai-black dark:text-white sm:text-3xl">
                {copy("radar.page.title")}
              </h1>
              <p className="mt-2 text-pretty text-sm leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                {copy("radar.page.subtitle")}
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Control
                type="button"
                material={demoMode ? "tinted" : "clear"}
                onClick={() => setDemoMode((v) => !v)}
                className={cn(
                  "inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500",
                  demoMode
                    ? "border-oai-black bg-oai-black text-white hover:bg-oai-gray-800 dark:border-white dark:bg-white dark:text-oai-black dark:hover:bg-oai-gray-200"
                    : "border-oai-gray-200 bg-white text-oai-gray-700 hover:bg-oai-gray-50 dark:border-oai-gray-800 dark:bg-oai-gray-900 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800",
                )}
              >
                <Sparkles className="h-3.5 w-3.5" aria-hidden />
                <span>{demoMode ? copy("radar.demo.exit") : copy("radar.demo.preview")}</span>
              </Control>
              <Control
                type="button"
                material="clear"
                disabled={refreshing}
                aria-label={copy("radar.action.refresh")}
                title={copy("radar.action.refresh")}
                onClick={() => void loadFeed(true)}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-oai-gray-200 bg-white px-3 text-xs font-medium text-oai-gray-700 transition-colors hover:bg-oai-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 disabled:opacity-50 dark:border-oai-gray-800 dark:bg-oai-gray-900 dark:text-oai-gray-200 dark:hover:bg-oai-gray-800"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} aria-hidden />
                <span>{copy("radar.action.refresh")}</span>
              </Control>
            </div>
          </div>

          {/* Active Reset Signals — simulation stage controls live inline in the header */}
          <section>
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-base font-semibold tracking-tight text-oai-black dark:text-white">
                {copy("radar.feed.title")}
              </h2>

              {demoMode ? (
                <SegmentedControl
                  value={demoStage}
                  ariaLabel={copy("radar.demo.preview")}
                  onChange={setDemoStage}
                  options={DEMO_STAGE_ORDER.map((stage) => ({
                    value: stage,
                    label: stageLabel(stage),
                  }))}
                />
              ) : (
                <span className="inline-flex items-center gap-1.5 text-xs text-oai-gray-500 dark:text-oai-gray-400">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  <span>{copy("radar.badge.zero_credentials")}</span>
                </span>
              )}
            </div>

            {loading ? (
              <div
                aria-busy="true"
                aria-label={copy("radar.feed.loading")}
                className="grid grid-cols-1 gap-4 md:grid-cols-2"
              >
                {[0, 1].map((slot) => (
                  <div
                    key={slot}
                    className="rounded-xl border border-oai-gray-200 bg-white p-5 dark:border-oai-gray-800 dark:bg-oai-gray-900"
                  >
                    <div className="mb-3 h-4 w-48 animate-pulse rounded bg-oai-gray-200 dark:bg-oai-gray-800" />
                    <div className="mb-2 h-3 w-full animate-pulse rounded bg-oai-gray-100 dark:bg-oai-gray-800/70" />
                    <div className="h-3 w-2/3 animate-pulse rounded bg-oai-gray-100 dark:bg-oai-gray-800/70" />
                  </div>
                ))}
              </div>
            ) : null}

            {!loading && activeEvents.length === 0 ? (
              <div className="flex flex-col items-start justify-between gap-4 rounded-xl border border-oai-gray-200 bg-white p-5 dark:border-oai-gray-800 dark:bg-oai-gray-900 sm:flex-row sm:items-center sm:p-6">
                <div className="flex items-start gap-3.5">
                  <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" aria-hidden />
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-oai-black dark:text-white">
                      {copy("radar.feed.empty_title")}
                    </p>
                    <p className="mt-1 max-w-xl text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                      {copy("radar.feed.empty_body")}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setDemoMode(true)}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-oai-gray-200 bg-white px-3 text-xs font-medium text-oai-black transition-colors hover:bg-oai-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 dark:bg-oai-gray-950 dark:text-white dark:hover:bg-oai-gray-800"
                >
                  <Sparkles className="h-3.5 w-3.5" aria-hidden />
                  <span>{copy("radar.demo.preview")}</span>
                </button>
              </div>
            ) : null}

            {!loading && activeEvents.length !== 0 ? (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {activeEvents.map((event) => (
                  <article
                    key={event.id}
                    className="flex flex-col justify-between rounded-xl border border-oai-gray-200 bg-white p-5 dark:border-oai-gray-800 dark:bg-oai-gray-900"
                  >
                    <div>
                      <div className="mb-3 flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <ProviderIcon provider={providerIconKey(event.provider)} size={20} />
                          <span className="truncate text-sm font-semibold text-oai-black dark:text-white">
                            {event.title}
                          </span>
                        </div>
                        <span
                          className={cn(
                            "inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium",
                            stageBadgeClass(event.stage),
                          )}
                        >
                          <span className={cn("h-1.5 w-1.5 rounded-full", stageDotClass(event.stage))} aria-hidden />
                          <span>{stageLabel(event.stage)}</span>
                        </span>
                      </div>
                      <p className="text-pretty text-xs leading-relaxed text-oai-gray-600 dark:text-oai-gray-300">
                        {event.summary}
                      </p>
                    </div>
                    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-oai-gray-100 pt-3 text-xs text-oai-gray-500 dark:border-oai-gray-800 dark:text-oai-gray-400">
                      <span className="tabular-nums">
                        {copy("radar.event.effective_at", {
                          time: formatLocalTimestamp(event.effective_at),
                        })}
                      </span>
                      {event.source_url ? (
                        <a
                          href={event.source_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-medium text-oai-black no-underline hover:underline dark:text-white"
                        >
                          <span>{event.source_handle}</span>
                          <ExternalLink className="h-3 w-3" aria-hidden />
                        </a>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            ) : null}
          </section>

          {/* Monitored Public Sources — flat hairline-divided operational list (no identical card grid) */}
          <section className="mt-10 sm:mt-12">
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-semibold tracking-tight text-oai-black dark:text-white">
                {copy("radar.sources.title")}
              </h2>
              <span className="text-xs tabular-nums text-oai-gray-500 dark:text-oai-gray-400">
                {copy("radar.sources.health_summary", {
                  healthy: healthySources,
                  total: totalSources,
                  updatedAt: formatLocalTimestamp(payload?.fetched_at),
                })}
              </span>
            </div>

            <div className="divide-y divide-oai-gray-100 overflow-hidden rounded-xl border border-oai-gray-200 bg-white dark:divide-oai-gray-800 dark:border-oai-gray-800 dark:bg-oai-gray-900">
              {sources.map((src) => {
                const iconKey = providerIconKey(src.provider);
                return (
                  <a
                    key={src.id}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="group flex flex-col justify-between gap-2 px-4 py-3.5 text-inherit no-underline transition-colors hover:bg-oai-gray-50 dark:hover:bg-oai-gray-800/50 sm:flex-row sm:items-center sm:gap-4 sm:px-5"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        className={cn(
                          "h-2 w-2 shrink-0 rounded-full",
                          src.ok ? "bg-emerald-500" : "bg-oai-gray-300 dark:bg-oai-gray-700",
                        )}
                        aria-hidden
                      />
                      {iconKey ? (
                        <ProviderIcon provider={iconKey} size={18} />
                      ) : (
                        <Radar className="h-4 w-4 shrink-0 text-oai-gray-500 dark:text-oai-gray-400" aria-hidden />
                      )}
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-medium text-oai-black dark:text-white">
                            {src.displayLabel}
                          </span>
                        </div>
                        <p className="mt-0.5 text-pretty text-xs text-oai-gray-500 dark:text-oai-gray-400">
                          {copy(`radar.sources.check.${src.provider === "multi" ? "multi" : src.provider}`)}
                        </p>
                      </div>
                    </div>

                    <span className="inline-flex shrink-0 items-center gap-1.5 self-end text-xs font-medium text-oai-gray-500 transition-colors group-hover:text-oai-black dark:text-oai-gray-400 dark:group-hover:text-white sm:self-center">
                      <span>{src.handle}</span>
                      <ExternalLink className="h-3.5 w-3.5" aria-hidden />
                    </span>
                  </a>
                );
              })}
            </div>
          </section>

          {/* Two-Stage Verification — quiet 3-column hairline strip */}
          <section className="mt-10 sm:mt-12">
            <h2 className="mb-3.5 text-base font-semibold tracking-tight text-oai-black dark:text-white">
              {copy("radar.pipeline.title")}
            </h2>

            <div className="grid grid-cols-1 divide-y divide-oai-gray-100 rounded-xl border border-oai-gray-200 bg-white dark:divide-oai-gray-800 dark:border-oai-gray-800 dark:bg-oai-gray-900 md:grid-cols-3 md:divide-x md:divide-y-0">
              {[
                { key: "step1", dot: "bg-sky-500" },
                { key: "step2", dot: "bg-amber-500" },
                { key: "step3", dot: "bg-emerald-500" },
              ].map(({ key, dot }) => (
                <div key={key} className="p-4 sm:p-5">
                  <div className="mb-2 flex items-center gap-2">
                    <span className={cn("h-1.5 w-1.5 rounded-full", dot)} aria-hidden />
                    <span className="text-sm font-semibold text-oai-black dark:text-white">
                      {copy(`radar.pipeline.${key}.title`)}
                    </span>
                  </div>
                  <p className="text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                    {copy(`radar.pipeline.${key}.body`)}
                  </p>
                </div>
              ))}
            </div>
          </section>
        </FadeIn>
      </main>
    </div>
  );
}
