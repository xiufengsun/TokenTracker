import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "./local-api-auth";

/**
 * Fetch the local Reset Radar endpoint. When this request carries a local-auth
 * header, a 401 can mean a restarted CLI invalidated the cached token: clear
 * that cache, fetch a fresh header, and retry the identical request once.
 * Requests without the auth header (and the public fallback) are unchanged.
 */
export async function fetchLocalResetRadar(endpoint, { useLocalAuth = false, ...options } = {}) {
  const request = {
    ...options,
    headers: {
      ...(options.headers || {}),
      ...(useLocalAuth ? await getLocalApiAuthHeaders() : {}),
    },
  };
  let response = await fetch(endpoint, request);
  if (!useLocalAuth || response.status !== 401) return response;

  // A restarted CLI (or an instance switch) invalidates the cached token.
  // Retry once with a freshly fetched header; a second 401 is final.
  clearLocalApiAuthToken();
  return fetch(endpoint, {
    ...options,
    headers: {
      ...(options.headers || {}),
      ...(await getLocalApiAuthHeaders()),
    },
  });
}
