import React from "react";
import {
  SYSTEM_TIMEZONE, MIN_OFFSET_MINUTES, MAX_OFFSET_MINUTES, OFFSET_STEP_MINUTES,
  formatFixedPreference, formatUtcOffset, getDisplayTimeZoneContext, getBrowserTimeZoneOffsetMinutes,
  getOffsetRegionExamples, getSupportedDisplayTimeZones, getSystemTimeZone, setDisplayTimeZonePreference,
} from "../../lib/timezone";
import { copy } from "../../lib/copy";
import { useDisplayTimeZone } from "../../hooks/use-display-timezone";
import { useLocale } from "../../hooks/useLocale.js";

const t = (key, vars) => copy(`settings.appearance.timezone.${key}`, vars);
const COMMON_ZONES = [
  "UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Europe/Berlin",
  "Asia/Shanghai", "Asia/Singapore", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney",
];

export function TimeZoneControl() {
  const { preference, tzOffsetMinutes } = useDisplayTimeZone();
  const { locale, resolvedLocale } = useLocale();
  const exampleLocale = resolvedLocale || (locale === "system" ? undefined : locale);
  const context = getDisplayTimeZoneContext();
  const [autoDst, setAutoDst] = React.useState(context.mode !== "fixed");
  const [sliderMinutes, setSliderMinutes] = React.useState(context.offsetMinutes ?? tzOffsetMinutes);
  // Non-null while the user is dragging the UTC slider: the preview drives the
  // slider label, country examples and manual buttons until the 300ms debounce
  // commits a fixed offset (or the automatic button cancels it).
  const [previewMinutes, setPreviewMinutes] = React.useState(null);
  const [region, setRegion] = React.useState(context.mode === "iana" ? context.timeZone : SYSTEM_TIMEZONE);
  const [search, setSearch] = React.useState("");
  const [failed, setFailed] = React.useState(false);
  const timer = React.useRef(null);
  const dragging = React.useRef(false);
  const pendingMinutes = React.useRef(null);

  React.useEffect(() => {
    const ctx = getDisplayTimeZoneContext();
    setAutoDst(ctx.mode !== "fixed");
    setSliderMinutes(ctx.offsetMinutes ?? getBrowserTimeZoneOffsetMinutes());
    // Remember the last automatic region while adjusting a fixed offset.
    // Explicit system selection still resets it. Cancel stale drag commits on external changes.
    clearTimeout(timer.current);
    dragging.current = false;
    pendingMinutes.current = null;
    if (ctx.mode !== "fixed") setRegion(ctx.mode === "iana" ? ctx.timeZone : SYSTEM_TIMEZONE);
    setPreviewMinutes(null);
  }, [preference]);
  React.useEffect(() => () => clearTimeout(timer.current), []);

  const shownOffset = previewMinutes ?? sliderMinutes;
  const effectiveOffset = previewMinutes ?? context.offsetMinutes ?? tzOffsetMinutes;
  const examples = React.useMemo(
    () => getOffsetRegionExamples(shownOffset, new Date(), exampleLocale),
    [shownOffset, exampleLocale],
  );
  const hasMoreRegions = Boolean(examples.additional);
  const hasExamples = Boolean(examples.examples.length);
  const regionText = hasExamples ? examples.examples.map((entry) => entry.label).join(" · ") : t("customOffset");
  const offsetText = t("effective", { offset: formatUtcOffset(effectiveOffset) });
  const hintText = t(autoDst ? "autoDstHint" : "fixedHint");
  const zones = React.useMemo(() => {
    const all = getSupportedDisplayTimeZones();
    const query = search.trim().toLowerCase();
    const ordered = query
      ? all.filter((zone) => zone.toLowerCase().includes(query))
      : [...COMMON_ZONES.filter((zone) => all.includes(zone)), ...all.filter((zone) => !COMMON_ZONES.includes(zone))];
    const limited = ordered.slice(0, 120);
    // Never drop the currently selected IANA zone from the select when a
    // search query or the 120-item cap would hide it.
    if (region && region !== SYSTEM_TIMEZONE && !limited.includes(region)) {
      return [region, ...limited];
    }
    return limited;
  }, [search, region]);

  const scheduleCommit = React.useCallback((value) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      pendingMinutes.current = null;
      setAutoDst(false);
      setFailed(!setDisplayTimeZonePreference(formatFixedPreference(value)));
      setPreviewMinutes(null);
    }, 300);
  }, []);

  const finishDrag = React.useCallback(() => {
    if (!dragging.current) return;
    dragging.current = false;
    if (pendingMinutes.current !== null) scheduleCommit(pendingMinutes.current);
  }, [scheduleCommit]);

  React.useEffect(() => {
    window.addEventListener("pointerup", finishDrag);
    window.addEventListener("pointercancel", finishDrag);
    return () => {
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", finishDrag);
    };
  }, [finishDrag]);

  function onSliderChange(event) {
    const value = Number(event.target.value);
    setSliderMinutes(value);
    setPreviewMinutes(value);
    pendingMinutes.current = value;
    clearTimeout(timer.current);
    // While the pointer is held, preview only, even if movement pauses.
    // Keyboard changes retain the original 300ms debounce.
    if (!dragging.current) scheduleCommit(value);
  }

  function toggleAutoDst(checked) {
    clearTimeout(timer.current);
    dragging.current = false;
    pendingMinutes.current = null;
    setPreviewMinutes(null);
    if (checked) {
      setAutoDst(true);
      setFailed(!setDisplayTimeZonePreference(region || SYSTEM_TIMEZONE));
      const restored = getDisplayTimeZoneContext().offsetMinutes ?? getBrowserTimeZoneOffsetMinutes();
      setSliderMinutes(restored);
    } else {
      // Commit the previewed offset (not the old saved value) as a fixed offset.
      const current = shownOffset;
      setSliderMinutes(current);
      setAutoDst(false);
      setFailed(!setDisplayTimeZonePreference(formatFixedPreference(current)));
    }
  }

  function manualAdjust(deltaMinutes) {
    clearTimeout(timer.current);
    dragging.current = false;
    pendingMinutes.current = null;
    // Manual +1h / +30m buttons act on the previewed offset when one exists.
    const current = shownOffset;
    const next = Math.min(MAX_OFFSET_MINUTES, Math.max(MIN_OFFSET_MINUTES, current + deltaMinutes));
    setPreviewMinutes(null);
    setSliderMinutes(next);
    setAutoDst(false);
    setFailed(!setDisplayTimeZonePreference(formatFixedPreference(next)));
  }

  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-start gap-2">
        <label className="flex min-w-0 items-start gap-2 text-xs">
          <input type="checkbox" checked={autoDst} onChange={(event) => toggleAutoDst(event.target.checked)}
            aria-label={t("autoDst")} />
          {t("autoDst")}
        </label>
        <span className="min-h-8 min-w-0 break-words text-right text-xs leading-4 tabular-nums opacity-75" title={offsetText} aria-live="polite">{offsetText}</span>
      </div>
      <p className="min-h-8 break-words text-[11px] leading-4 opacity-70" title={hintText}>{hintText}</p>
      {/* The UTC offset slider is always visible — it is the primary control.
          Dragging previews the offset and representative regions immediately,
          then commits a fixed offset after 300ms. */}
      <div className="flex flex-col gap-1">
        <input type="range" min={MIN_OFFSET_MINUTES} max={MAX_OFFSET_MINUTES} step={OFFSET_STEP_MINUTES}
          value={shownOffset} onChange={onSliderChange} aria-label={t("slider")} aria-valuetext={formatUtcOffset(shownOffset)}
          onPointerDown={() => { dragging.current = true; clearTimeout(timer.current); }}
          onPointerUp={finishDrag} onPointerCancel={finishDrag} onBlur={finishDrag}
          className="w-full tt-focus-ring" />
        {/* A fixed two-line slot keeps the thumb and every adjacent row in
            place while a longer or shorter country name is previewed. */}
        <div className="grid h-8 grid-cols-[5.5rem_minmax(0,1fr)] items-start gap-x-2 text-xs leading-4">
          <strong className="whitespace-nowrap tabular-nums">{formatUtcOffset(shownOffset)}</strong>
          <div className="flex min-w-0 items-start gap-1">
            <span className="min-w-0 flex-1 line-clamp-2 opacity-75" title={regionText}>{regionText}</span>
            {hasMoreRegions && <span className="shrink-0 whitespace-nowrap opacity-70">{t("regionsMore", { count: examples.additional })}</span>}
          </div>
        </div>
        <p aria-hidden={!hasExamples} className={`h-8 overflow-hidden text-[10px] leading-4 line-clamp-2 opacity-60 ${hasExamples ? "" : "invisible"}`}
          title={hasExamples ? t("regionsNote") : undefined}>{t("regionsNote")}</p>
      </div>
      {autoDst && (
        <div className="flex flex-col gap-1">
          <select aria-label={t("region")} value={region}
            onChange={(event) => {
              clearTimeout(timer.current);
              dragging.current = false;
              pendingMinutes.current = null;
              setPreviewMinutes(null);
              setRegion(event.target.value);
              setFailed(!setDisplayTimeZonePreference(event.target.value));
            }}
            className="w-full min-w-0 rounded-lg border border-oai-gray-200 bg-transparent p-2 text-xs dark:border-oai-gray-700">
            <option value={SYSTEM_TIMEZONE}>
              {copy("settings.appearance.timezone.system", { zone: getSystemTimeZone() || "UTC" })}
            </option>
            {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
          </select>
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)}
            placeholder={t("search")} aria-label={t("search")}
            className="w-full min-w-0 rounded-lg border border-oai-gray-200 bg-transparent p-1.5 text-xs dark:border-oai-gray-700" />
        </div>
      )}
      <div className="flex min-w-0 flex-col gap-1 text-xs">
        <span className="opacity-70">{t("manualAdjust")}</span>
        <div className="grid min-w-0 grid-cols-4 gap-1" role="group" aria-label={t("manualAdjust")}>
        <button type="button" onClick={() => manualAdjust(-60)} className="tt-focus-ring min-h-8 min-w-0 break-words rounded border px-1 py-1">{t("minus1h")}</button>
        <button type="button" onClick={() => manualAdjust(-30)} className="tt-focus-ring min-h-8 min-w-0 break-words rounded border px-1 py-1">{t("minus30m")}</button>
        <button type="button" onClick={() => manualAdjust(30)} className="tt-focus-ring min-h-8 min-w-0 break-words rounded border px-1 py-1">{t("plus30m")}</button>
        <button type="button" onClick={() => manualAdjust(60)} className="tt-focus-ring min-h-8 min-w-0 break-words rounded border px-1 py-1">{t("plus1h")}</button>
        </div>
      </div>
      {failed && <span role="alert" className="text-xs">{copy("settings.appearance.timezone.failed")}</span>}
    </div>
  );
}
