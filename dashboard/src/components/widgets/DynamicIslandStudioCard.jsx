import React, { useState } from "react";
import {
  Battery,
  ChevronDown,
  ChevronUp,
  LayoutGrid,
  List,
  Pin,
  PinOff,
  Radar,
  Settings,
  Volume2,
  Wifi,
} from "lucide-react";
import { copy } from "../../lib/copy";
import { cn } from "../../lib/cn";
import { useNativeSettings } from "../../hooks/use-native-settings.js";
import { Select } from "../../ui/components";
import { CleanSlider } from "../../ui/components/CleanSlider.jsx";
import { SegmentedControl, ToggleSwitch } from "../settings/Controls.jsx";

const PREVIEW_RING_TILES = [
  { id: "codex", name: "Codex", kind: "concentric", primaryPct: 84, secondaryPct: 76, primaryLabel: "5h", secondaryLabel: "7d" },
  { id: "antigravity", name: "Antigravity", kind: "dualPool", leftPct: 58, rightPct: 64, leftLabel: "Gemini", rightLabel: "Claude" },
  { id: "claude", name: "Claude", kind: "concentric", primaryPct: 18, secondaryPct: 62, primaryLabel: "5h", secondaryLabel: "7d" },
  { id: "kimi", name: "Kimi", kind: "concentric", primaryPct: 42, secondaryPct: 56, primaryLabel: "5h", secondaryLabel: "7d" },
  { id: "cursor", name: "Cursor", kind: "single", pct: 74, label: "30d" },
  { id: "deepseek", name: "DeepSeek", kind: "balance", amount: "68.40", currency: "CNY" },
];

function ringStrokeClass(remainingPct) {
  if (remainingPct <= 20) return "stroke-rose-500";
  if (remainingPct <= 45) return "stroke-amber-400";
  return "stroke-emerald-400";
}

function dotBgClass(remainingPct) {
  if (remainingPct <= 20) return "bg-rose-500";
  if (remainingPct <= 45) return "bg-amber-400";
  return "bg-emerald-400";
}

function playWebPreviewChime(preset, volume) {
  if (typeof window === "undefined") return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  try {
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const freqMap = { glass: 880, hero: 660, ping: 1046, purr: 440, submarine: 523 };
    osc.type = "sine";
    osc.frequency.setValueAtTime(freqMap[preset] || 880, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime((freqMap[preset] || 880) * 1.25, ctx.currentTime + 0.14);
    const v = Math.max(0.02, Math.min(0.35, Number(volume || 0.7) * 0.25));
    gain.gain.setValueAtTime(v, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.3);
  } catch {
    // Ignore browser autoplay restrictions.
  }
}

function ConcentricRingSvg({ outerPct, innerPct, centerText }) {
  const outerR = 20;
  const innerR = 13.5;
  const outerC = 2 * Math.PI * outerR;
  const innerC = 2 * Math.PI * innerR;
  return (
    <svg viewBox="0 0 48 48" className="h-11 w-11" aria-hidden="true">
      <circle cx="24" cy="24" r={outerR} fill="none" strokeWidth="3.8" className="stroke-white/15" />
      <circle
        cx="24"
        cy="24"
        r={outerR}
        fill="none"
        strokeWidth="3.8"
        strokeLinecap="round"
        strokeDasharray={outerC}
        strokeDashoffset={outerC * (1 - outerPct / 100)}
        transform="rotate(-90 24 24)"
        className={ringStrokeClass(outerPct)}
      />
      <circle cx="24" cy="24" r={innerR} fill="none" strokeWidth="3" className="stroke-white/10" />
      <circle
        cx="24"
        cy="24"
        r={innerR}
        fill="none"
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={innerC}
        strokeDashoffset={innerC * (1 - innerPct / 100)}
        transform="rotate(-90 24 24)"
        className={ringStrokeClass(innerPct)}
      />
      <text
        x="24"
        y="27"
        textAnchor="middle"
        className="fill-white text-[10px] font-semibold"
      >
        {centerText}
      </text>
    </svg>
  );
}

function MiniRingSvg({ pct, label }) {
  const r = 14.5;
  const c = 2 * Math.PI * r;
  return (
    <div className="flex flex-col items-center gap-1">
      <svg viewBox="0 0 38 38" className="h-9 w-9" aria-hidden="true">
        <circle cx="19" cy="19" r={r} fill="none" strokeWidth="3.2" className="stroke-white/15" />
        <circle
          cx="19"
          cy="19"
          r={r}
          fill="none"
          strokeWidth="3.2"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct / 100)}
          transform="rotate(-90 19 19)"
          className={ringStrokeClass(pct)}
        />
        <text x="19" y="22" textAnchor="middle" className="fill-white text-[9px] font-semibold">
          {`${pct}%`}
        </text>
      </svg>
      <span className="text-[9px] text-white/60">{label}</span>
    </div>
  );
}

