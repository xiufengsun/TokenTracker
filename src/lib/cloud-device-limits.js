"use strict";

const { CLOUDFLARE_API_URL, dataBaseUrlFor } = require("./runtime-config");

// New local providers and new window types require explicit review on both
// sides of this boundary. Never forward raw readings, labels or provenance.
const PROVIDERS = [
  "claude", "codex", "cursor", "gemini", "kimi", "kiro", "grok",
  "copilot", "antigravity", "zcode", "opencodeGo", "commandCode",
  "qoder", "qoderCn", "codingPlan", "agentPlan", "devin", "workbuddy", "workbuddyAi",
];
const WINDOWS = [
  "five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet",
  "primary_window", "secondary_window", "tertiary_window", "quaternary_window",
  "spark_primary_window", "spark_secondary_window", "credit_window",
];
const MAX_AGE_MS = 10 * 60_000; // Same freshness bar as providerProvenance.
const MAX_BANK_EXPIRIES = 10;
const MAX_BANK_COUNT = 1000; // The Worker rejects larger counts, which would drop the whole snapshot.

function dateMs(value) {
  return typeof value === "string" ? Date.parse(value) : NaN;
}

// Unused reset credits: only a count and expiry instants leave the desktop,
// never credit ids, grant times or reset types.
function resetBanks(provider, row, now) {
  const credits = row.reset_credits;
  if (!credits || typeof credits !== "object" || credits.error) return [];
  const bank = (group, count, cards) => {
    const expires = (Array.isArray(cards) ? cards : [])
      .map(card => dateMs(card?.expires_at)).filter(Number.isFinite).sort((a, b) => a - b);
    const available = Math.min(MAX_BANK_COUNT, Number.isSafeInteger(count) && count >= 0 ? count : expires.length);
    // Expired cards stay here so currentSnapshot can subtract them from the count.
    return available > 0 ? [{ provider, group, available_count: available, expires }] : [];
  };
  if (provider === "codex") return bank("any", credits.available_count, credits.credits);
  if (provider === "zcode") return [...bank("five_hour", null, credits.five_hour), ...bank("weekly", null, credits.weekly)];
  return [];
}

function cloudLimitsSnapshot(data, now = Date.now(), notBefore = 0) {
  const fetched = dateMs(data?.fetched_at);
  const fresh = ms => Number.isFinite(ms) && ms >= notBefore && ms <= now && now - ms <= MAX_AGE_MS;
  if (!fresh(fetched)) return null;

  const entries = [];
  const banks = [];
  for (const provider of PROVIDERS) {
    const row = data[provider];
    if (row?.configured !== true || row.error || row.auth_action_required || row.stale ||
        row.provenance?.stale || row.provenance?.confidence === "inferred") continue;
    const captured = dateMs(row.provenance?.captured_at ?? row.cached_at ?? data.fetched_at);
    if (!fresh(captured)) continue;
    banks.push(...resetBanks(provider, row, now));

    for (const window of WINDOWS) {
      let reading = row[window];
      if (!reading && provider === "claude" && Array.isArray(row.weekly_scoped)) {
        const model = window === "seven_day_opus" ? "opus" : window === "seven_day_sonnet" ? "sonnet" : null;
        if (model) reading = row.weekly_scoped.find(w => typeof w?.label === "string" && w.label.toLowerCase() === model);
      }
      if (!reading || reading.stale || reading.error || reading.limit_credits === 0) continue;
      const observed = reading.observed_at ?? reading.cached_at;
      const stamp = observed == null ? captured : dateMs(observed);
      if (!fresh(stamp)) continue;
      const used = reading.used_percent ?? reading.utilization;
      if (!Number.isFinite(used) || used < 0 || used > 100) continue;

      const reset = reading.reset_at ?? reading.resets_at;
      const resetMs = typeof reset === "number"
        ? new Date(reset < 1e12 ? reset * 1000 : reset).getTime() : dateMs(reset);
      if (reset != null && (!Number.isFinite(resetMs) || resetMs <= now)) continue;
      const seconds = window === "five_hour" ? 18_000 :
        window.startsWith("seven_day") ? 604_800 : reading.limit_window_seconds;
      entries.push({
        stamp,
        expires: Math.min(stamp + MAX_AGE_MS, reset == null ? Infinity : resetMs),
        value: {
          provider, window, used_percent: used,
          reset_at: reset == null ? null : new Date(resetMs).toISOString(),
          window_seconds: Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null,
        },
      });
    }
  }
  // An empty upload clears a previous snapshot. A provider outage or stale
  // fallback is not proof that the user disconnected or hid every provider.
  if (!entries.length && !PROVIDERS.every(id => data[id]?.configured === false &&
      !data[id].error && data[id].limits_status !== "unavailable")) return null;
  return currentSnapshot(fetched, entries, now, banks);
}

