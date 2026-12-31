import React from "react";
import { Select as BaseSelect } from "@base-ui/react/select";
import { Check, ChevronDown } from "lucide-react";
import { useGlass } from "../foundation/AppearanceProvider.jsx";
import { Control, GLASS_GROUP_TINT } from "./GlassControls.jsx";
import { cn } from "../../lib/cn";

// Shared rounded dropdown built on @base-ui/react Select. Replaces native
// HTML <select> elements so the open list matches the app's design (rounded
// corners, shadow, hover states) on every platform — a native select popup is
// OS-rendered and can't be styled. The popup uses base-ui's default portal,
// which renders it above the page so it escapes ancestor `overflow` clipping.

const TRIGGER_BASE =
  "relative inline-flex items-center justify-between gap-2 rounded-lg border " +
  "border-oai-gray-200 bg-white text-oai-black transition-colors " +
  "hover:border-oai-gray-300 focus:outline-none focus-visible:ring-2 " +
  "focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 " +
  "dark:bg-oai-gray-900 dark:text-white dark:hover:border-oai-gray-700";

function decoration(option) {
  return option?.decoration && (
    <span aria-hidden="true" className="pointer-events-none inline-flex shrink-0">
      {option.decoration}
    </span>
  );
}

function TintedGlassSelect({ kit, label, options, value, onValueChange, disabled, className = "" }) {
  const popup = kit.useGlassPopup({ matchWidth: true });
  const mark = decoration(options.find((o) => { return o.value === value; }));
  return (
    <kit.GlassSelectRoot
      value={value}
      onValueChange={(next) => onValueChange?.(next ?? null)}
      disabled={disabled}
    >
      <div className={cn("flex w-64 flex-col gap-2", className)}>
        <kit.GlassSelectLabel className="text-sm font-medium text-oai-black dark:text-white">{label}</kit.GlassSelectLabel>
        <kit.GlassSelectTrigger
          data-glass-host=""
          data-glass-fill=""
          className={cn(
            "tt-glass-surface flex h-12 w-full cursor-pointer items-center justify-between rounded-full border border-black/10 pr-4 pl-5 text-[15px] font-medium outline-none select-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-40 dark:border-white/15",
            GLASS_GROUP_TINT,
          )}
        >
          <kit.GlassPopupAnchor popup={popup} />
          {mark}
          <kit.GlassSelectValue className={mark ? "min-w-0 flex-1 text-start" : undefined} />
          <svg aria-hidden viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4 shrink-0 opacity-60">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </kit.GlassSelectTrigger>
      </div>
      <kit.GlassSelectContent
        data-glass-popup=""
        data-glass-skip=""
        sideOffset={12}
        className="rounded-3xl p-1.5 text-[15px] text-oai-black outline-none dark:text-white data-[glass-tone=dark]:text-white data-[glass-tone=light]:text-oai-black"
      >
        <kit.GlassPopupSurface popup={popup} />
        <kit.GlassSelectList className="max-h-72 overflow-y-auto rounded-[18px] outline-none">
          {options.map((o, i) => (
            <kit.GlassSelectItem
              key={o.value}
              value={o.value}
              label={o.decoration && typeof o.label === "string" ? o.label : undefined}
              disabled={o.disabled}
              style={{ "--glass-i": i }}
              className="relative flex h-10 cursor-pointer items-center rounded-2xl px-3.5 font-medium outline-none select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 data-[highlighted]:bg-black/[0.08] data-[selected]:font-semibold dark:data-[highlighted]:bg-white/[0.12]"
            >
              {o.decoration ? (
                <span className="inline-flex items-center gap-1.5">
                  {decoration(o)}
                  <kit.GlassSelectItemText>{o.label}</kit.GlassSelectItemText>
                </span>
              ) : o.label}
            </kit.GlassSelectItem>
          ))}
        </kit.GlassSelectList>
      </kit.GlassSelectContent>
    </kit.GlassSelectRoot>
  );
}

/**
 * @param {object} props
 * @param {*} props.value - currently selected value
 * @param {(value:*) => void} props.onValueChange
 * @param {Array<{value:*, label:React.ReactNode, decoration?:React.ReactNode, disabled?:boolean}>} props.options
 * @param {string} [props.ariaLabel]
 * @param {string} [props.id] - id for the trigger button (lets a `<label htmlFor>` associate)
 * @param {boolean} [props.disabled]
 * @param {React.ReactNode} [props.leadingIcon] - icon rendered before the value
 * @param {string} [props.className] - extra classes for the trigger button
 * @param {string} [props.popupClassName] - extra classes for the popup
 * @param {string} [props.positionerClassName] - stacking level of the open list
 * @param {"start"|"center"|"end"} [props.align]
 * @param {boolean} [props.matchTriggerWidth] - size the popup to the trigger
 */