function PreviewRingTileContent({ tile }) {
  if (tile.kind === "concentric") {
    return (
      <div className="flex flex-col items-center gap-1">
        <ConcentricRingSvg
          outerPct={tile.secondaryPct}
          innerPct={tile.primaryPct}
          centerText={`${tile.primaryPct}%`}
        />
        <div className="flex items-center gap-2 text-[9px] text-white/65">
          <span className="inline-flex items-center gap-1">
            <span className={cn("h-1.5 w-1.5 rounded-full", dotBgClass(tile.primaryPct))} />
            <span>{tile.primaryLabel}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className={cn("h-1.5 w-1.5 rounded-full", dotBgClass(tile.secondaryPct))} />
            <span>{tile.secondaryLabel}</span>
          </span>
        </div>
      </div>
    );
  }
  if (tile.kind === "dualPool") {
    return (
      <div className="flex items-center justify-center gap-2">
        <MiniRingSvg pct={tile.leftPct} label={tile.leftLabel} />
        <MiniRingSvg pct={tile.rightPct} label={tile.rightLabel} />
      </div>
    );
  }
  if (tile.kind === "single") {
    return (
      <div className="flex flex-col items-center gap-1">
        <MiniRingSvg pct={tile.pct} label={tile.label} />
      </div>
    );
  }
  return (
    <div className="flex flex-1 flex-col items-center justify-center py-2">
      <span className="text-base font-semibold tabular-nums text-white">
        {tile.amount}
      </span>
      <span className="text-[9px] text-white/60">{tile.currency}</span>
    </div>
  );
}

function IslandToggleRow({ label, hint, checked, onChange }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3.5">
      <div className="min-w-0">
        <p className="text-sm font-medium text-oai-black dark:text-white">{label}</p>
        {hint ? (
          <p className="mt-0.5 text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">{hint}</p>
        ) : null}
      </div>
      <ToggleSwitch checked={checked} onChange={onChange} ariaLabel={label} />
    </div>
  );
}

