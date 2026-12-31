import React, { createContext, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CURRENCY_USD, EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY, getCurrencySymbol, getInitialCurrency, getInitialExchangeRates, getRateFor,
  isValidRate, normalizeCurrency, persistCurrency, persistExchangeRates,
} from "../../lib/currency";
import {
  fetchUsdRates, rateRefreshDue, canRefreshRates, EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY,
} from "../../lib/exchange-rate";
import { safeGetItem, safeSetItem } from "../../lib/safe-browser";
import { isNativeEmbed, setNativeSetting } from "../../lib/native-bridge.js";

export const CurrencyContext = createContext(null);
const ratesChanged = "tokentracker:exchange-rates-changed";

function compareRates(candidate, current, now = Date.now()) {
  if (candidate.source !== current.source) return candidate.source === "fetched" ? 1 : -1;
  // A local clock correction can leave a cached fetch time in the future.
  // Such timestamps cannot resolve a tie between provider publications.
  const fetchTime = (value) => Number.isFinite(value) && value > 0 && now >= value ? value : 0;
  return (candidate.sourceUpdatedAt ?? 0) - (current.sourceUpdatedAt ?? 0)
    || fetchTime(candidate.fetchedAt) - fetchTime(current.fetchedAt);
}

// Without Web Locks the storage check and write are best effort across tabs.
async function withRateLock(update) {
  if (!navigator.locks?.request) return update();
  let entered = false;
  try {
    return await navigator.locks.request(EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY, () => {
      entered = true;
      return update();
    });
  } catch (error) {
    if (entered) throw error;
    return update();
  }
}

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

  const syncRates = useCallback(() => {
    const at = Date.now();
    const storedAttempt = lastRateAttempt();
    if (storedAttempt && storedAttempt <= at && (attemptRef.current > at || storedAttempt > attemptRef.current)) {
      attemptRef.current = storedAttempt;
      setLastAttempt(storedAttempt);
    }
    const stored = getInitialExchangeRates();
    if (compareRates(stored, snapshotRef.current, at) > 0) {
      snapshotRef.current = stored;
      setSnapshot(stored);
      setRefreshFailed(false);
    }
    setNow(at);
    return at;
  }, []);

  const refreshRates = useCallback(async () => {
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    setRefreshing(true);
    let claimedSnapshot;
    try {
      const claimed = await withRateLock(() => {
        const at = syncRates();
        if (!canRefreshRates(attemptRef.current, at)) return false;
        claimedSnapshot = snapshotRef.current;
        attemptRef.current = at;
        setLastAttempt(at);
        safeSetItem(EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY, String(at));
        window.dispatchEvent(new Event(ratesChanged));
        return true;
      });
      if (!claimed) return;
      setRefreshFailed(false);
      const result = await fetchUsdRates();
      await withRateLock(() => {
        const at = syncRates();
        const next = { ...result, source: "fetched" };
        const order = compareRates(next, snapshotRef.current, at);
        if (order <= 0) {
          // A newer response from another window already succeeded; an obsolete
          // in-flight result need not raise a misleading failure notice.
          setRefreshFailed(order < 0 && compareRates(snapshotRef.current, claimedSnapshot, at) <= 0);
          return;
        }
        snapshotRef.current = next;
        setSnapshot(next);
        persistExchangeRates(next);
        window.dispatchEvent(new Event(ratesChanged));
      });
    } catch {
      // Keep the last conversion (or labelled bundled fallback) when offline.
      setRefreshFailed(true);
    } finally {
      setRefreshing(false);
      fetchingRef.current = false;
      setNow(Date.now());
    }
  }, [syncRates]);

  const setCurrency = useCallback((value) => {
    const next = normalizeCurrency(value);
    setCurrencyState(next);
    persistCurrency(next);
    pushNative(next, getRateFor(rates, next), getCurrencySymbol(next));
  }, [rates]);

  // Re-evaluate on provider update boundary (at most one minute late), tab /
  // window focus, network recovery, currency changes, and mount.
  useEffect(() => {
    const onStorage = ({ key }) => {
      if (key === EXCHANGE_RATE_SNAPSHOT_STORAGE_KEY || key === EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY) syncRates();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(ratesChanged, syncRates);
    const interval = setInterval(syncRates, 60000);
    window.addEventListener("focus", syncRates);
    window.addEventListener("online", syncRates);
    document.addEventListener("visibilitychange", syncRates);
    return () => {
      clearInterval(interval);
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(ratesChanged, syncRates);
      window.removeEventListener("focus", syncRates);
      window.removeEventListener("online", syncRates);
      document.removeEventListener("visibilitychange", syncRates);
    };
  }, [syncRates]);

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