export function Select({
  value,
  onValueChange,
  options = [],
  ariaLabel,
  id,
  disabled = false,
  leadingIcon = null,
  className = "",
  popupClassName = "",
  positionerClassName = "z-50",
  align = "start",
  matchTriggerWidth = false,
  compactWidth,
}) {
  const kit = useGlass();
  // The kit owns both the trigger and animated list. Convert option keys
  // at the boundary so numeric form values retain their original type.
  if (kit && ariaLabel && !id && typeof HTMLElement.prototype.showPopover === "function") {
    const width = compactWidth || (className.includes("sessions-filter-trigger") || className.includes("w-full")
      ? "!w-full" : "!w-auto min-w-28");
    const selectProps = {
      label: <span className="sr-only">{ariaLabel}</span>,
      className: cn("tt-glass-select min-w-0 max-w-full !gap-0", width),
      value: value == null ? null : String(value),
      options: options.map((option) => ({ ...option, value: String(option.value) })),
      disabled,
      onValueChange: (next) => {
        const selected = options.find((option) => String(option.value) === next);
        if (selected && !disabled && !selected.disabled) onValueChange?.(selected.value);
      },
    };
    return <TintedGlassSelect kit={kit} {...selectProps} />;
  }
  const items = options.map((opt) => ({ value: opt.value, label: opt.label }));

  return (
    <BaseSelect.Root
      value={value}
      items={items}
      disabled={disabled}
      onValueChange={(next) => {
        if (!disabled && next != null) onValueChange?.(next);
      }}
    >
      <BaseSelect.Trigger
        render={kit ? <Control /> : undefined}
        id={id}
        aria-label={ariaLabel}
        className={cn(
          TRIGGER_BASE,
          disabled &&
            "cursor-not-allowed opacity-50 hover:border-oai-gray-200 dark:hover:border-oai-gray-800",
          className,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {leadingIcon}
          {decoration(options.find((opt) => opt.value === value))}
          <BaseSelect.Value className="truncate" />
        </span>
        <ChevronDown
          className="h-3.5 w-3.5 shrink-0 text-oai-gray-500 dark:text-oai-gray-400"
          aria-hidden
        />
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner
          align={align}
          side="bottom"
          sideOffset={4}
          className={positionerClassName}
        >
          <BaseSelect.Popup
            className={cn(
              "max-h-[min(18rem,var(--available-height))] origin-[var(--transform-origin)] overflow-y-auto",
              "rounded-xl border border-oai-gray-200 bg-white p-1 shadow-lg ring-1 ring-black/[0.04]",
              "dark:border-oai-gray-700 dark:bg-oai-gray-900 dark:ring-white/[0.05]",
              "transition-[opacity,transform] duration-150 ease-out",
              "data-[starting-style]:scale-95 data-[starting-style]:opacity-0",
              "data-[ending-style]:scale-95 data-[ending-style]:opacity-0",
              matchTriggerWidth && "min-w-[var(--anchor-width)]",
              popupClassName,
            )}
          >
            <BaseSelect.List role="listbox" aria-label={ariaLabel}>
              {options.map((opt) => (
                <BaseSelect.Item
                  key={String(opt.value)}
                  value={opt.value}
                  label={opt.decoration && typeof opt.label === "string" ? opt.label : undefined}
                  disabled={opt.disabled}
                  className={({ selected, disabled: itemDisabled }) =>
                    cn(
                      "flex w-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-lg py-1.5",
                      opt.decoration ? "ps-1.5 pe-3 text-start" : "pl-1.5 pr-6 text-left",
                      "text-xs outline-none transition-colors",
                      selected
                        ? "bg-oai-gray-100 text-oai-black dark:bg-oai-gray-800/70 dark:text-white"
                        : "text-oai-gray-600 hover:bg-oai-gray-50 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800/60",
                      itemDisabled &&
                        "cursor-not-allowed opacity-50 hover:bg-transparent dark:hover:bg-transparent",
                    )
                  }
                >
                  <span className="flex w-3.5 shrink-0 items-center justify-center text-oai-gray-500 dark:text-oai-gray-300">
                    <BaseSelect.ItemIndicator>
                      <Check className="h-3 w-3" aria-hidden />
                    </BaseSelect.ItemIndicator>
                  </span>
                  {decoration(opt)}
                  <span className="min-w-0 flex-1 truncate">
                    <BaseSelect.ItemText>{opt.label}</BaseSelect.ItemText>
                  </span>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