export function DynamicIslandStudioCard() {
  const { available, settings, setSetting, runAction } = useNativeSettings();

  const [previewExpanded, setPreviewExpanded] = useState(true);
  const [previewPinned, setPreviewPinned] = useState(true);
  const [localMaterial, setLocalMaterial] = useState("liquid_glass");
  const [localGlassDegree, setLocalGlassDegree] = useState(0.45);
  const [localScreenFollow, setLocalScreenFollow] = useState("mouse_pointer");
  const [localFloatingCapsule, setLocalFloatingCapsule] = useState(true);
  const [localLimitsStyle, setLocalLimitsStyle] = useState("ring_grid");
  const [localShortcuts, setLocalShortcuts] = useState(true);
  const [localRadar, setLocalRadar] = useState(true);
  const [localSoundEnabled, setLocalSoundEnabled] = useState(true);
  const [localSoundPreset, setLocalSoundPreset] = useState("glass");
  const [localSoundVolume, setLocalSoundVolume] = useState(0.7);

  const islandEnabled = available ? Boolean(settings?.dynamicIslandEnabled) : true;
  const material = available ? (settings?.dynamicIslandMaterial || "liquid_glass") : localMaterial;
  const glassDegree = available ? Number(settings?.dynamicIslandGlassDegree ?? 0.45) : localGlassDegree;
  const screenFollow = available ? (settings?.dynamicIslandScreenFollow || "mouse_pointer") : localScreenFollow;
  const floatingCapsule = available ? settings?.dynamicIslandFloatingCapsule !== false : localFloatingCapsule;
  const limitsStyle = available ? (settings?.dynamicIslandLimitsStyle || "ring_grid") : localLimitsStyle;
  const shortcutsEnabled = available ? settings?.dynamicIslandShortcutsEnabled !== false : localShortcuts;
  const resetRadarEnabled = available ? settings?.resetRadarEnabled !== false : localRadar;
  const alertSoundEnabled = available ? settings?.alertSoundEnabled !== false : localSoundEnabled;
  const alertSoundPreset = available ? (settings?.alertSoundPreset || "glass") : localSoundPreset;
  const alertSoundVolume = available ? Number(settings?.alertSoundVolume ?? 0.7) : localSoundVolume;

  const updatePref = (key, value, localSetter) => {
    localSetter(value);
    if (available) setSetting(key, value);
  };

  const handlePreviewSound = () => {
    if (available) {
      runAction("previewAlertSound");
    } else {
      playWebPreviewChime(alertSoundPreset, alertSoundVolume);
    }
  };

  const usesGlass = material === "liquid_glass";
  const apronPercent = Math.round((1 - glassDegree) * 100);

  return (
    <article className="rounded-xl border border-oai-gray-200 bg-white p-5 transition-colors duration-200 dark:border-oai-gray-800 dark:bg-oai-gray-900 sm:p-6">
      {/* Integrated card header — eliminates double-stacked H1/H2 above the card */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold tracking-tight text-oai-black dark:text-white">
          {copy("widgets.island.section.title")}
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setPreviewExpanded((v) => !v)}
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-oai-gray-200 bg-white px-2.5 text-xs font-medium text-oai-gray-700 transition-colors hover:bg-oai-gray-50 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 dark:bg-oai-gray-950 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800 dark:hover:text-white"
          >
            {previewExpanded ? <ChevronUp className="h-3.5 w-3.5" aria-hidden /> : <ChevronDown className="h-3.5 w-3.5" aria-hidden />}
            <span>{previewExpanded ? copy("island.control.collapse") : copy("island.control.expand")}</span>
          </button>
          <button
            type="button"
            onClick={() =>
              updatePref(
                "dynamicIslandLimitsStyle",
                limitsStyle === "ring_grid" ? "bars" : "ring_grid",
                setLocalLimitsStyle,
              )
            }
            className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-oai-gray-200 bg-white px-2.5 text-xs font-medium text-oai-gray-700 transition-colors hover:bg-oai-gray-50 hover:text-oai-black focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 dark:bg-oai-gray-950 dark:text-oai-gray-300 dark:hover:bg-oai-gray-800 dark:hover:text-white"
          >
            {limitsStyle === "ring_grid" ? <List className="h-3.5 w-3.5" aria-hidden /> : <LayoutGrid className="h-3.5 w-3.5" aria-hidden />}
            <span>{copy("island.control.toggle_layout")}</span>
          </button>
        </div>
      </div>

      {/* Clean authentic macOS screen-top stage (zero radial glow blobs) */}
      <div className="relative overflow-hidden rounded-xl border border-oai-gray-200/80 bg-gradient-to-b from-zinc-800 via-zinc-900 to-neutral-950 px-4 pb-6 pt-0 dark:border-oai-gray-800">
        {/* Subtle macOS top menu-bar context flanking the notch */}
        <div
          className="pointer-events-none absolute inset-x-0 top-0 flex h-7 items-center justify-between border-b border-white/[0.08] bg-black/30 px-4 text-[10px] font-medium text-white/50"
          aria-hidden="true"
        >
          <div className="hidden items-center gap-2.5 sm:flex">
            <span className="h-2 w-2 rounded-full bg-white/45" />
            <span>{"TokenTracker"}</span>
          </div>
          <div className="ml-auto hidden items-center gap-2.5 sm:flex">
            <Wifi className="h-3 w-3" />
            <Battery className="h-3.5 w-3.5" />
            <span className="tabular-nums">{"9:41"}</span>
          </div>
        </div>

        {/* Top-flush Dynamic Island shell */}
        <div className="relative z-10 mx-auto flex min-h-[112px] flex-col items-center">
          <div
            className={cn(
              "relative overflow-hidden transition-all duration-200",
              previewExpanded
                ? "w-full max-w-[492px] rounded-b-[20px] border-x border-b border-white/15"
                : "w-60 rounded-b-[14px] bg-black",
              previewExpanded && usesGlass ? "backdrop-blur-2xl bg-black/40" : "bg-black",
            )}
          >
            {/* Top-black quintic apron fading into Liquid Glass */}
            {previewExpanded && usesGlass ? (
              <div
                className="pointer-events-none absolute inset-0"
                style={{
                  background: `linear-gradient(to bottom, black 0%, black ${apronPercent}%, transparent ${Math.min(100, apronPercent + 34)}%)`,
                }}
                aria-hidden="true"
              />
            ) : null}

            <div className="relative z-10 text-white">
              {!previewExpanded ? (
                <button
                  type="button"
                  onClick={() => setPreviewExpanded(true)}
                  className="flex h-7 w-full items-center justify-between px-4 text-[11px] font-semibold tabular-nums text-white/95"
                >
                  <span>{"42.7M"}</span>
                  <span className="h-2.5 w-11 rounded-full bg-white/10" aria-hidden="true" />
                  <span>{"$35.44"}</span>
                </button>
              ) : (
                <div className="p-3.5">
                  {/* Island Header */}
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-semibold tracking-tight text-white/95">
                        {copy("shared.app_name")}
                      </span>
                      <span className="text-[11px] text-white/50">
                        {copy("island.preview.live_badge")}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() =>
                          updatePref(
                            "dynamicIslandLimitsStyle",
                            limitsStyle === "ring_grid" ? "bars" : "ring_grid",
                            setLocalLimitsStyle,
                          )
                        }
                        title={copy("island.control.toggle_layout")}
                        aria-label={copy("island.control.toggle_layout")}
                        className="flex h-6 w-6 items-center justify-center rounded-full border border-white/15 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
                      >
                        {limitsStyle === "ring_grid" ? (
                          <List className="h-3 w-3" aria-hidden />
                        ) : (
                          <LayoutGrid className="h-3 w-3" aria-hidden />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewPinned((v) => !v)}
                        title={copy("island.control.pin")}
                        aria-label={copy("island.control.pin")}
                        className={cn(
                          "flex h-6 w-6 items-center justify-center rounded-full border transition-colors",
                          previewPinned
                            ? "border-white/50 bg-white text-black"
                            : "border-white/15 bg-white/10 text-white/80 hover:bg-white/20 hover:text-white",
                        )}
                      >
                        {previewPinned ? <Pin className="h-3 w-3" aria-hidden /> : <PinOff className="h-3 w-3" aria-hidden />}
                      </button>
                      <button
                        type="button"
                        onClick={() => setPreviewExpanded(false)}
                        title={copy("island.control.collapse")}
                        aria-label={copy("island.control.collapse")}
                        className="flex h-6 w-6 items-center justify-center rounded-full border border-white/15 bg-white/10 text-white/80 transition-colors hover:bg-white/20 hover:text-white"
                      >
                        <ChevronUp className="h-3 w-3" aria-hidden />
                      </button>
                      <span className="flex h-6 w-6 items-center justify-center rounded-full border border-white/10 bg-white/[0.06] text-white/55">
                        <Settings className="h-3 w-3" aria-hidden />
                      </span>
                    </div>
                  </div>

                  {/* Reset Radar Banner inside Island */}
                  {resetRadarEnabled ? (
                    <div className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-emerald-400/20 bg-emerald-500/10 px-2.5 py-1.5 text-[11px]">
                      <div className="flex min-w-0 items-center gap-2">
                        <Radar className="h-3.5 w-3.5 shrink-0 text-emerald-400" aria-hidden />
                        <span className="truncate font-medium text-white/95">
                          {copy("island.preview.radar_banner")}
                        </span>
                      </div>
                      <span className="shrink-0 rounded-full bg-emerald-400/15 px-2 py-0.5 text-[10px] font-medium text-emerald-300">
                        {copy("radar.stage.confirmed")}
                      </span>
                    </div>
                  ) : null}

                  {/* 2x3 Concentric Ring Grid vs Detailed Bars */}
                  {limitsStyle === "ring_grid" ? (
                    <div className="grid grid-cols-3 gap-2">
                      {PREVIEW_RING_TILES.map((tile) => (
                        <div
                          key={tile.id}
                          className="flex flex-col justify-between rounded-xl border border-white/[0.08] bg-white/[0.06] p-2.5"
                        >
                          <span className="mb-1.5 text-[10px] font-medium text-white/85">
                            {tile.name}
                          </span>
                          <PreviewRingTileContent tile={tile} />
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.05] p-3">
                      {PREVIEW_RING_TILES.slice(0, 4).map((tile) => {
                        const pct = tile.primaryPct ?? tile.leftPct ?? tile.pct ?? 60;
                        return (
                          <div key={tile.id} className="space-y-1">
                            <div className="flex items-center justify-between text-[11px]">
                              <span className="font-medium text-white/90">{tile.name}</span>
                              <span className="tabular-nums text-white/70">{`${pct}%`}</span>
                            </div>
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
                              <div
                                className={cn("h-full rounded-full", dotBgClass(pct))}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Floating Usage Capsule when collapsed */}
          {!previewExpanded && floatingCapsule ? (
            <button
              type="button"
              onClick={() => setPreviewExpanded(true)}
              className={cn(
                "mt-2.5 inline-flex h-7 items-center gap-2 rounded-full border border-white/15 px-3 text-[11px] font-medium tabular-nums text-white/95 transition-colors hover:border-white/30",
                usesGlass ? "bg-black/45 backdrop-blur-xl hover:bg-black/60" : "bg-black/90 hover:bg-black",
              )}
            >
              <span className="h-2 w-2 rounded-full bg-emerald-400" aria-hidden="true" />
              <span>{"Codex 5h 84% · 7d 76%"}</span>
            </button>
          ) : null}
        </div>
      </div>

      {/* Flat hairline-divided settings (zero nested boxes) */}
      <div className="mt-5 divide-y divide-oai-gray-100 border-t border-oai-gray-100 dark:divide-oai-gray-800 dark:border-oai-gray-800">
        {available ? (
          <IslandToggleRow
            label={copy("island.settings.enable")}
            hint={copy("island.settings.enable_hint")}
            checked={islandEnabled}
            onChange={() => setSetting("dynamicIslandEnabled", !islandEnabled)}
          />
        ) : null}

        {/* Surface Material + inline Liquid Glass depth */}
        <div className="py-3.5">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <p className="text-sm font-medium text-oai-black dark:text-white">
                {copy("island.settings.material")}
              </p>
              <p className="mt-0.5 text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                {copy("island.settings.material_hint")}
              </p>
            </div>
            <div className="shrink-0">
              <SegmentedControl
                value={material}
                ariaLabel={copy("island.settings.material")}
                onChange={(next) => updatePref("dynamicIslandMaterial", next, setLocalMaterial)}
                options={[
                  { value: "liquid_glass", label: copy("island.settings.material.liquid_glass") },
                  { value: "classic_solid", label: copy("island.settings.material.classic_solid") },
                ]}
              />
            </div>
          </div>

          {usesGlass ? (
            <div className="mt-3.5 flex items-center gap-4">
              <span className="shrink-0 text-xs font-medium text-oai-gray-600 dark:text-oai-gray-400">
                {copy("island.settings.glass_degree")}
              </span>
              <CleanSlider
                min={0.2}
                max={0.8}
                step={0.05}
                value={glassDegree}
                ariaLabel={copy("island.settings.glass_degree")}
                onChange={(val) =>
                  updatePref("dynamicIslandGlassDegree", val, setLocalGlassDegree)
                }
              />
              <span className="w-10 shrink-0 text-right text-xs font-semibold tabular-nums text-oai-black dark:text-white">
                {`${Math.round(glassDegree * 100)}%`}
              </span>
            </div>
          ) : null}
        </div>

        {/* Multi-screen follow */}
        <div className="flex flex-col gap-2.5 py-3.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="text-sm font-medium text-oai-black dark:text-white">
              {copy("island.settings.screen_follow")}
            </p>
            <p className="mt-0.5 text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
              {copy("island.settings.screen_follow_hint")}
            </p>
          </div>
          <Select
            value={screenFollow}
            ariaLabel={copy("island.settings.screen_follow")}
            onValueChange={(next) => updatePref("dynamicIslandScreenFollow", next, setLocalScreenFollow)}
            options={[
              { value: "mouse_pointer", label: copy("island.settings.screen_follow.mouse_pointer") },
              { value: "active_window", label: copy("island.settings.screen_follow.active_window") },
              { value: "hardware_notch", label: copy("island.settings.screen_follow.hardware_notch") },
            ]}
            className="shrink-0 px-3 py-2 text-sm font-medium"
          />
        </div>

        <IslandToggleRow
          label={copy("island.settings.floating_capsule")}
          hint={copy("island.settings.floating_capsule_hint")}
          checked={floatingCapsule}
          onChange={() =>
            updatePref("dynamicIslandFloatingCapsule", !floatingCapsule, setLocalFloatingCapsule)
          }
        />

        <IslandToggleRow
          label={copy("island.settings.shortcuts")}
          hint={copy("island.settings.shortcuts_hint")}
          checked={shortcutsEnabled}
          onChange={() =>
            updatePref("dynamicIslandShortcutsEnabled", !shortcutsEnabled, setLocalShortcuts)
          }
        />

        <IslandToggleRow
          label={copy("island.settings.reset_radar")}
          hint={copy("island.settings.reset_radar_hint")}
          checked={resetRadarEnabled}
          onChange={() => updatePref("resetRadarEnabled", !resetRadarEnabled, setLocalRadar)}
        />

        {/* Alert Sounds — flat inline controls */}
        <div className="py-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-oai-black dark:text-white">
                {copy("island.settings.alert_sound")}
              </p>
              <p className="mt-0.5 text-pretty text-xs leading-relaxed text-oai-gray-500 dark:text-oai-gray-400">
                {copy("island.settings.alert_sound_hint")}
              </p>
            </div>
            <ToggleSwitch
              checked={alertSoundEnabled}
              onChange={() =>
                updatePref("alertSoundEnabled", !alertSoundEnabled, setLocalSoundEnabled)
              }
              ariaLabel={copy("island.settings.alert_sound")}
            />
          </div>

          {alertSoundEnabled ? (
            <div className="mt-3 flex flex-wrap items-center gap-3">
              <Select
                value={alertSoundPreset}
                ariaLabel={copy("island.settings.sound_preset")}
                onValueChange={(next) => updatePref("alertSoundPreset", next, setLocalSoundPreset)}
                options={[
                  { value: "glass", label: copy("island.settings.sound.glass") },
                  { value: "hero", label: copy("island.settings.sound.hero") },
                  { value: "ping", label: copy("island.settings.sound.ping") },
                  { value: "purr", label: copy("island.settings.sound.purr") },
                  { value: "submarine", label: copy("island.settings.sound.submarine") },
                ]}
                className="px-2.5 py-1.5 text-xs font-medium"
              />
              <div className="flex min-w-[140px] flex-1 items-center gap-3">
                <CleanSlider
                  min={0.1}
                  max={1.0}
                  step={0.05}
                  value={alertSoundVolume}
                  ariaLabel={copy("island.settings.alert_sound")}
                  onChange={(val) => updatePref("alertSoundVolume", val, setLocalSoundVolume)}
                />
                <span className="w-10 shrink-0 text-right text-xs font-medium tabular-nums text-oai-gray-600 dark:text-oai-gray-400">
                  {`${Math.round(alertSoundVolume * 100)}%`}
                </span>
              </div>
              <button
                type="button"
                onClick={handlePreviewSound}
                className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-oai-gray-200 bg-white px-3 text-xs font-medium text-oai-black transition-colors hover:bg-oai-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-oai-brand-500 dark:border-oai-gray-800 dark:bg-oai-gray-950 dark:text-white dark:hover:bg-oai-gray-800"
              >
                <Volume2 className="h-3.5 w-3.5" aria-hidden />
                <span>{copy("island.settings.sound_preview")}</span>
              </button>
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}
