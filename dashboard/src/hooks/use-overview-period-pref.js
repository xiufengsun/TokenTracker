import { useCallback, useEffect, useState } from "react";
import {
  OVERVIEW_PERIOD_CHANGED_EVENT,
  OVERVIEW_PERIOD_STORAGE_KEY,
  isOverviewPeriod,
  normalizeOverviewPeriod,
  persistOverviewPeriod,
  readOverviewPeriod,
} from "../lib/overview-period-pref.js";

export function useOverviewPeriodPref() {
  const [period, setPeriod] = useState(readOverviewPeriod);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;

    const handleStorage = (event) => {
      if (event.key !== null && event.key !== OVERVIEW_PERIOD_STORAGE_KEY) return;
      setPeriod(normalizeOverviewPeriod(event.newValue));
    };

    const handleChange = (event) => {
      const next = event?.detail;
      setPeriod(isOverviewPeriod(next) ? next : readOverviewPeriod());
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, handleChange);
    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener(OVERVIEW_PERIOD_CHANGED_EVENT, handleChange);
    };
  }, []);

  const setOverviewPeriod = useCallback((value) => {
    if (!isOverviewPeriod(value)) return;
    setPeriod(persistOverviewPeriod(value));
  }, []);

  return { period, setOverviewPeriod };
}
