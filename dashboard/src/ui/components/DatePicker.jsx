import React, { useEffect, useMemo, useState } from "react";
import { Popover } from "@base-ui/react/popover";
import { DayPicker } from "react-day-picker";
import { format } from "date-fns";
import { de, enUS, fr, ja, ko, zhCN, zhTW } from "date-fns/locale";
import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight } from "lucide-react";
import { displayDayKey } from "../../lib/timezone";
import { copy, getCopyLocale } from "../../lib/copy";
import { cn } from "../../lib/cn";
import { Button } from "./Button.jsx";
import { Control } from "./GlassControls.jsx";
import { Select } from "./Select.jsx";

// One calendar for every date choice in the dashboard: a single day, a day with
// a time, or a range with presets. Values cross this boundary as local
// "YYYY-MM-DD" keys (plus "THH:MM" for a timed day), never as Date objects.

const DATE_FNS_LOCALES = { en: enUS, "zh-CN": zhCN, "zh-TW": zhTW, ja, ko, de, fr };
const pad = (n) => String(n).padStart(2, "0");
const toKey = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const addDays = (date, n) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + n);

function fromKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key || ""));
  return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : undefined;
}

/** Resolve a dashboard locale to a date-fns Locale. */
export function getDateFnsLocale(resolvedLocale) {
  return DATE_FNS_LOCALES[resolvedLocale] || enUS;
}

/** "2026-03-01" -> "Mar 1" / "3月1日", in the given date-fns locale. */
export function formatDateShort(dateStr, locale = enUS) {
  const date = fromKey(dateStr);
  if (!date) return dateStr || "";
  return new Intl.DateTimeFormat(locale.code, { month: "short", day: "numeric" }).format(date);
}

function formatDateFull(key) {
  const date = fromKey(key);
  const locale = getDateFnsLocale(getCopyLocale());
  return date ? new Intl.DateTimeFormat(locale.code, { year: "numeric", month: "short", day: "numeric" }).format(date) : "";
}

// The year only appears when it is needed to tell the two ends apart.
export function formatDateRange(from, to) {
  if (!from && !to) return "";
  const year = displayDayKey().slice(0,4);
  const short = [from, to].every((key) => !key || key.startsWith(year));
  const locale = getDateFnsLocale(getCopyLocale());
  const text = (key) => (key ? (short ? formatDateShort(key, locale) : formatDateFull(key)) : "…");
  return from === to ? text(from) : `${text(from)} → ${text(to)}`;
}

function useNarrow() {
  const query = "(max-width: 767px)";
  const [narrow, setNarrow] = useState(() => Boolean(globalThis.window?.matchMedia?.(query)?.matches));
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media?.addEventListener) return undefined;
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return narrow;
}

const ICON_BUTTON =
  "inline-flex size-8 items-center justify-center rounded-full text-oai-gray-500 transition-colors hover:bg-oai-gray-100 hover:text-oai-black disabled:pointer-events-none disabled:opacity-30 dark:text-oai-gray-400 dark:hover:bg-oai-gray-800 dark:hover:text-white";

const CLASS_NAMES = {
  months: "flex gap-6",
  month_caption: "sr-only",
  month_grid: "border-collapse",
  weekdays: "flex",
  weekday: "w-9 pb-1.5 text-center text-[11px] font-normal text-oai-gray-400 dark:text-oai-gray-500",
  week: "flex",
  day: "tt-cal-day",
  day_button: "tt-cal-button",
  today: "tt-cal-today",
  selected: "tt-cal-selected",
  range_start: "tt-cal-start",
  range_middle: "tt-cal-middle",
  range_end: "tt-cal-end",
  disabled: "tt-cal-disabled",
  hidden: "invisible",
};

