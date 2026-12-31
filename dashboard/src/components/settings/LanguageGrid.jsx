import React from "react";
import { Check, Monitor } from "lucide-react";
import { cn } from "../../lib/cn";
import { SYSTEM_LOCALE } from "../../lib/locale";
import { LanguageMark, hasLanguageMark } from "./LanguageMark.jsx";

// A locale change remounts the route in App. Keep native radio keyboard focus
// on its newly mounted checked equivalent; never steal another control's focus.
function restoreAfterLocaleRemount(input) {
  const document = input.ownerDocument;
  document.defaultView?.requestAnimationFrame(() => {
    if (input.isConnected || ![document.body, document.documentElement].includes(document.activeElement)) return;
    const candidates = [...document.querySelectorAll("[data-language-grid] input[type=radio]:checked")];
    const matching = candidates.filter(candidate => candidate.value === input.value);
    if (matching.length === 1) matching[0].focus({ preventScroll: true });
  });
}

export function LanguageGrid({ locale, setLocale, options, label, hint }) {
  const id = React.useId();

  return (
    <fieldset data-language-grid className="min-w-0 py-3" aria-describedby={`${id}-hint`}>
      <legend className="pt-3 text-sm text-oai-gray-900 dark:text-oai-gray-200">
        {label}
      </legend>
      <p id={`${id}-hint`} className="mb-3 text-xs leading-5 text-oai-gray-500 dark:text-oai-gray-400">
        {hint}
      </p>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-4">
        {options.map(({ value, label: name }) => {
          const selected = locale === value;
          const system = value === SYSTEM_LOCALE;
          return (
            <label key={value} data-language-card={value} className="group relative block min-w-0 cursor-pointer">
              <input
                className="peer sr-only"
                type="radio"
                name={`${id}-language`}
                value={value}
                checked={selected}
                onChange={event => {
                  const input = event.currentTarget;
                  const hadGridFocus = input.closest("[data-language-grid]")?.contains(input.ownerDocument.activeElement);
                  setLocale(value);
                  if (hadGridFocus) restoreAfterLocaleRemount(input);
                }}
              />
              <span className={cn(
                "relative flex min-h-[5.5rem] h-full min-w-0 flex-col items-center justify-center gap-2 rounded-xl border px-1 py-3 sm:px-3",
                "peer-focus-visible:ring-2 peer-focus-visible:ring-oai-brand-500 peer-focus-visible:ring-offset-2 dark:peer-focus-visible:ring-offset-oai-gray-900",
                "motion-safe:transition-[transform,background-color,border-color,box-shadow] motion-safe:duration-200 motion-safe:group-hover:-translate-y-0.5 motion-safe:group-active:translate-y-0",
                selected
                  ? "border-oai-brand-500 bg-oai-brand-50 text-oai-black ring-1 ring-oai-brand-500/60 dark:bg-oai-brand-500/10 dark:text-white"
                  : "border-oai-gray-200 bg-white/30 text-oai-gray-700 hover:border-oai-gray-400 hover:bg-oai-gray-50 dark:border-oai-gray-700 dark:bg-oai-gray-900/30 dark:text-oai-gray-200 dark:hover:border-oai-gray-500 dark:hover:bg-oai-gray-800/70",
              )}>
                {(system || hasLanguageMark(value)) && (
                  <span
                    aria-hidden="true"
                    className={cn(
                      "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-xs font-semibold",
                      selected
                        ? "bg-oai-brand-500/15 text-oai-brand-700 dark:text-oai-brand-300"
                        : "bg-oai-gray-100 text-oai-gray-600 dark:bg-oai-gray-800 dark:text-oai-gray-300",
                    )}
                  >
                    {system ? <Monitor size={16} aria-hidden="true" /> : <LanguageMark locale={value} />}
                  </span>
                )}
                <span lang={system ? undefined : value} dir={system ? undefined : "auto"} className="max-w-full min-w-0 break-words text-center text-xs font-medium leading-4">
                  {name}
                </span>
                <Check
                  aria-hidden="true"
                  className={cn(
                    "absolute end-2 top-2.5 h-3.5 w-3.5 text-oai-brand-600 dark:text-oai-brand-400 motion-safe:transition-[transform,opacity] motion-safe:duration-200",
                    selected ? "scale-100 opacity-100" : "scale-75 opacity-0",
                  )}
                />
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}
