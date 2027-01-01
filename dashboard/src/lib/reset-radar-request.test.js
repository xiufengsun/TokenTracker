import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchLocalResetRadar } from "./reset-radar-request.js";
import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "./local-api-auth";

vi.mock("./local-api-auth", () => ({
  clearLocalApiAuthToken: vi.fn(),
  getLocalApiAuthHeaders: vi.fn(),
}));

describe("fetchLocalResetRadar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("retries once with a fresh local-auth token, preserving the endpoint and request options", async () => {
    getLocalApiAuthHeaders
      .mockResolvedValueOnce({ "x-tokentracker-local-auth": "stale-token" })
      .mockResolvedValueOnce({ "x-tokentracker-local-auth": "fresh-token" });
    const staleResponse = { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) };
    const freshResponse = { ok: true, status: 200, json: async () => ({ events: [] }) };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(staleResponse)
      .mockResolvedValueOnce(freshResponse);
    vi.stubGlobal("fetch", fetchMock);

    const endpoint = "/functions/tokentracker-reset-radar?refresh=1&hidden=antigravity,claude";
    const signal = new AbortController().signal;
    const response = await fetchLocalResetRadar(endpoint, {
      useLocalAuth: true,
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });

    expect(response).toBe(freshResponse);
    expect(clearLocalApiAuthToken).toHaveBeenCalledTimes(1);
    expect(getLocalApiAuthHeaders).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toBe(endpoint);
    expect(fetchMock.mock.calls[1][0]).toBe(endpoint);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({
      method: "GET",
      headers: {
        Accept: "application/json",
        "x-tokentracker-local-auth": "stale-token",
      },
      signal,
    });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: "GET",
      headers: {
        Accept: "application/json",
        "x-tokentracker-local-auth": "fresh-token",
      },
      signal,
    });
    expect(fetchMock.mock.calls[1][1].signal).toBe(fetchMock.mock.calls[0][1].signal);
  });

  it("stops after one retry when the fresh token is also rejected", async () => {
    getLocalApiAuthHeaders
      .mockResolvedValueOnce({ "x-tokentracker-local-auth": "stale-token" })
      .mockResolvedValueOnce({ "x-tokentracker-local-auth": "fresh-token" });
    const unauthorized = { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) };
    const fetchMock = vi.fn().mockResolvedValue(unauthorized);
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchLocalResetRadar("/functions/tokentracker-reset-radar?hidden=antigravity", {
      useLocalAuth: true,
      method: "GET",
      headers: { Accept: "application/json" },
      signal: new AbortController().signal,
    });

    expect(response).toBe(unauthorized);
    expect(clearLocalApiAuthToken).toHaveBeenCalledTimes(1);
    expect(getLocalApiAuthHeaders).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not refresh or retry requests that did not carry local auth", async () => {
    const unauthorized = { ok: false, status: 401, json: async () => ({ error: "Unauthorized" }) };
    const fetchMock = vi.fn().mockResolvedValue(unauthorized);
    vi.stubGlobal("fetch", fetchMock);

    const response = await fetchLocalResetRadar("/functions/tokentracker-reset-radar?refresh=1", {
      useLocalAuth: false,
      method: "GET",
      headers: { Accept: "application/json" },
      signal: new AbortController().signal,
    });

    expect(response).toBe(unauthorized);
    expect(clearLocalApiAuthToken).not.toHaveBeenCalled();
    expect(getLocalApiAuthHeaders).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
