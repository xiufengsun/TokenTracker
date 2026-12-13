import React from "react";
import { cn } from "../../lib/cn";
import { Card } from "../../ui/components";
import { useGlass } from "../../ui/foundation/AppearanceProvider.jsx";
import { ControlledChoice, useCanvasControls, useChoiceFocus } from "../../ui/components/GlassControls.jsx";

export function ToggleSwitch({ checked, onChange, disabled, ariaLabel, ariaDescribedBy, id }) {
  const controls = useCanvasControls();
  const focusRef = useChoiceFocus();
  if (controls && !id && !ariaDescribedBy && ariaLabel) {
    return (
      <ControlledChoice
        component={controls.Switch}
        focusRef={focusRef}
        className="tt-glass-switch inline-flex min-h-11 shrink-0 items-center justify-center"
        size="sm"
        label={ariaLabel}
        color={getComputedStyle(document.documentElement).getPropertyValue("--brand-500").trim()}
        checked={checked}
        onChange={() => onChange()}
        disabled={disabled}
      />
    );
  }
  return (
    <button
      ref={focusRef}
      type="button"
      id={id}
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      aria-describedby={ariaDescribedBy}
      onClick={onChange}
      disabled={disabled}
      className="relative inline-flex h-11 w-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-transparent p-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 disabled:cursor-not-allowed disabled:opacity-50"
    >
      <span
        aria-hidden="true"
        className={cn(
          "tt-toggle-track relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors",
          checked ? "bg-oai-brand-500" : "bg-oai-gray-300 dark:bg-oai-gray-700",
        )}
      >
        <span className={cn(
          "tt-toggle-thumb inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform",
          checked ? "translate-x-[18px]" : "translate-x-[3px]",
        )} />
      </span>
    </button>
  );
}

export function SettingsRow({ label, hint, control }) {
  return (
    <div className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="min-w-0 flex-1">
        <div className="text-sm text-oai-gray-900 dark:text-oai-gray-200">{label}</div>
        {hint ? (
          <div className="mt-0.5 text-xs text-oai-gray-500 dark:text-oai-gray-400">{hint}</div>
        ) : null}
      </div>
      <div className="self-end sm:shrink-0 sm:self-auto">{control}</div>
    </div>
  );
}

export function SectionCard({ title, subtitle, action, children }) {
  return (
    <Card className="rounded-lg">
      <div className={cn("flex justify-between gap-4", subtitle ? "mb-3 items-start" : "mb-2 items-center")}>
        <div className="min-w-0 flex-1">
          <h2 className="text-sm font-medium text-oai-gray-500 dark:text-oai-gray-300 uppercase tracking-wide">
            {title}
          </h2>
          {subtitle ? (
            <p className="mt-1 text-xs leading-5 text-oai-gray-500 dark:text-oai-gray-400">
              {subtitle}
            </p>
          ) : null}
        </div>
        {action ? <div className="shrink-0">{action}</div> : null}
      </div>
      <div className="-mb-3 divide-y divide-oai-gray-200/60 dark:divide-oai-gray-800/60">
        {children}
      </div>
    </Card>
  );
}

export const SETTINGS_INPUT_CLASS =
  "w-full rounded-md border border-oai-gray-300 bg-transparent px-2.5 py-1.5 text-sm text-oai-black outline-none transition-colors focus:border-oai-brand-500 focus:ring-1 focus:ring-inset focus:ring-oai-brand-500 dark:border-oai-gray-700 dark:text-white";

export function SegmentedControl({ options, value, onChange, disabled = false, ariaLabel }) {
  const kit = useGlass();
  if (kit && !disabled) {
    return (
      <kit.GlassTabs
        size="sm"
        aria-label={ariaLabel || options.map((option) => option.label).join(" / ")}
        value={value == null ? null : String(value)}
        onValueChange={(next) => {
          const selected = options.find((option) => String(option.value) === next);
          if (selected) onChange(selected.value);
        }}
        className="tt-glass-segments"
        highlightClassName="tt-glass-highlight"
        options={options.map(({ value, label, Icon }) => ({
          value: String(value), label, icon: Icon ? <Icon aria-hidden /> : undefined,
        }))}
      />
    );
  }
  return (
    <div className="inline-flex items-center rounded-lg border border-oai-gray-200 bg-oai-gray-50 p-0.5 dark:border-oai-gray-800 dark:bg-oai-gray-900">
      {options.map(({ value: optionValue, label, Icon }) => {
        const active = value === optionValue;
        return (
          <button
            key={optionValue}
            type="button"
            onClick={() => onChange(optionValue)}
            aria-pressed={active}
            disabled={disabled}
            className={cn(
              "inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 disabled:cursor-not-allowed disabled:opacity-50",
              active
                ? "bg-white text-oai-black shadow-sm dark:bg-oai-gray-800 dark:text-white"
                : "text-oai-gray-500 hover:text-oai-black dark:text-oai-gray-400 dark:hover:text-white",
            )}
          >
            {Icon ? <Icon className="h-3.5 w-3.5" aria-hidden /> : null}
            <span>{label}</span>
          </button>
        );
      })}
    </div>
  );
}
