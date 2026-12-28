import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useInstanceSettings } from "./use-instance-settings.js";

const authMock = vi.hoisted(() => ({
  headers: { "x-tokentracker-local-auth": "token-one" },
  cleared: 0,
}));

vi.mock("../lib/local-api-auth", () => ({
  getLocalApiAuthHeaders: vi.fn(async () => {
    // After a clear, the next fetch returns a fresh token — mirroring the
    // module-level cache in local-api-auth.ts.
    if (authMock.cleared > 0) return { "x-tokentracker-local-auth": "token-two" };
    return authMock.headers;
  }),
  clearLocalApiAuthToken: vi.fn(() => {
    authMock.cleared += 1;
  }),
}));

function setHostname(hostname) {
  Object.defineProperty(window, "location", {
    value: { ...window.location, hostname },
    writable: true,
    configurable: true,
  });
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

const OFFICIAL = "https://srctyff5.us-east.insforge.app";
const SELF_HOSTED = "https://insforge.self.example.com";
const GET_BODY = {
  baseUrl: OFFICIAL,
  officialUrl: OFFICIAL,
  custom: false,
  dashboardUrl: "",
  anonKeySet: true,
  configurationError: null,
};

describe("useInstanceSettings", () => {
  const originalLocation = window.location;

  beforeEach(() => {
    authMock.cleared = 0;
  });

  afterEach(() => {
    Object.defineProperty(window, "location", {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("stays unavailable off a local dashboard host", () => {
    setHostname("www.tokentracker.cc");
    const { result } = renderHook(() => useInstanceSettings());
    expect(result.current.available).toBe(false);
    expect(result.current.loading).toBe(false);
  });

  it("does not edit a live runtime through a statically configured Vite dev server", () => {
    setHostname("localhost");
    vi.stubEnv("MODE", "development");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useInstanceSettings());
    expect(result.current.available).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows the persisted target, not the old server, if cleanup needs a retry", async () => {
    setHostname("localhost");
    vi.stubGlobal("fetch", vi.fn(async (_url, init) =>
      init.method === "POST" ? jsonResponse(503, {
        ...GET_BODY, baseUrl: SELF_HOSTED, custom: true, ok: false,
        configurationError: "instance_cleanup_failed", error: "instance_cleanup_failed",
      }) : jsonResponse(200, GET_BODY)));
    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));
    await act(async () => {
      await expect(result.current.save({ baseUrl: SELF_HOSTED, anonKey: "anon_key" }))
        .rejects.toThrow("instance_cleanup_failed");
    });
    expect(result.current.config.baseUrl).toBe(SELF_HOSTED);
    expect(result.current.config.configurationError).toBe("instance_cleanup_failed");
  });

  it("loads the instance state on a local host", async () => {
    setHostname("localhost");
    const fetchMock = vi.fn(async (url, init) => {
      if (init?.method === "POST") return jsonResponse(200, { ok: true });
      return jsonResponse(200, GET_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.config.baseUrl).toBe(OFFICIAL);
    expect(result.current.config.custom).toBe(false);
  });

  it("retries once with a fresh token when the cached one is rejected", async () => {
    setHostname("localhost");
    const calls = [];
    const fetchMock = vi.fn(async (url, init) => {
      if (init?.method === "POST") {
        calls.push(init.headers["x-tokentracker-local-auth"]);
        if (calls.length === 1) return jsonResponse(401, { ok: false, error: "Unauthorized" });
        return jsonResponse(200, { ok: true, ...GET_BODY, custom: true, baseUrl: SELF_HOSTED });
      }
      return jsonResponse(200, GET_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));

    let saved;
    await act(async () => {
      saved = await result.current.save({ baseUrl: SELF_HOSTED, anonKey: "anon_key" });
    });

    expect(calls).toEqual(["token-one", "token-two"]);
    expect(authMock.cleared).toBe(1);
    expect(saved.custom).toBe(true);
    expect(result.current.config.custom).toBe(true);
  });

  it("keeps the card available when the persisted URL is invalid", async () => {
    setHostname("localhost");
    const fetchMock = vi.fn(async () =>
      jsonResponse(200, {
        baseUrl: "",
        officialUrl: OFFICIAL,
        custom: false,
        dashboardUrl: "",
        anonKeySet: false,
        configurationError: "invalid_insforge_base_url",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(result.current.config.baseUrl).toBe("");
    expect(result.current.config.configurationError).toBe("invalid_insforge_base_url");
  });

  it("checks reachability without sharing cookies or local auth", async () => {
    setHostname("localhost");
    const fetchMock = vi.fn(async (_url, init) => {
      if (init?.method === "HEAD") {
        // Browsers refuse a cross-origin no-cors request that may not follow redirects.
        if (init.mode === "no-cors" && (init.redirect ?? "follow") !== "follow") throw new TypeError("Failed to fetch");
        return { type: "opaque", status: 0 };
      }
      return jsonResponse(200, GET_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));
    expect(await result.current.test(SELF_HOSTED)).toEqual({ reachable: true, status: null, error: null });
    const [target, init] = fetchMock.mock.calls.at(-1);
    expect(target).toBe(SELF_HOSTED + "/");
    expect(init).toMatchObject({
      method: "HEAD", mode: "no-cors", credentials: "omit", redirect: "follow", referrerPolicy: "no-referrer",
    });
    expect(init.headers).toBeUndefined();
    expect(init.body).toBeUndefined();
    const calls = fetchMock.mock.calls.length;
    await expect(result.current.test("invalid")).rejects.toThrow("invalid_instance_url");
    await expect(result.current.test("http://example.test")).rejects.toThrow("invalid_instance_url");
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    fetchMock.mockRejectedValueOnce(new TypeError("unavailable"));
    expect(await result.current.test("http://localhost:8787")).toEqual({ reachable: false, status: null, error: "unreachable" });
  });

  it("surfaces server rejections after the retry", async () => {
    setHostname("localhost");
    const fetchMock = vi.fn(async (url, init) => {
      if (init?.method === "POST") return jsonResponse(400, { ok: false, error: "invalid_instance_url" });
      return jsonResponse(200, GET_BODY);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() => useInstanceSettings());
    await waitFor(() => expect(result.current.available).toBe(true));

    let caught = null;
    await act(async () => {
      try {
        await result.current.save({ baseUrl: "not-a-url" });
      } catch (error) {
        caught = error;
      }
    });
    expect(caught?.message).toBe("invalid_instance_url");
  });
});
