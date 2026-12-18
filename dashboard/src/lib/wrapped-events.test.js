import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-19T00:00:00Z"));
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("counts one new signup after a real entry, never an existing login or late return", async () => {
  const { wrappedEvent, wrappedSignup, enableWrappedEvents } = await import("./wrapped-events");
  const send = vi.fn();
  const visitor = { createdAt: "2026-12-19T00:01:00Z", emailVerified: true };
  wrappedEvent("create_click", "share");
  enableWrappedEvents("web", send);
  wrappedSignup({createdAt: "2026-12-17T00:00:00Z"});
  wrappedEvent("create_click", "homepage");
  vi.advanceTimersByTime(70000);
  wrappedSignup({...visitor,emailVerified:false});
  expect(send).toHaveBeenCalledTimes(2);
  wrappedSignup(visitor);
  wrappedSignup(visitor);
  expect(send).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenLastCalledWith({ action: "signup", shell: "web", source: "share" });
  vi.advanceTimersByTime(7 * 86400000);
  wrappedSignup({createdAt:new Date().toISOString()});
  expect(send).toHaveBeenCalledTimes(3);
});

it("does not expose a link, identity or URL to either analytics endpoint", async () => {
  const { anonymousCapture, enableWrappedEvents, listenToFilm } = await import("./wrapped-events");
  const request = vi.fn().mockResolvedValue({});
  vi.stubGlobal("fetch", request);
  enableWrappedEvents("web", anonymousCapture("https://example.test", "public-test"));
  const frame = { contentWindow: window };
  const unbind = listenToFilm(frame, true);
  const click = (action, source, origin) => window.dispatchEvent(new MessageEvent("message", {
    source, origin, data: { ttWrapped: action, url: "private", handle: "private" },
  }));
  click("signup", window, "null");
  click("github_click", null, "null");
  click("github_click", window, location.origin);
  expect(request).not.toHaveBeenCalled();
  click("github_click", window, "null");
  unbind();
  click("github_click", window, "null");
  expect(request).toHaveBeenCalledTimes(2);
  for (const [,init] of request.mock.calls) {
    expect(init.credentials).toBe("omit");
    expect(init.referrerPolicy).toBe("no-referrer");
    expect(init.body).not.toContain("private");
  }
  expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({action:"github_click",source:"share",shell:"web"});
  expect(JSON.parse(request.mock.calls[1][1].body).event).toBe("wrapped_github_click");
});
