import React, { useId, useState } from "react";
import { ArrowUpRight, ChevronDown } from "lucide-react";
import { WrappedLink } from "../../components/WrappedLink.jsx";
import { useLocale } from "../../hooks/useLocale.js";
import { copy } from "../../lib/copy";
import { AnnualCoin } from "./AnnualCoin.jsx";

export function AnnualAwards({ awards = [], catalog = [], scope = "local" }) {
  const { resolvedLocale: locale } = useLocale();
  const [chosenYear, setChosenYear] = useState(null);
  const [expanded, setExpanded] = useState(false);
  const [selected, setSelected] = useState(null);
  const groupId = useId();
  const current = awards.find((award) => award.year === chosenYear) || awards[0];
  const design = catalog.find((item) => item.id === current?.persona?.id);
  if (!current || !design?.emblem) return null;
  const inspected = catalog.find((item) => item.id === selected) || design;
  const zh = locale.startsWith("zh");
  const name = (item) => item.titles?.[locale] || (zh ? item.title_zh : item.title_en);
  const review = (year) => `/wrapped?year=${year}&from=achievements`;
  const medal = (year) => `${review(year)}&scene=6`;
  const earned = new Map();
  for (const award of awards) {
    if (!earned.has(award.persona.id)) earned.set(award.persona.id, award);
  }
  const tileStyle = "group flex min-w-0 flex-col items-center gap-2 px-1 text-center text-xs";
  return (
    <section
      aria-label={copy("wrapped.collection")}
      className="mb-8 overflow-hidden rounded-2xl border border-oai-gray-200 dark:border-oai-gray-800"
    >
      <div className="relative isolate overflow-hidden bg-oai-gray-950 px-5 py-5 text-white sm:px-7 sm:py-6">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 opacity-20"
          style={{ background: `radial-gradient(ellipse 44% 160% at 12% 38%, ${design.accent}, transparent)` }}
        />
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 className="text-sm font-medium tracking-wide text-oai-gray-100">
            {copy("wrapped.collection")}
          </h2>
          {awards.length !== 1 && (
            <div className="flex min-w-0 gap-2 overflow-x-auto" aria-label={copy("wrapped.year")}>
              {awards.map(({ year }) => (
                <button
                  type="button"
                  key={year}
                  aria-pressed={year === current.year}
                  className="cursor-pointer border-b border-transparent px-1 py-1 font-mono text-xs text-oai-gray-400 transition-colors hover:text-white aria-pressed:border-white aria-pressed:text-white"
                  onClick={() => { setChosenYear(year); setSelected(null); }}
                >
                  {year}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-4 sm:gap-x-6">
          <WrappedLink
            to={medal(current.year)}
            aria-label={copy("wrapped.award_open", { year: current.year, name: name(design) })}
            className="group shrink-0 cursor-pointer rounded-full"
          >
            <AnnualCoin
              design={design}
              className="size-20 motion-safe:transition-transform motion-safe:duration-500 motion-safe:group-hover:-rotate-6 motion-safe:group-hover:scale-105 sm:size-28"
            />
          </WrappedLink>
          <div aria-live="polite" className="min-w-0 flex-1">
            <div className="font-mono text-xs tabular-nums" style={{color: design.accent}}>
              {scope === "account"
                ? copy("wrapped.account_edition", { year: current.year })
                : copy("wrapped.edition", { year: current.year })}
            </div>
            <h3 className="mt-1 text-balance break-words font-serif text-xl leading-tight tracking-tight sm:text-3xl">{name(design)}</h3>
            <p className="mt-1 text-xs leading-relaxed text-oai-gray-300 sm:text-sm">
              {current.persona.reasons?.[locale] || (zh ? current.persona.subtitle_zh : current.persona.subtitle_en)}
            </p>
          </div>
          <div className="flex w-full flex-wrap items-center gap-x-5 gap-y-2 text-sm sm:w-auto sm:flex-col sm:items-start sm:gap-3">
            <WrappedLink className="inline-flex cursor-pointer items-center gap-1.5 text-white hover:underline" to={medal(current.year)}>
              {copy("wrapped.award_view")}<ArrowUpRight size={16} aria-hidden />
            </WrappedLink>
            <WrappedLink className="cursor-pointer text-oai-gray-300 hover:text-white hover:underline" to={review(current.year)}>
              {copy("wrapped.open")}
            </WrappedLink>
          </div>
        </div>
      </div>
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={groupId}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full cursor-pointer items-center justify-between px-5 py-3 text-sm text-oai-gray-600 transition-colors hover:bg-oai-gray-50 dark:text-oai-gray-300 dark:hover:bg-oai-gray-900 sm:px-7"
      >
        {copy("wrapped.all_awards", { count: earned.size, total: catalog.length })}
        <ChevronDown size={16} className={expanded ? "rotate-180" : ""} aria-hidden />
      </button>
      <div id={groupId} hidden={!expanded} className="px-4 pb-5">
        <p className="mb-5 text-center text-xs text-oai-gray-500 dark:text-oai-gray-400">
          {copy("wrapped.awards_note")}
        </p>
        <div className="grid grid-cols-3 gap-y-5 lg:grid-cols-9">
          {catalog.map((item) => {
            const record = earned.get(item.id);
            return (
              <button
                type="button"
                key={item.id}
                aria-pressed={inspected.id === item.id}
                aria-label={name(item)}
                className={tileStyle+" cursor-pointer aria-pressed:font-semibold"}
                onClick={() => setSelected(item.id)}
              >
                <AnnualCoin
                  design={item}
                  className={`size-14 transition-transform group-hover:scale-105 ${record || inspected.id === item.id ? "" : "opacity-60 grayscale"}`}
                />
                <span className="w-full text-balance [overflow-wrap:anywhere]">{name(item)}</span>
              </button>
            );
          })}
        </div>
        <div aria-live="polite" className="mt-5 text-center text-xs leading-relaxed text-oai-gray-600 dark:text-oai-gray-300">
          <strong className="mr-2">{name(inspected)}</strong>
          {inspected.rules?.[locale] || (zh ? inspected.rule_zh : inspected.rule_en)}
          {earned.has(inspected.id) ? (
            <WrappedLink
              to={medal(earned.get(inspected.id).year)}
              className="ml-2 cursor-pointer underline underline-offset-2"
            >
              {copy("wrapped.award_view")}
            </WrappedLink>
          ) : (
            <span className="ml-2 text-oai-gray-500">{copy("achievements.modal.locked")}</span>
          )}
        </div>
      </div>
    </section>
  );
}
