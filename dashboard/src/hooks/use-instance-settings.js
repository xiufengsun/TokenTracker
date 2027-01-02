import { useCallback, useEffect, useState } from "react";
import { isLocalDashboardHost, isLoopbackHostname } from "../lib/host-mode";

const INSTANCE_CONFIG_PATH = "/functions/tokentracker-instance-config";

const DEFAULT_CONFIG = {
  baseUrl: "",
  officialUrl: "",
  custom: false,
  dashboardUrl: "",
  anonKeySet: false,
  configurationError: null,
};

function normalizeLoaded(data) {
  // An invalid persisted URL yields an empty baseUrl plus a configurationError
  // descriptor; that state must still surface so the card can offer repair
  // controls instead of hiding itself.
  if (!data || typeof data.baseUrl !== "string") return null;
  if (!data.baseUrl && !data.officialUrl && !data.configurationError) return null;
  return {
    baseUrl: data.baseUrl,
    officialUrl: typeof data.officialUrl === "string" ? data.officialUrl : "",
    custom: data.custom === true,
    dashboardUrl: typeof data.dashboardUrl === "string" ? data.dashboardUrl : "",
    anonKeySet: data.anonKeySet === true,
    configurationError:
      typeof data.configurationError === "string" && data.configurationError
        ? data.configurationError
        : null,
  };
}

async function authHeaders() {
  const { getLocalApiAuthHeaders } = await import("../lib/local-api-auth");
  return getLocalApiAuthHeaders();
}

async function postWithAuthRefresh(path, payload) {
  const { getLocalApiAuthHeaders, clearLocalApiAuthToken } = await import("../lib/local-api-auth");
  let headers = await getLocalApiAuthHeaders();
  let res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
    cache: "no-store",
    body: JSON.stringify(payload),
  });
  if (res.status === 401) {
    // A restarted CLI (or an instance switch on older builds) invalidates the
    // cached local-auth token. Re-fetch it once instead of failing the call.
    clearLocalApiAuthToken();
    headers = await getLocalApiAuthHeaders();
    res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
      cache: "no-store",
      body: JSON.stringify(payload),
    });
  }
  return res;
}

/**
 * Read and save the cloud instance target (official cloud vs self-hosted
 * InsForge deployment) on the local dashboard server.
 *
 * Only runs on a local dashboard host — a public deploy has no local server to
 * talk to, so `available` stays false and no request is made. Saving rewrites
 * config.json server-side; the caller is responsible for reloading the page so
 * the freshly injected runtime config takes over the SDK client.
 */
export function useInstanceSettings() {
  const [available, setAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState(DEFAULT_CONFIG);

  useEffect(() => {
    // Vite's SDK and auth proxy are statically configured. Only a served
    // dashboard can reload into the newly selected runtime configuration.
    if (import.meta.env.MODE === "development" || !isLocalDashboardHost()) {
      setAvailable(false);
      setLoading(false);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(INSTANCE_CONFIG_PATH, {
          method: "GET",
          headers: { Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) {
          if (!cancelled) {
            setAvailable(false);
            setLoading(false);
          }
          return;
        }
        const loaded = normalizeLoaded(await res.json().catch(() => null));
        if (cancelled) return;
        if (!loaded) {
          setAvailable(false);
          setLoading(false);
          return;
        }
        setConfig(loaded);
        setAvailable(true);
        setLoading(false);
      } catch {
        if (!cancelled) {
          setAvailable(false);
          setLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const save = useCallback(async (next) => {
    const res = await postWithAuthRefresh(INSTANCE_CONFIG_PATH, {
      baseUrl: next.baseUrl,
      anonKey: next.anonKey || "",
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok !== true) {
      if (data?.error === "instance_cleanup_failed") {
        const pending = normalizeLoaded(data);
        if (pending) setConfig(pending);
      }
      throw new Error(
        (data && typeof data.error === "string" && data.error) || `HTTP ${res.status}`,
      );
    }
    const loaded = normalizeLoaded(data);
    if (loaded) setConfig(loaded);
    return loaded || data;
  }, []);

  // The browser can test reachability without granting the local CLI a
  // general-purpose network request endpoint. An opaque reply proves only
  // that a server responded; it does not validate the deployment or login.
  const test = useCallback(async (baseUrl) => {
    let target;
    try {
      target = new URL(baseUrl);
    } catch {
      throw new Error("invalid_instance_url");
    }
    if (target.username || target.password || target.search || target.hash ||
        !(target.protocol === "https:" ||
          (target.protocol === "http:" && isLoopbackHostname(target.hostname)))) {
      throw new Error("invalid_instance_url");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    try {
      const res = await fetch(target.href, {
        method: "HEAD",
        mode: "no-cors",
        credentials: "omit",
        cache: "no-store",
        // Any other mode makes the browser reject a cross-origin no-cors request before sending it.
        redirect: "follow",
        referrerPolicy: "no-referrer",
        signal: controller.signal,
      });
      return { reachable: true, status: res.status || null, error: null };
    } catch {
      return { reachable: false, status: null, error: "unreachable" };
    } finally {
      clearTimeout(timeout);
    }
  }, []);

  return { available, loading, config, save, test };
}