function currentSnapshot(fetched, entries, now, banks = []) {
  if (now - fetched >= MAX_AGE_MS) return null;
  const live = entries.filter(entry => entry.expires > now);
  if (entries.length && !live.length) return null;
  // Cloud stores one observation time per device. Only an explicit clear
  // has no observations and uses the poll time itself.
  const oldest = live.length ? Math.min(...live.map(entry => entry.stamp)) : fetched;
  const body = { captured_at: new Date(oldest).toISOString(), windows: live.map(entry => entry.value) };
  // A credit that expired while waiting for the upload gate is no longer available.
  // The Worker only accepts a bank next to a live window of the same provider.
  const liveProviders = new Set(live.map(entry => entry.value.provider));
  const reset_banks = banks.filter(bank => liveProviders.has(bank.provider)).flatMap(({ expires, available_count, ...bank }) => {
    const left = expires.filter(ms => ms > now);
    const count = available_count - (expires.length - left.length);
    return count > 0
      ? [{ ...bank, available_count: count,
        expires_at: left.slice(0, Math.min(count, MAX_BANK_EXPIRIES)).map(ms => new Date(ms).toISOString()) }]
      : [];
  });
  // Omit the key when empty so a reading without credits stays a 2-key body.
  if (reset_banks.length) body.reset_banks = reset_banks;
  return { fetched, entries: live, banks, body };
}

// Per local server. A poll and the Cloud sign-in handshake may finish in
// either order. Keep only the latest sanitized reading, never a disk queue.
function createCloudLimitsPublisher({ getRuntime, enabled }) {
  let owner, binding, pending, controller;
  let generation = 0, notBefore = 0, nextAllowed = 0, lastSent = "";

  function clear(nextOwner) {
    // The *first* verified binding can consume a poll started before issuance.
    // A switch, sign-out or opt-out always fences both cached and in-flight reads.
    if (owner || !nextOwner) {
      generation++;
      notBefore = Date.now();
      pending = null;
      controller?.abort();
      controller = null;
      nextAllowed = 0;
      lastSent = "";
    }
    owner = nextOwner;
    binding = null;
  }

  async function flush() {
    if (!pending || !binding || binding.rejected || controller || Date.now() < nextAllowed) return;
    let runtime;
    try { runtime = getRuntime(); } catch { return; }
    if (!binding || !pending || !enabled() || runtime.configurationError ||
        runtime.baseUrl !== binding.baseUrl || pending.baseUrl !== binding.baseUrl) return;
    const base = dataBaseUrlFor(binding.baseUrl);
    // The Worker requires a strictly newer capture. Its 15-minute cooldown
    // outlasts the 10-minute cache, so recheck each window before sending:
    // one expired, unchanged reading must not discard newer observations.
    const body = currentSnapshot(pending.fetched, pending.entries, Date.now(), pending.banks)?.body;
    if (!base || !body || body.captured_at <= lastSent) return;
    const target = binding;
    pending = null;
    const active = controller = new AbortController();
    const timer = setTimeout(() => active.abort(), 10_000);
    nextAllowed = Date.now() + 60_000;
    try {
      const headers = { "Content-Type": "application/json", Authorization: `Bearer ${binding.token}` };
      if (base !== CLOUDFLARE_API_URL && runtime.anonKey) headers.apikey = runtime.anonKey;
      const res = await fetch(`${base}/functions/tokentracker-device-limits`, {
        method: "POST", redirect: "error", signal: active.signal, headers, body: JSON.stringify(body),
      });
      const result = await res.json().catch(() => null);
      if (controller !== active || binding !== target) return;
      if (res.ok) lastSent = body.captured_at;
      if (res.status === 401) binding.rejected = true;
      const retry = Number(res.headers.get("Retry-After")) || 0;
      nextAllowed = Math.max(nextAllowed, dateMs(result?.next_allowed_at) || 0, Date.now() + retry * 1000);
    } catch {
      // A later authenticated poll may retry. Never block usage uploads or
      // invalidate their credentials on a limits transport failure.
    } finally {
      clearTimeout(timer);
      if (controller === active) controller = null;
    }
  }

  return {
    get generation() { return generation; },
    clear,
    bind(userId, baseUrl, token) {
      if (!userId || !token) return;
      if (owner !== userId) clear(userId);
      if (binding?.token !== token) binding = { baseUrl, token };
      void flush();
    },
    invalidate(token) {
      if (binding?.token === token) clear();
    },
    observe(snapshot, baseUrl, started) {
      if (started !== generation) return;
      const reading = cloudLimitsSnapshot(snapshot, Date.now(), notBefore);
      // A newer poll may add an older cached window, lowering captured_at.
      if (!reading || (pending && pending.fetched > reading.fetched)) return;
      pending = { fetched: reading.fetched, entries: reading.entries, banks: reading.banks, baseUrl };
      void flush();
    },
  };
}

module.exports = { createCloudLimitsPublisher, cloudLimitsSnapshot };
