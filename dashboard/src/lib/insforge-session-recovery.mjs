const OAUTH_CALLBACK_SETTLE_MS = 150;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const PERMANENT_CONFIG_ERROR_CODES = new Set([
  "invalid_insforge_base_url",
  "invalid_insforge_anon_key",
  "invalid_dashboard_url",
  "custom_insforge_anon_key_required",
  "invalid_local_config",
  "instance_cleanup_failed",
]);

export function isPermanentConfigSessionError(error) {
  return Boolean(error && typeof error.code === "string" && PERMANENT_CONFIG_ERROR_CODES.has(error.code));
}

export function isTemporarySessionFailure(error) {
  if (!error) return false;
  if (isPermanentConfigSessionError(error)) {
    return false;
  }
  const status = Number(error.statusCode ?? error.status);
  if (status === 401 || status === 403) return false;
  if (status === 0 || status === 408 || status === 429 || status >= 500) {
    return true;
  }
  if (error.code === "auth_rejected") return false;
  return error instanceof TypeError || error.name === "TimeoutError" ||
    ["NETWORK_ERROR", "REQUEST_TIMEOUT", "auth_network", "auth_timeout"].includes(error.code);
}

function canRecoverSession(error) {
  if (!error) return true;
  if (error.code === "auth_rejected") return false;
  const status = Number(error.statusCode ?? error.status);
  return status === 401 || status === 403;
}

/**
 * Restore a session after a fresh embedded-browser launch.
 *
 * InsForge normally restores a valid httpOnly session cookie from
 * getCurrentUser(). On macOS, the dashboard WebView is intentionally released
 * when its window closes, so a restart can begin with no WebView cookies even
 * though the local API still holds its persisted refresh token. In that narrow
 * recovery path, explicitly call refreshSession() once so the local API can
 * mint and relay a new browser session.
 */
export async function restoreInsforgeUser(auth, options = {}) {
  const settleDelayMs = Math.max(0, Number(options.settleDelayMs ?? OAUTH_CALLBACK_SETTLE_MS) || 0);
  const wait = options.wait ?? delay;
  const isActive = options.isActive ?? (() => true);

  let current = await auth.getCurrentUser();
  if (current?.data?.user || !canRecoverSession(current?.error)) return current;
  if (!isActive()) return current;

  // Preserve the OAuth callback race workaround before attempting recovery.
  if (!current?.error && settleDelayMs > 0) {
    await wait(settleDelayMs);
    if (!isActive()) return current;
    current = await auth.getCurrentUser();
    if (current?.data?.user || !canRecoverSession(current?.error)) return current;
  }

  if (!isActive()) return current;
  if (typeof auth.refreshSession !== "function") return current;
  const refreshed = await auth.refreshSession();
  // The current-user check can be empty or unauthorized while the actual
  // refresh fails on the network. Keep the latter error for startup retry.
  if (refreshed?.error) return refreshed;
  if (!isActive()) return current;

  return auth.getCurrentUser();
}
