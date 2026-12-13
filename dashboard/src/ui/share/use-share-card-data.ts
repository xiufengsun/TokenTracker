import { useMemo } from "react";
import { buildShareCardData, type ShareCardData } from "./build-share-card-data";

type ShareInput = Omit<Parameters<typeof buildShareCardData>[0], "rank" | "capturedAt">;

export function useShareCardData({
  handle, startDate, activeDays, summary, topModels, period, periodFrom, periodTo,
  heatmap, currency, exchangeRate, costLabel, trendRows, today,
}: ShareInput): ShareCardData {
  return useMemo(
    () => buildShareCardData({
      handle, startDate, activeDays, summary, topModels, rank: null,
      period, periodFrom, periodTo, heatmap, currency, exchangeRate, costLabel, trendRows, today,
    }),
    [handle, startDate, activeDays, summary, topModels, period, periodFrom,
      periodTo, heatmap, currency, exchangeRate, costLabel, trendRows, today],
  );
}
