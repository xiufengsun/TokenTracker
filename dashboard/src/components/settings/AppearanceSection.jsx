import React from "react";
import { Languages, Monitor, Moon, RefreshCw, Sun } from "lucide-react";
import { useTheme } from "../../hooks/useTheme.js";
import { useLocale } from "../../hooks/useLocale.js";
import { useCurrency } from "../../hooks/useCurrency.js";
import { useOverviewPeriodPref } from "../../hooks/use-overview-period-pref.js";
import { useTokenFormat } from "../../hooks/useTokenFormat.js";
import { DE_LOCALE, EN_LOCALE, FR_LOCALE, JA_LOCALE, KO_LOCALE, SYSTEM_LOCALE, ZH_CN_LOCALE, ZH_TW_LOCALE } from "../../lib/locale";
import { CURRENCY_USD, getSupportedCurrencies } from "../../lib/currency";
import { copy } from "../../lib/copy";
import { OVERVIEW_PERIODS } from "../../lib/overview-period-pref.js";
import { Select } from "../../ui/components";
import { SectionCard, SegmentedControl, SettingsRow, ToggleSwitch } from "./Controls.jsx";
import { useAppearance } from "../../ui/foundation/AppearanceProvider.jsx";
import { TOKEN_FORMAT_MODES, TOKEN_GROUPINGS, TOKEN_UNIT_SYSTEMS } from "../../lib/token-format.js";

function buildThemeOptions() {
  return [
    { value: "light", label: copy("settings.appearance.theme.light"), Icon: Sun },
    { value: "dark", label: copy("settings.appearance.theme.dark"), Icon: Moon },
    { value: "system", label: copy("settings.appearance.theme.system"), Icon: Monitor },
  ];
}

function buildOverviewPeriodOptions() {
  return OVERVIEW_PERIODS.map((period) => ({
    value: period,
    label: copy(`usage.period.${period}`),
  }));
}

// Language choices use autonyms so users can recognize their language even
// when the rest of the interface is in an unfamiliar language.
export function buildLanguageOptions() {
  return [
    { value: SYSTEM_LOCALE, label: copy("settings.appearance.language.system") },
    { value: EN_LOCALE, label: "English" },
    { value: ZH_CN_LOCALE, label: "简体中文" },
    { value: ZH_TW_LOCALE, label: "繁體中文" },
    { value: JA_LOCALE, label: "日本語" },
    { value: KO_LOCALE, label: "한국어" },
    { value: DE_LOCALE, label: "Deutsch" },
    { value: FR_LOCALE, label: "Français" },
  ];
}

function LanguageDropdown({ locale, setLocale }) {
  const options = buildLanguageOptions();
  return (
    <Select
      compactWidth="!w-36"
      value={locale}
      onValueChange={setLocale}
      options={options}
      ariaLabel={copy("settings.appearance.language.label")}
      className="px-2.5 py-1.5 text-xs font-medium"
      leadingIcon={
        <Languages
          className="h-3.5 w-3.5 text-oai-gray-500 dark:text-oai-gray-400"
          aria-hidden
        />
      }
    />
  );
}

function CurrencyDropdown({ currency, setCurrency }) {
  const options = getSupportedCurrencies().map((opt) => ({
    value: opt.code,
    label: copy(opt.labelKey),
  }));
  return (
    <Select
      compactWidth="!w-36"
      value={currency}
      onValueChange={setCurrency}
      options={options}
      ariaLabel={copy("settings.appearance.currency.label")}
      className="px-3 py-1.5 text-xs font-medium"
    />
  );
}

function CurrencyHint({ currency, rate, rateFreshness, rateSourceUpdatedAt, refreshRates, refreshing, refreshFailed, refreshAvailable }) {
  if (currency === CURRENCY_USD) {
    return <>{copy("settings.appearance.currency.hint")}</>;
  }
  const valid = rateSourceUpdatedAt && Number.isFinite(new Date(rateSourceUpdatedAt).getTime());
  const published = valid ? new Date(rateSourceUpdatedAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : null;
  const labels = {
    current: copy("settings.appearance.currency.daily"),
    stale: copy("settings.appearance.currency.cached_stale"),
    unknown: copy("settings.appearance.currency.cached_unknown"),
    default: copy("settings.appearance.currency.bundled"),
  };
  const stateLabel = labels[rateFreshness] || labels.default;
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid="currency-rate-hint">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium tabular-nums text-oai-gray-700 dark:text-oai-gray-300" data-testid="currency-rate-value">{`1 USD = ${rate.toFixed(4)} ${currency}`}</span>
        <span data-testid="currency-rate-freshness" className={rateFreshness === "current" ? "text-oai-gray-500 dark:text-oai-gray-400" : "text-amber-700 dark:text-amber-400"}>{stateLabel}</span>
        <button type="button" disabled={!refreshAvailable || refreshing} onClick={refreshRates} title={!refreshAvailable && !refreshing ? copy("settings.appearance.currency.cooldown") : undefined}
          className="inline-flex items-center gap-1 rounded-md border border-oai-gray-200 px-2 py-0.5 font-medium hover:bg-oai-gray-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-oai-gray-700 dark:hover:bg-oai-gray-800">
          <RefreshCw aria-hidden="true" className={refreshing ? "h-3 w-3 animate-spin motion-reduce:animate-none" : "h-3 w-3"} />
          {refreshing ? copy("settings.appearance.currency.refreshing") : copy("settings.appearance.currency.refresh")}
        </button>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 leading-5">
        {published && <span data-testid="currency-rate-publication">{copy("settings.appearance.currency.publication", { when: published })}</span>}
        {refreshFailed && <span role="status">{copy("settings.appearance.currency.refresh_failed")}</span>}
        <a href="https://www.exchangerate-api.com" target="_blank" rel="noopener noreferrer" className="underline decoration-oai-gray-300 underline-offset-2 hover:text-oai-gray-900 dark:hover:text-oai-gray-100">{copy("settings.appearance.currency.attribution")}</a>
      </div>
    </div>
  );
}

