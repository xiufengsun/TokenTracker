import { describe, expect, it } from "vitest";
import { parseAccountViewScope } from "./account-view";
import type { AccountViewScope } from "./account-view";
import {
  applyHeatmapOutcome,
  applyLimitsOutcome,
  applySummaryOutcome,
  initialPopoverState,
  visibleSection,
} from "./popover-sections";

const accountScope: AccountViewScope = { kind: "account", transient: false, reason: "" };
const localPermanentScope: AccountViewScope = { kind: "local", transient: false, reason: "signed-out" };
const account = { ok: true, value: { totals: { total_tokens: 100 } }, scope: accountScope };
const localPermanent = { ok: true, value: { totals: { total_tokens: 10 } }, scope: localPermanentScope };
const localTransient = { ok: true, value: { totals: { total_tokens: 10 } }, scope: { kind: "local", transient: true, reason: "transient-network" } as AccountViewScope };

describe("parseAccountViewScope", () => {
  it("classifies account, local and untagged responses", () => {
    expect(parseAccountViewScope("1", "")).toEqual({ kind: "account", transient: false, reason: "" });
    expect(parseAccountViewScope("0", "transient-network")).toEqual({ kind: "local", transient: true, reason: "transient-network" });
    expect(parseAccountViewScope("0", "signed-out")).toEqual({ kind: "local", transient: false, reason: "signed-out" });
    expect(parseAccountViewScope(null, null).kind).toBe("unknown");
  });
});

describe("applySummaryOutcome", () => {
  it("settles Today and Total independently into the same account scope", () => {
    let state = initialPopoverState();
    state = applySummaryOutcome(state, "today", account);
    expect(state.pairAuthority).toBe("account");
    expect(state.today.value).toEqual(account.value);
    state = applySummaryOutcome(state, "total", account);
    expect(state.total.value).toEqual(account.value);
  });

  it("withholds a card whose authority differs from the shared pair scope", () => {
    let state = applySummaryOutcome(initialPopoverState(), "today", account);
    state = applySummaryOutcome(state, "total", localPermanent);
    expect(state.pairAuthority).toBe("local");
    expect(visibleSection(state.today, state.pairAuthority).value).toBeNull();
    expect(visibleSection(state.total, state.pairAuthority).value).toEqual(localPermanent.value);
  });

  it("keeps an account snapshot when a refresh falls back to local transiently", () => {
    let state = applySummaryOutcome(initialPopoverState(), "today", account);
    state = applySummaryOutcome(state, "today", localTransient);
    expect(state.pairAuthority).toBe("account");
    expect(state.today.value).toEqual(account.value);
    expect(state.today.stale).toBe(true);
    expect(state.today.degraded).toBe(true);
  });

  it("treats a first transient fallback as an account pair and holds the card empty", () => {
    let state = applySummaryOutcome(initialPopoverState(), "today", localTransient);
    expect(state.pairAuthority).toBe("account");
    expect(state.today.value).toBeNull();
    expect(state.today.failed).toBe(true);
    expect(state.today.degraded).toBe(true);
    state = applySummaryOutcome(state, "today", account);
    expect(state.today.value).toEqual(account.value);
  });

  it("marks a failed card without clearing the sibling", () => {
    let state = applySummaryOutcome(initialPopoverState(), "total", account);
    state = applySummaryOutcome(state, "today", { ok: false });
    expect(state.today.failed).toBe(true);
    expect(state.today.value).toBeNull();
    expect(state.total.value).toEqual(account.value);
  });
});

describe("visibleSection and other sections", () => {
  it("withholds a mismatched heatmap section", () => {
    let state = applySummaryOutcome(initialPopoverState(), "today", account);
    state = applyHeatmapOutcome(state, { ok: true, value: { weeks: [] }, scope: localPermanent.scope }, "account");
    expect(visibleSection(state.heatmap, state.pairAuthority).value).toBeNull();
  });

  it("keeps limits local regardless of scope and records failure", () => {
    let state = applyLimitsOutcome(initialPopoverState(), { ok: true, value: { codex: {} }, scope: account.scope });
    expect(state.limits.authority).toBe("local");
    state = applyLimitsOutcome(state, { ok: false });
    expect(state.limits.failed).toBe(true);
    expect(state.limits.stale).toBe(true);
  });
});
