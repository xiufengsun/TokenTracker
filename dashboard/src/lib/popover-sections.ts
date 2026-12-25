import type { AccountViewKind, AccountViewScope } from "./account-view";

export type { AccountViewScope } from "./account-view";

export interface SectionState<T = any> {
  value: T | null;
  failed: boolean;
  /** Showing a previous value after a failed refresh or transient fallback. */
  stale: boolean;
  /** The current response was a transient local fallback for the shared scope. */
  degraded: boolean;
  authority: AccountViewKind | null;
}

export interface SettledOutcome<T = any> {
  ok: boolean;
  value?: T;
  scope?: AccountViewScope;
}

export type SummaryCard = "today" | "total";

export interface PopoverState {
  today: SectionState;
  total: SectionState;
  heatmap: SectionState;
  limits: SectionState;
  /** The data scope the Today / Total pair represents. */
  pairAuthority: AccountViewKind;
}

export function emptySection<T = any>(): SectionState<T> {
  return { value: null, failed: false, stale: false, degraded: false, authority: null };
}

export function initialPopoverState(): PopoverState {
  return {
    today: emptySection(),
    total: emptySection(),
    heatmap: emptySection(),
    limits: emptySection(),
    pairAuthority: "unknown",
  };
}

const UNKNOWN_SCOPE: AccountViewScope = { kind: "unknown", transient: false, reason: "" };

function scopeOf(outcome: SettledOutcome): AccountViewScope {
  const scope = outcome.scope;
  if (!scope) return UNKNOWN_SCOPE;
  return {
    kind: scope.kind === "account" || scope.kind === "local" ? scope.kind : "unknown",
    transient: Boolean(scope.transient),
    reason: scope.reason || "",
  };
}

function failedSection<T>(prev: SectionState<T>): SectionState<T> {
  return { ...prev, failed: true, stale: prev.value != null };
}

/**
 * Adopt one section's result against the scope the pair currently shares.
 *
 * A transient local fallback never puts this-machine figures next to an
 * account snapshot: the previous snapshot is retained and marked stale (or the
 * card is marked failed when there is no snapshot yet). Any other result is
 * adopted together with its own authority. Whether a section whose authority
 * disagrees with its siblings may be rendered is decided by `visibleSection`.
 */
function settleSection<T>(
  prev: SectionState<T>,
  outcome: SettledOutcome<T>,
  sharedAuthority: AccountViewKind,
): SectionState<T> {
  if (!outcome.ok) return failedSection(prev);
  const scope = scopeOf(outcome);
  if (scope.kind === "local" && scope.transient && sharedAuthority === "account") {
    if (prev.value != null) return { ...prev, failed: false, stale: true, degraded: true };
    return { ...failedSection(prev), degraded: true };
  }
  return {
    value: outcome.value ?? null,
    failed: false,
    stale: false,
    degraded: scope.kind === "local" && scope.transient,
    authority: scope.kind === "unknown" ? (prev.authority ?? "unknown") : scope.kind,
  };
}

/**
 * The section a card should render given the scope its siblings share.
 *
 * The local server classifies each response independently, so a refresh can
 * return one card cross-device and another this-machine. When a section's
 * authority disagrees with the shared scope, its value is withheld rather than
 * placed next to data of a different scope; the next refresh settles them
 * together. A section whose scope is still unknown is shown as-is.
 */
export function visibleSection<T>(
  section: SectionState<T>,
  sharedAuthority: AccountViewKind,
): SectionState<T> {
  if (section.authority === "unknown" || sharedAuthority === "unknown") return section;
  if (section.authority === sharedAuthority || section.authority == null) return section;
  return { ...emptySection<T>(), authority: sharedAuthority };
}

/**
 * Apply one card of the Today / Total pair as soon as its request settles,
 * without waiting for the sibling card or for the limits request.
 *
 * - An account response makes the pair account-wide.
 * - An authoritative local response (signed out / cloud sync off) makes the
 *   pair local; a card still holding an account snapshot is withheld.
 * - A transient local fallback leaves an existing account pair account-wide
 *   (its snapshot is retained as stale, or the card stays empty). A transient
 *   fallback with no known pair scope yet also means the requested view was
 *   account-wide, so the pair starts as account-scoped rather than degrading
 *   to this-machine figures.
 * - With no scope information at all, the previous pair authority is kept.
 */
export function applySummaryOutcome(
  state: PopoverState,
  card: SummaryCard,
  outcome: SettledOutcome,
): PopoverState {
  const scope = outcome.ok ? scopeOf(outcome) : null;
  const isTransientLocal = scope?.kind === "local" && scope.transient;
  let pairAuthority: AccountViewKind = state.pairAuthority;
  if (scope?.kind === "account") pairAuthority = "account";
  else if (scope?.kind === "local" && !scope.transient) pairAuthority = "local";
  else if (isTransientLocal && pairAuthority === "unknown") pairAuthority = "account";

  const otherCard: SummaryCard = card === "today" ? "total" : "today";
  const section = card === "today" ? state.today : state.total;
  return {
    ...state,
    pairAuthority,
    [card]: settleSection(section, outcome, pairAuthority),
    // A sibling holding the other scope is withheld until it settles too.
    [otherCard]: visibleSection(state[otherCard], pairAuthority),
    heatmap: visibleSection(state.heatmap, pairAuthority),
  };
}

/** Apply a heatmap result against the shared scope it should be rendered in. */
export function applyHeatmapOutcome(
  state: PopoverState,
  outcome: SettledOutcome,
  sharedAuthority: AccountViewKind = state.pairAuthority,
): PopoverState {
  return { ...state, heatmap: settleSection(state.heatmap, outcome, sharedAuthority) };
}

/** Apply a limits result to the state (limits are always this-machine data). */
export function applyLimitsOutcome(state: PopoverState, outcome: SettledOutcome): PopoverState {
  if (!outcome.ok) return { ...state, limits: failedSection(state.limits) };
  return {
    ...state,
    limits: {
      value: outcome.value ?? null,
      failed: false,
      stale: false,
      degraded: false,
      authority: "local",
    },
  };
}
