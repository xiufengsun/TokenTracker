/**
 * Where a usage response actually came from, as reported by the local server
 * through `X-TokenTracker-Account-View` / `X-TokenTracker-Account-Fallback`.
 *
 * The local server answers `?account=1` with this-machine data both when that
 * is the user's real scope (signed out, cloud sync off) and when the cloud
 * read merely failed. The fallback header separates those cases so a popover
 * can keep a cross-device snapshot during a transient failure without hiding
 * a permanent switch to local-only data.
 */
export type AccountViewKind = "account" | "local" | "unknown";

export interface AccountViewScope {
  kind: AccountViewKind;
  transient: boolean;
  reason: string;
}

export function parseAccountViewScope(
  accountView: string | null | undefined,
  fallback: string | null | undefined,
): AccountViewScope {
  const view = (accountView || "").trim();
  const reason = (fallback || "").trim();
  if (view === "1") return { kind: "account", transient: false, reason: "" };
  if (view === "0") {
    return { kind: "local", transient: reason.startsWith("transient"), reason: reason || "unspecified" };
  }
  // An older server that does not tag the response at all: keep the previous
  // (adopt) behaviour rather than claiming either scope.
  return { kind: "unknown", transient: false, reason };
}