export function AppearanceSection() {
  const controls = useAppearance();
  const { theme, setTheme } = useTheme();
  const { locale, setLocale } = useLocale();
  const { currency, rate, rateFreshness, rateSourceUpdatedAt, refreshRates, refreshing, refreshFailed, refreshAvailable, setCurrency } = useCurrency();
  const {
    mode: tokenFormatMode,
    setMode: setTokenFormatMode,
    unitSystem: tokenUnitSystem,
    setUnitSystem: setTokenUnitSystem,
    grouping: tokenGrouping,
    setGrouping: setTokenGrouping,
  } = useTokenFormat();
  const { period: overviewPeriod, setOverviewPeriod } = useOverviewPeriodPref();

  return (
    <SectionCard title={copy("settings.section.appearance")}>
      <SettingsRow
        label={copy("settings.appearance.theme.label")}
        hint={copy("settings.appearance.theme.hint")}
        control={<SegmentedControl ariaLabel={copy("settings.appearance.theme.label")} options={buildThemeOptions()} value={theme} onChange={setTheme} />}
      />
      {controls && (
        <SettingsRow
          label={copy("settings.appearance.glass.label")}
          hint={copy("settings.appearance.glass.hint")}
          control={
            <ToggleSwitch
              checked={controls.appearance === "glass"}
              onChange={() => controls.setAppearance(controls.appearance === "glass" ? "classic" : "glass")}
              ariaLabel={copy("settings.appearance.glass.label")}
            />
          }
        />
      )}
      <SettingsRow
        label={copy("settings.appearance.overview_period.label")}
        hint={copy("settings.appearance.overview_period.hint")}
        control={
          <SegmentedControl
            ariaLabel={copy("settings.appearance.overview_period.label")}
            options={buildOverviewPeriodOptions()}
            value={overviewPeriod}
            onChange={setOverviewPeriod}
          />
        }
      />
      <SettingsRow
        label={copy("settings.appearance.language.label")}
        hint={copy("settings.appearance.language.hint")}
        control={<LanguageDropdown locale={locale} setLocale={setLocale} />}
      />
      <SettingsRow
        label={copy("settings.appearance.currency.label")}
        hint={
          <CurrencyHint
            currency={currency}
            rate={rate}
            rateFreshness={rateFreshness}
            rateSourceUpdatedAt={rateSourceUpdatedAt}
            refreshRates={refreshRates}
            refreshing={refreshing}
            refreshFailed={refreshFailed}
            refreshAvailable={refreshAvailable}
          />
        }
        control={<CurrencyDropdown currency={currency} setCurrency={setCurrency} />}
      />
      <SettingsRow
        label={copy("settings.appearance.token_format.label")}
        hint={copy("settings.appearance.token_format.hint")}
        control={
          <SegmentedControl
            ariaLabel={copy("settings.appearance.token_format.label")}
            options={[
              {
                value: TOKEN_FORMAT_MODES.COMPACT,
                label: copy("settings.appearance.token_format.compact"),
              },
              {
                value: TOKEN_FORMAT_MODES.FULL,
                label: copy("settings.appearance.token_format.full"),
              },
            ]}
            value={tokenFormatMode}
            onChange={setTokenFormatMode}
          />
        }
      />
      <SettingsRow
        label={copy("settings.appearance.token_unit.label")}
        hint={copy("settings.appearance.token_unit.hint")}
        control={
          <SegmentedControl
            ariaLabel={copy("settings.appearance.token_unit.label")}
            disabled={tokenFormatMode !== TOKEN_FORMAT_MODES.COMPACT}
            options={[
              {
                value: TOKEN_UNIT_SYSTEMS.ENGLISH,
                label: copy("settings.appearance.token_unit.english"),
              },
              {
                value: TOKEN_UNIT_SYSTEMS.CHINESE,
                label: copy("settings.appearance.token_unit.chinese"),
              },
            ]}
            value={tokenUnitSystem}
            onChange={setTokenUnitSystem}
          />
        }
      />
      <SettingsRow
        label={copy("settings.appearance.token_grouping.label")}
        hint={copy("settings.appearance.token_grouping.hint")}
        control={
          <SegmentedControl
            ariaLabel={copy("settings.appearance.token_grouping.label")}
            options={[
              {
                value: TOKEN_GROUPINGS.THOUSAND,
                label: copy("settings.appearance.token_grouping.thousand"),
              },
              {
                value: TOKEN_GROUPINGS.WAN,
                label: copy("settings.appearance.token_grouping.wan"),
              },
            ]}
            value={tokenGrouping}
            onChange={setTokenGrouping}
          />
        }
      />
    </SectionCard>
  );
}
