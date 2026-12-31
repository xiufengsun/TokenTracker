import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CURRENCY_USD, getCurrencySymbol, getInitialCurrency, getInitialExchangeRates, getRateFor,
  isValidRate, normalizeCurrency, persistCurrency, persistExchangeRates,
} from "../../lib/currency";
import {
  fetchUsdRates, rateRefreshDue, canRefreshRates, EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY,
} from "../../lib/exchange-rate";
import { safeGetItem, safeSetItem } from "../../lib/safe-browser";
import { isNativeEmbed, setNativeSetting } from "../../lib/native-bridge.js";

export const CurrencyContext = createContext(null);

function pushNative(currency, rate, symbol) {
  if (!isNativeEmbed()) return;
  setNativeSetting("currency", currency);
  setNativeSetting("currencySymbol", symbol);
  if (isValidRate(rate)) setNativeSetting("exchangeRate", rate);
}

function lastRateAttempt() {
  const value = Number(safeGetItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY));
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function CurrencyProvider({ children }) {
  const [currency, setCurrencyState] = useState(getInitialCurrency);
  const [snapshot, setSnapshot] = useState(getInitialExchangeRates);
  const { rates, source: rateSource, fetchedAt: rateFetchedAt, sourceUpdatedAt, nextUpdateAt } = snapshot;
  const [now, setNow] = useState(Date.now);
  const [lastAttempt, setLastAttempt] = useState(lastRateAttempt);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const fetchingRef = useRef(false);
  const attemptRef = useRef(lastAttempt);
  const snapshotRef = useRef(snapshot);

  const refreshRates = useCallback(async () => {
    const at = Date.now();
    // Persist attempts including failures; StrictMode, a remount or a repeated
    // manual tap cannot hammer the open endpoint.
    const storedAttempt = lastRateAttempt();
    if (fetchingRef.current || !canRefreshRates(attemptRef.current, at) || !canRefreshRates(storedAttempt, at)) return;
    fetchingRef.current = true;
    attemptRef.current = at;
    setLastAttempt(at);
    setNow(at);
    safeSetItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, String(at));
    setRefreshing(true);
    setRefreshFailed(false);
    try {
      const result = await fetchUsdRates();
      const current = snapshotRef.current;
      // An old or undated response cannot overwrite a verified publication.
      if (current.sourceUpdatedAt && (!result.sourceUpdatedAt || result.sourceUpdatedAt < current.sourceUpdatedAt)) {
        throw new Error("exchange rate publication regressed");
      }
      const next = { ...result, source: "fetched", sourceUpdatedAt: result.sourceUpdatedAt ?? null, nextUpdateAt: result.nextUpdateAt ?? null };
      snapshotRef.current = next;
      setSnapshot(next);
      persistExchangeRates(next);
    } catch {
      // Keep the last conversion (or labelled bundled fallback) when offline.
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
      fetchingRef.current = false;
      setNow(Date.now());
    }
  }, []);

  const setCurrency = useCallback((value) => {
    const next = normalizeCurrency(value);
    setCurrencyState(next);
    persistCurrency(next);
    pushNative(next, getRateFor(rates, next), getCurrencySymbol(next));
  }, [rates]);

  // Re-evaluate on provider update boundary (at most one minute late), tab /
  // window focus, network recovery, currency changes, and mount.
  useEffect(() => {
    const tick = () => setNow(Date.now());
    const interval = setInterval(tick, 60000);
    window.addEventListener("focus", tick);
    window.addEventListener("online", tick);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(interval);
      window.removeEventListener("focus", tick);
      window.removeEventListener("online", tick);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);

  useEffect(() => {
    if (currency === CURRENCY_USD) return;
    if (rateSource === "fetched" && isValidRate(rates[currency]) && !rateRefreshDue(sourceUpdatedAt, nextUpdateAt, now)) return;
    if (canRefreshRates(lastAttempt, now)) refreshRates();
  }, [currency, rates, rateSource, sourceUpdatedAt, nextUpdateAt, now, lastAttempt, refreshRates]);

  useEffect(() => {
    pushNative(currency, getRateFor(rates, currency), getCurrencySymbol(currency));
  }, [currency, rates]);

  const rate = useMemo(() => getRateFor(rates, currency), [rates, currency]);
  const symbol = useMemo(() => getCurrencySymbol(currency), [currency]);
  const selectedRateSource = rateSource === "fetched" && isValidRate(rates[currency]) ? "fetched" : "default";
  const selectedRateFetchedAt = selectedRateSource === "fetched" ? rateFetchedAt : null;
  const selectedSourceUpdatedAt = selectedRateSource === "fetched" ? sourceUpdatedAt ?? null : null;
  const freshness = selectedRateSource === "default" ? "default"
    : !selectedSourceUpdatedAt ? "unknown"
    : rateRefreshDue(selectedSourceUpdatedAt, nextUpdateAt, now) ? "stale" : "current";
  const refreshAvailable = !refreshing && canRefreshRates(lastAttempt, now);

  const value = useMemo(() => ({
    currency, rate, symbol, rates, rateSource: selectedRateSource,
    rateFetchedAt: selectedRateFetchedAt, rateSourceUpdatedAt: selectedSourceUpdatedAt,
    rateFreshness: freshness, refreshRates, refreshing, refreshFailed, refreshAvailable, setCurrency,
  }), [currency, rate, symbol, rates, selectedRateSource, selectedRateFetchedAt, selectedSourceUpdatedAt,
    freshness, refreshRates, refreshing, refreshFailed, refreshAvailable, setCurrency]);

  return <CurrencyContext.Provider value={value}>{children}</CurrencyContext.Provider>;
}
