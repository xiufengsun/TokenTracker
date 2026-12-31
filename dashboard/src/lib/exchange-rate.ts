import { isValidRate, SUPPORTED_CURRENCY_CODES } from "./currency";

// ExchangeRate-API open access daily reference feed. No API key required.
// (CloudFront-fronted). Failure is graceful — callers fall back to the
// cached or bundled-default rates so an offline / blocked network never
// breaks the UI.
export const EXCHANGE_RATE_API_URL = "https://open.er-api.com/v6/latest/USD";

export const EXCHANGE_RATE_TTL_MS = 24 * 60 * 60 * 1000;
export const EXCHANGE_RATE_FETCH_TIMEOUT_MS = 5000;
export const EXCHANGE_RATE_MIN_REFRESH_MS = 60 * 60 * 1000;
export const EXCHANGE_RATE_ATTRIBUTION_URL = "https://www.exchangerate-api.com";
export const EXCHANGE_RATE_LAST_ATTEMPT_STORAGE_KEY = "tokentracker-exchange-rate-last-attempt";

export function canRefreshRates(lastAttempt: number | null, now = Date.now()): boolean {
  return !lastAttempt || !Number.isFinite(lastAttempt) || lastAttempt > now || now - lastAttempt >= EXCHANGE_RATE_MIN_REFRESH_MS;
}

export function rateRefreshDue(sourceUpdatedAt: number | null, nextUpdateAt: number | null, now = Date.now()): boolean {
  if (!sourceUpdatedAt || !Number.isFinite(sourceUpdatedAt) || sourceUpdatedAt > now) return true;
  return now >= (nextUpdateAt && nextUpdateAt > sourceUpdatedAt ? Math.min(nextUpdateAt, sourceUpdatedAt + 48 * EXCHANGE_RATE_MIN_REFRESH_MS) : sourceUpdatedAt + EXCHANGE_RATE_TTL_MS);
}

function parseProviderTimestamp(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) return null;
  const ms = value * 1000;
  return Number.isSafeInteger(ms) && ms < 8640000000000000 ? ms : null;
}

export interface FetchedRates {
  rates: Record<string, number>;
  fetchedAt: number;
  sourceUpdatedAt: number | null;
  nextUpdateAt: number | null;
}

export function shouldRefetch(
  fetchedAt: number | null | undefined,
  ttlMs: number = EXCHANGE_RATE_TTL_MS,
  now: number = Date.now(),
): boolean {
  if (!fetchedAt || !Number.isFinite(fetchedAt)) return true;
  return now - fetchedAt > ttlMs;
}

interface FetchOptions {
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  url?: string;
  codes?: readonly string[];
}

export async function fetchUsdRates(opts: FetchOptions = {}): Promise<FetchedRates> {
  const {
    timeoutMs = EXCHANGE_RATE_FETCH_TIMEOUT_MS,
    fetchImpl,
    url = EXCHANGE_RATE_API_URL,
    codes = SUPPORTED_CURRENCY_CODES,
  } = opts;

  const f = fetchImpl ?? (typeof fetch !== "undefined" ? fetch : null);
  if (!f) throw new Error("fetch is not available");

  const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), timeoutMs)
    : null;

  try {
    const res = await f(url, { credentials: "omit", referrerPolicy: "no-referrer", ...(controller ? { signal: controller.signal } : {}) });
    if (!res || !res.ok) {
      throw new Error(`exchange rate fetch failed: ${res?.status ?? "no-response"}`);
    }
    const data = await res.json();
    if ((data?.result && data.result !== "success") || (data?.base_code && data.base_code !== "USD")) throw new Error("invalid USD rate response");
    const apiRates = data?.rates;
    if (!apiRates || typeof apiRates !== "object") {
      throw new Error("exchange rate response missing rates");
    }
    const picked: Record<string, number> = { USD: 1 };
    for (const code of codes) {
      if (code === "USD") continue;
      const v = (apiRates as any)[code];
      if (isValidRate(v)) picked[code] = v;
    }
    if (Object.keys(picked).length <= 1) {
      throw new Error("no supported currency rates in response");
    }
    const fetchedAt = Date.now();
    const candidateUpdatedAt = parseProviderTimestamp(data?.time_last_update_unix);
    const sourceUpdatedAt = candidateUpdatedAt != null && candidateUpdatedAt <= fetchedAt ? candidateUpdatedAt : null;
    const candidateNext = parseProviderTimestamp(data?.time_next_update_unix);
    const nextUpdateAt = sourceUpdatedAt != null && candidateNext != null && candidateNext > sourceUpdatedAt && candidateNext <= sourceUpdatedAt + 48 * EXCHANGE_RATE_MIN_REFRESH_MS ? candidateNext : null;
    return { rates: picked, fetchedAt, sourceUpdatedAt, nextUpdateAt };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
