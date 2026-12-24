import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACCOUNT_USAGE_REFRESH_INTERVAL_MS as interval,
  startAccountUsageAutoRefresh,
} from "./account-usage-auto-refresh";

describe("account dashboard auto-refresh", () => {
  let stop: (() => void) | undefined;
  let visibility: DocumentVisibilityState;
  const setVisibility = (state: DocumentVisibilityState) => {
    visibility = state;
    document.dispatchEvent(new Event("visibilitychange"));
  };

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  });
  afterEach(() => {
    stop?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("polls an idle but visible second monitor every five minutes without an extra mount read", async () => {
    const refresh = vi.fn(async () => {});
    stop = startAccountUsageAutoRefresh(refresh, vi.fn());
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(299_999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(13);
  });

  it("does not poll while hidden and catches up just once on returning", async () => {
    const refresh = vi.fn(async () => {});
    stop = startAccountUsageAutoRefresh(refresh, vi.fn());
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(interval * 3);
    window.dispatchEvent(new Event("focus"));
    expect(refresh).not.toHaveBeenCalled();
    setVisibility("visible");
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("does not overlap slow reads or rearm after stopping during a read", async () => {
    let settle!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { settle = resolve; }));
    stop = startAccountUsageAutoRefresh(refresh, vi.fn());
    await vi.advanceTimersByTimeAsync(interval);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(refresh).toHaveBeenCalledTimes(1);
    stop();
    settle();
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(interval * 2);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("retries on the usual cadence after an error, not on every focus", async () => {
    const error = new Error("offline");
    const refresh = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const onError = vi.fn();
    stop = startAccountUsageAutoRefresh(refresh, onError);
    await vi.advanceTimersByTimeAsync(interval);
    expect(onError).toHaveBeenCalledWith(error);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(interval - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
