// Shared by the login dialog and the OAuth callback. The external callback
// remains the app root. Only an internal destination is stored in this tab.
export function cloudLoginNextPath(value) {
  if (typeof value !== "string" || value.includes("\\") ||
    Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return null;
  if (/^\/(cloud|billing\/checkout)(\?|$)/.test(value)) return value;
  if (/^\/leaderboard(?:\?period=(?:week|month|total)(?:&agent=[a-z0-9][a-z0-9_-]{0,75})?)?$/.test(value)) return value;
  return null;
}