function Calendar({ months = 1, initialMonth, max, ...picker }) {
  const locale = getDateFnsLocale(getCopyLocale());
  const lastMonth = max && new Date(max.getFullYear(), max.getMonth(), 1);
  const [month, setMonth] = useState(() => {
    const base = initialMonth || max || fromKey(displayDayKey());
    // `initialMonth` lands in the last pane, so a second pane shows the month before it.
    return new Date(base.getFullYear(), base.getMonth() - months + 1, 1);
  });
  // null shows days; a number shows the twelve months of that year for the
  // pane that was opened.
  const [jump, setJump] = useState(null);
  const shift = (n) => setMonth((m) => new Date(m.getFullYear(), m.getMonth() + n, 1));
  const lastShown = new Date(month.getFullYear(), month.getMonth() + months - 1, 1);

  if (jump) {
    return (
      <div className="tt-cal" style={{ width: months * 252 + (months - 1) * 24 }}>
        <div className="mb-2 flex h-8 items-center justify-between">
          <button type="button" className={ICON_BUTTON} aria-label={copy("datepicker.prev_year")}
            onClick={() => setJump({ ...jump, year: jump.year - 1 })}>
            <ChevronLeft size={16} aria-hidden />
          </button>
          <span className="text-sm font-medium tabular-nums text-oai-black dark:text-white">{jump.year}</span>
          <button type="button" className={ICON_BUTTON} aria-label={copy("datepicker.next_year")}
            disabled={Boolean(max) && jump.year >= max.getFullYear()}
            onClick={() => setJump({ ...jump, year: jump.year + 1 })}>
            <ChevronRight size={16} aria-hidden />
          </button>
        </div>
        <div className={cn("grid h-[240px] gap-1.5", months > 1 ? "grid-cols-4" : "grid-cols-3")}>
          {Array.from({ length: 12 }, (_, index) => {
            const date = new Date(jump.year, index, 1);
            const current = date.getTime() === new Date(month.getFullYear(), month.getMonth() + jump.pane, 1).getTime();
            return (
              <button
                key={index}
                type="button"
                aria-pressed={current}
                disabled={Boolean(lastMonth) && date > lastMonth}
                onClick={() => {
                  setMonth(new Date(jump.year, index - jump.pane, 1));
                  setJump(null);
                }}
                className={cn(
                  "group flex items-center justify-center rounded-full text-sm disabled:pointer-events-none disabled:opacity-30",
                  current ? "font-medium text-white dark:text-oai-black" : "text-oai-gray-700 dark:text-oai-gray-200",
                )}
              >
                <span className={cn(
                  "min-w-16 rounded-full px-3 py-2 text-center leading-none transition-colors",
                  current ? "bg-oai-black dark:bg-white" : "group-hover:bg-oai-gray-100 dark:group-hover:bg-oai-gray-800",
                )}>
                  {format(date, "LLL", { locale })}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  return (
    <div className="tt-cal">
      <div className="mb-2 flex h-8 items-center gap-6">
        {Array.from({ length: months }, (_, pane) => {
          const shown = new Date(month.getFullYear(), month.getMonth() + pane, 1);
          return (
            <div key={pane} className="flex w-[252px] items-center justify-between">
              {pane === 0 ? (
                <button type="button" className={ICON_BUTTON} aria-label={copy("datepicker.prev_month")} onClick={() => shift(-1)}>
                  <ChevronLeft size={16} aria-hidden />
                </button>
              ) : <span className="size-8" />}
              <button
                type="button"
                title={copy("datepicker.pick_month")}
                onClick={() => setJump({ pane, year: shown.getFullYear() })}
                className="inline-flex h-8 items-center gap-1 rounded-full px-3 text-sm font-medium text-oai-black transition-colors hover:bg-oai-gray-100 dark:text-white dark:hover:bg-oai-gray-800"
              >
                {new Intl.DateTimeFormat(locale.code, { year: "numeric", month: "long" }).format(shown)}
                <ChevronDown size={13} className="text-oai-gray-400" aria-hidden />
              </button>
              {pane === months - 1 ? (
                <button type="button" className={ICON_BUTTON} aria-label={copy("datepicker.next_month")}
                  disabled={Boolean(lastMonth) && lastShown >= lastMonth} onClick={() => shift(1)}>
                  <ChevronRight size={16} aria-hidden />
                </button>
              ) : <span className="size-8" />}
            </div>
          );
        })}
      </div>
      {/* Six rows tall in every month, so paging never moves the buttons below. */}
      <div className="min-h-[240px]">
        <DayPicker
          today={fromKey(displayDayKey())}
          {...picker}
          locale={locale}
          month={month}
          onMonthChange={setMonth}
          numberOfMonths={months}
          hideNavigation
          disabled={max ? { after: max } : undefined}
          endMonth={lastMonth}
          classNames={CLASS_NAMES}
        />
      </div>
    </div>
  );
}

function buildPresets(end) {
  const y = end.getFullYear();
  const m = end.getMonth();
  return [
    ["datepicker.last_7", addDays(end, -6), end],
    ["datepicker.last_30", addDays(end, -29), end],
    ["datepicker.last_90", addDays(end, -89), end],
    ["datepicker.this_month", new Date(y, m, 1), end],
    ["datepicker.last_month", new Date(y, m - 1, 1), new Date(y, m, 0)],
    ["datepicker.this_year", new Date(y, 0, 1), end],
    ["datepicker.last_12_months", addDays(new Date(y - 1, m, end.getDate()), 1), end],
  ].map(([key, from, to]) => ({ key, from: toKey(from), to: toKey(to) }));
}

const TIMES = Array.from({ length: 49 }, (_, i) => `${pad(Math.floor(i / 2))}:${i % 2 ? "30" : "00"}`)
  .map((value) => ({ value, label: value }));

/** Range calendar with presets. `max` is the newest selectable day. */
export function DateRangePanel({ from, to, onApply, onCancel, max = displayDayKey(), allowTimes = false, times }) {
  const narrow = useNarrow();
  const maxDate = fromKey(max);
  // "This month" and "this week" run past today; the calendar stops at `max`.
  const clamp = (key) => (key && key > max ? max : key);
  const [range, setRange] = useState({ from: fromKey(clamp(from)), to: fromKey(clamp(to)) });
  const [hovered, setHovered] = useState(null);
  const [start, setStart] = useState(times?.start || "00:00");
  const [end, setEnd] = useState(times?.end || "24:00");
  const presets = useMemo(() => buildPresets(fromKey(max)), [max]);

  const first = range.from || range.to;
  const last = range.to || range.from;
  const fromKeyValue = first && toKey(first);
  const toKeyValue = last && toKey(last);
  const timed = allowTimes && (start !== "00:00" || end !== "24:00");
  const invalid = Boolean(timed && first && fromKeyValue === toKeyValue && start >= end);
  // While the second click is pending, the pointer previews the range it would make.
  const preview = range.from && !range.to && hovered ? [range.from, hovered].sort((a, b) => a - b) : null;
  const shown = preview ? { from: preview[0], to: preview[1] } : { from: first, to: last };

  const pick = (day) => {
    setHovered(null);
    if (!range.from || range.to) return setRange({ from: day, to: undefined });
    return setRange(day < range.from ? { from: day, to: range.from } : { from: range.from, to: day });
  };

  return (
    <div className="flex max-h-[min(85dvh,var(--available-height,85dvh))] flex-col overflow-y-auto md:flex-row">
      <div
        role="group"
        aria-label={copy("datepicker.presets")}
        className="flex w-0 min-w-full shrink-0 gap-1 overflow-x-auto border-b border-oai-gray-200/70 p-2 [scrollbar-width:none] dark:border-oai-gray-800 md:w-36 md:min-w-0 md:flex-col md:overflow-visible md:border-b-0 md:border-r md:p-3"
      >
        {presets.map((preset) => {
          const active = preset.from === fromKeyValue && preset.to === toKeyValue;
          return (
            <button
              key={preset.key}
              type="button"
              aria-pressed={active}
              onClick={() => onApply?.(preset.from, preset.to)}
              className={cn(
                "shrink-0 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-[13px] transition-colors",
                active
                  ? "bg-oai-gray-100 font-medium text-oai-black dark:bg-oai-gray-800 dark:text-white"
                  : "text-oai-gray-600 hover:bg-oai-gray-50 hover:text-oai-black dark:text-oai-gray-300 dark:hover:bg-oai-gray-800/60 dark:hover:text-white",
              )}
            >
              {copy(preset.key)}
            </button>
          );
        })}
      </div>
      <div className="p-4">
        <Calendar
          mode="range"
          months={narrow ? 1 : 2}
          max={maxDate}
          initialMonth={last}
          selected={shown}
          onSelect={(_range, day) => pick(day)}
          onDayMouseEnter={(day, modifiers) => { if (!modifiers.disabled) setHovered(day); }}
        />
        {allowTimes && (
          <div className="mt-3 border-t border-oai-gray-200/70 pt-3 dark:border-oai-gray-800">
            <div className="flex items-center gap-2">
              <TimeSelect label={copy("usage.time.start")} value={start} onChange={setStart} options={TIMES.slice(0, -1)} />
              <span className="text-xs text-oai-gray-400" aria-hidden>→</span>
              <TimeSelect label={copy("usage.time.end")} value={end} onChange={setEnd} options={TIMES} />
            </div>
            <p className={cn("mt-2 w-0 min-w-full text-xs", invalid ? "text-red-600 dark:text-red-400" : "text-oai-gray-500 dark:text-oai-gray-400")} role="status">
              {copy(invalid ? "usage.time.invalid" : "usage.time.hint")}
            </p>
          </div>
        )}
        <div className="tt-datepicker-actions mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-oai-gray-200/70 pt-3 dark:border-oai-gray-800">
          <span className="mr-auto text-[13px] tabular-nums text-oai-gray-600 dark:text-oai-gray-300">
            {formatDateRange(fromKeyValue, toKeyValue)}
          </span>
          <Button variant="secondary" size="sm" onClick={onCancel}>{copy("shared.action.cancel")}</Button>
          <Button
            variant="primary"
            size="sm"
            disabled={!first || invalid}
            onClick={() => (timed
              ? onApply?.(fromKeyValue, toKeyValue, { start, end })
              : onApply?.(fromKeyValue, toKeyValue))}
          >
            {copy("shared.action.apply")}
          </Button>
        </div>
      </div>
    </div>
  );
}

function TimeSelect({ label, value, onChange, options }) {
  return (
    <Select ariaLabel={label} value={value} onValueChange={onChange} options={options}
      className="h-9 min-w-24 px-3 text-sm tabular-nums" positionerClassName="z-[10000]" />
  );
}

/** Single-day calendar. With `withTime`, the value is "YYYY-MM-DDTHH:MM". */
export function DatePanel({ value, onChange, max, withTime = false }) {
  const day = fromKey(value);
  const time = /T(\d{2}):(\d{2})/.exec(String(value || ""));
  const hour = time?.[1] || "00";
  const minute = time?.[2] || "00";
  const emit = (date, h = hour, m = minute) => onChange(withTime ? `${toKey(date)}T${h}:${m}` : toKey(date));
  const options = (values) => values.map((item) => ({ value: item, label: item }));
  // A saved time need not sit on a five-minute step; keep it selectable.
  const minutes = [...new Set([minute, ...[..."012345"].flatMap((tens) => [`${tens}0`, `${tens}5`])])].sort();
  return (
    <div className="p-4">
      <Calendar mode="single" required max={fromKey(max)} initialMonth={day} selected={day} onSelect={(date) => emit(date)} />
      {withTime && (
        <div className="mt-3 flex items-center gap-2 border-t border-oai-gray-200/70 pt-3 dark:border-oai-gray-800">
          <TimeSelect label={copy("datepicker.hour")} value={hour} onChange={(h) => emit(day || fromKey(displayDayKey()), h)}
            options={options(Array.from({ length: 24 }, (_, i) => pad(i)))} />
          <span className="text-sm text-oai-gray-400" aria-hidden>:</span>
          <TimeSelect label={copy("datepicker.minute")} value={minute} onChange={(m) => emit(day || fromKey(displayDayKey()), hour, m)}
            options={options(minutes)} />
        </div>
      )}
    </div>
  );
}

/** Popover surface shared by every date trigger. Place inside Popover.Root. */
export function DatePopup({ align = "start", children }) {
  return (
    <Popover.Portal>
      <Popover.Positioner sideOffset={8} side="bottom" align={align} collisionPadding={12} className="!z-[9999]">
        <Popover.Popup className="max-w-[calc(100vw-1.5rem)] origin-[var(--transform-origin)] overflow-hidden rounded-2xl border border-oai-gray-200 bg-white shadow-xl outline-none transition-[opacity,transform] duration-150 ease-out data-[ending-style]:scale-[0.98] data-[ending-style]:opacity-0 data-[starting-style]:scale-[0.98] data-[starting-style]:opacity-0 motion-reduce:transition-none dark:border-oai-gray-800 dark:bg-oai-gray-900">
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
}

const FIELD =
  "inline-flex h-10 min-w-0 items-center gap-2 rounded-lg border border-oai-gray-200 bg-white px-3 text-sm tabular-nums text-oai-black transition-colors hover:border-oai-gray-300 focus-visible:border-oai-gray-500 disabled:opacity-50 dark:border-oai-gray-800 dark:bg-oai-gray-900 dark:text-white dark:hover:border-oai-gray-700";

function FieldTrigger({ text, placeholder, className, ...props }) {
  return (
    <Popover.Trigger {...props} render={<Control />} className={cn(FIELD, className)}>
      <CalendarDays size={15} className="shrink-0 text-oai-gray-500 dark:text-oai-gray-400" aria-hidden />
      <span className={cn("min-w-0 flex-1 truncate text-left", !text && "text-oai-gray-400 dark:text-oai-gray-500")}>
        {text || placeholder}
      </span>
    </Popover.Trigger>
  );
}

export function DateField({ value, onChange, max, withTime = false, align, className, ...props }) {
  const [open, setOpen] = useState(false);
  const time = withTime && /T(\d{2}:\d{2})/.exec(String(value || ""))?.[1];
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <FieldTrigger {...props} value={value || ""} className={className} placeholder={copy("datepicker.pick_date")}
        text={value ? [formatDateFull(value), time].filter(Boolean).join(" ") : ""} />
      <DatePopup align={align}>
        <DatePanel value={value} max={max} withTime={withTime} onChange={(next) => {
          onChange(next);
          if (!withTime) setOpen(false);
        }} />
      </DatePopup>
    </Popover.Root>
  );
}

export function DateRangeField({ from, to, onChange, max, align, className, defaultOpen = false, ...props }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <FieldTrigger {...props} className={className} text={formatDateRange(from, to)} placeholder={copy("datepicker.pick_range")} />
      <DatePopup align={align}>
        <DateRangePanel from={from} to={to} max={max} onCancel={() => setOpen(false)} onApply={(nextFrom, nextTo) => {
          onChange(nextFrom, nextTo);
          setOpen(false);
        }} />
      </DatePopup>
    </Popover.Root>
  );
}
