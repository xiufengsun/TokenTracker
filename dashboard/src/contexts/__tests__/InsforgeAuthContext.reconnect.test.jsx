/** @vitest-environment jsdom */
/** @vitest-environment-options {"url":"http://localhost:7680/?app=1"} */
import React from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InsforgeAuthProvider, useInsforgeAuth } from "../InsforgeAuthContext.jsx";
import { getPublicVisibility } from "../../lib/api";

const auth = vi.hoisted(() => ({
  getCurrentUser: vi.fn(), refreshSession: vi.fn(), signOut: vi.fn(),
  signInWithOAuth: vi.fn(), signInWithPassword: vi.fn(),
}));
const client = { auth };
vi.mock("../../lib/insforge-config", () => ({
  getOrCreateInsforgeClient: () => client,
  isCloudInsforgeConfigured: () => true, isOfficialInsforgeInstance: () => false,
  isCurrentInsforgeClient: value => value === client, shouldRestoreInsforgeSession: () => true,
  getInsforgeConnectionHost: () => null, getInsforgeConfigurationError: () => null,
  allowInsforgeSessionRestore: vi.fn(), INSFORGE_INSTANCE_CHANGED_EVENT: "tt.insforgeInstanceChanged",
}));
vi.mock("../../lib/api", () => ({ invalidateAccountResponseCache: vi.fn(), getPublicVisibility: vi.fn() }));
vi.mock("../../lib/local-api-auth", () => ({ clearLocalApiAuthToken: vi.fn() }));
const valid = { data: { user: { id: "owner" } }, error: null };
const fail = statusCode => ({ data: { user: null }, error: { statusCode } });
const tick = ms => act(async () => vi.advanceTimersByTimeAsync(ms));
const mount = () => renderHook(() => useInsforgeAuth(), {
  wrapper: ({ children }) => <InsforgeAuthProvider>{children}</InsforgeAuthProvider>,
});

describe("self-hosted display name", () => {
  beforeEach(() => { vi.resetAllMocks(); localStorage.clear(); });
  afterEach(cleanup);

  it.each([
    ["the profile name", { id: "owner", email: "ada@example.test", profile: { name: "Ada Lovelace" } }, "Ada Lovelace"],
    ["the email prefix", { id: "owner", email: "ada@example.test" }, "ada"],
  ])("uses %s without a cloud lookup", async (_label, user, expected) => {
    auth.getCurrentUser.mockResolvedValue({ data: { user }, error: null });
    const { result } = mount();
    await waitFor(() => expect(result.current.signedIn).toBe(true));
    expect(result.current.displayName).toBe(expected);
    expect(getPublicVisibility).not.toHaveBeenCalled();
    await act(async () => result.current.signOut());
    expect(result.current.displayName).toBe("");
  });
});

describe("desktop startup recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    localStorage.clear();
    auth.getCurrentUser.mockResolvedValue(valid);
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); });

  it.each([0, 408, 429, 502, 503])("restores after %i without ever opening OAuth", async status => {
    auth.getCurrentUser.mockResolvedValueOnce(fail(status));
    const { result } = mount();
    await tick(0);
    expect(result.current).toMatchObject({ reconnecting: true, loading: true });
    await tick(999);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(1);
    await tick(1);
    expect(result.current).toMatchObject({ signedIn: true, loading: false, reconnecting: false });
    await tick(60_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(2);
    expect(auth.signInWithOAuth).not.toHaveBeenCalled();
  });

  it("uses connected and manual retry signals without concurrent refreshes", async () => {
    let resolve;
    auth.getCurrentUser.mockRejectedValueOnce(new TypeError("network unavailable"))
      .mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { result } = mount();
    await tick(0);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      window.dispatchEvent(new Event("online"));
      void result.current.retryRestore();
    });
    await tick(10_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(2);
    await act(async () => { resolve(valid); });
    expect(result.current.signedIn).toBe(true);
    await tick(30_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(2);
  });

  it("keeps retrying a transient refresh error even if the first lookup returned 401", async () => {
    auth.getCurrentUser.mockResolvedValueOnce(fail(401));
    auth.refreshSession.mockResolvedValueOnce(fail(502));
    const { result } = mount();
    await tick(0);
    expect(result.current.reconnecting).toBe(true);
    await act(async () => result.current.retryRestore());
    expect(result.current.signedIn).toBe(true);
    expect(auth.refreshSession).toHaveBeenCalledTimes(1);
  });

  it("backs off to 30 seconds and cancels the retry on sign-out", async () => {
    auth.getCurrentUser.mockResolvedValue(fail(503));
    const { result } = mount();
    await tick(0);
    for (const delay of [1, 2, 4, 8, 16, 30, 30]) {
      const n = auth.getCurrentUser.mock.calls.length;
      await tick(delay * 1000 - 1);
      expect(auth.getCurrentUser).toHaveBeenCalledTimes(n);
      await tick(1);
      expect(auth.getCurrentUser).toHaveBeenCalledTimes(n + 1);
    }
    await act(async () => result.current.signOut());
    auth.getCurrentUser.mockResolvedValue(valid);
    window.dispatchEvent(new Event("online"));
    await tick(90_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(8);
    expect(result.current).toMatchObject({ signedIn: false, loading: false, reconnecting: false });
  });

  it("never restores a prior account after a switch", async () => {
    let resolve;
    auth.getCurrentUser.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    const { result } = mount();
    await act(async () => { window.dispatchEvent(new Event("tt.insforgeInstanceChanged")); });
    await act(async () => { resolve(valid); });
    expect(result.current.signedIn).toBe(false);
    expect(result.current.user).toBeNull();
  });

  it("stops after a rejected refresh and does not retry on focus or network change", async () => {
    auth.getCurrentUser.mockResolvedValue(fail(401));
    auth.refreshSession.mockResolvedValue(fail(401));
    const { result } = mount();
    await tick(0);
    expect(result.current).toMatchObject({ signedIn: false, loading: false, reconnecting: false, reconnectError: null });
    window.dispatchEvent(new Event("online"));
    await tick(60_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(1);
    expect(auth.refreshSession).toHaveBeenCalledTimes(1);
  });

  it("exits reconnecting and surfaces permanent local config or auth_rejected errors", async () => {
    auth.getCurrentUser.mockResolvedValue({
      data: { user: null },
      error: { statusCode: 503, code: "invalid_local_config", message: "Invalid local config" },
    });
    const { result } = mount();
    await tick(0);
    expect(result.current).toMatchObject({
      signedIn: false,
      loading: false,
      reconnecting: false,
      reconnectError: "HTTP 503: Invalid local config",
    });
    await tick(60_000);
    expect(auth.getCurrentUser).toHaveBeenCalledTimes(1);
  });

  it("keeps retrying 502 auth_proxy_error while exposing reconnectError", async () => {
    auth.getCurrentUser.mockResolvedValueOnce({
      data: { user: null },
      error: { statusCode: 502, code: "auth_proxy_error", message: "Auth proxy error: upstream 503" },
    });
    const { result } = mount();
    await tick(0);
    expect(result.current).toMatchObject({
      reconnecting: true,
      loading: true,
      reconnectError: "HTTP 502: Auth proxy error: upstream 503",
    });
    await tick(1000);
    expect(result.current).toMatchObject({ signedIn: true, loading: false, reconnecting: false, reconnectError: null });
  });
});
