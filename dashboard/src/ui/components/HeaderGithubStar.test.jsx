import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderGithubStar } from "./HeaderGithubStar.jsx";
import { clearLocalApiAuthToken, getLocalApiAuthHeaders } from "../../lib/local-api-auth";

const LABELS = {
  "shared.github.star": "Star",
  "shared.github.stars_count": "GitHub Stars",
  "shared.github.star_aria": "Star on GitHub",
  "shared.github.open_github": "Open GitHub",
};

vi.mock("../../lib/copy", () => ({
  copy: (key) => LABELS[key] || key,
}));

vi.mock("../../lib/local-api-auth", () => ({
  getLocalApiAuthHeaders: vi.fn(async () => ({ "x-tokentracker-local-auth": "local-token" })),
  clearLocalApiAuthToken: vi.fn(),
}));

vi.mock("../../lib/native-bridge.js", () => ({
  isNativeApp: () => false,
}));

describe("HeaderGithubStar", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn(() => ({ matches: false }));
    vi.clearAllMocks();
    vi.spyOn(window, "open").mockImplementation(() => ({ opener: window }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("stars directly via local API when local GitHub auth is available and opens repo on subsequent click", async () => {
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (url === "/api/github-star" && (!init.method || init.method === "GET")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            repo: "xiufengsun/TokenTracker",
            starred: false,
            count: 120,
            canStar: true,
          }),
        };
      }
      if (url === "/api/github-star" && init.method === "POST") {
        expect(init.headers["x-tokentracker-local-auth"]).toBe("local-token");
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            ok: true,
            repo: "xiufengsun/TokenTracker",
            starred: true,
            count: 121,
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "Star on GitHub (120)" });
    const firstClickAllowed = fireEvent.click(link);
    expect(firstClickAllowed).toBe(false);

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "GitHub Stars (121)" })).toBeTruthy();
    });
    expect(screen.getByText("121")).toBeTruthy();
    expect(screen.queryByText("Starred")).toBeNull();
    expect(window.open).not.toHaveBeenCalled();

    // Once starred, clicking again should let the anchor navigate to GitHub.
    const secondClickAllowed = fireEvent.click(screen.getByRole("link", { name: "GitHub Stars (121)" }));
    expect(secondClickAllowed).toBe(true);
  });

  it("falls back to opening GitHub and disables local star when repeated 401 authorization fails", async () => {
    let postCalls = 0;
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (url === "/api/github-star" && (!init.method || init.method === "GET")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            repo: "xiufengsun/TokenTracker",
            starred: false,
            count: 88,
            canStar: true,
          }),
        };
      }
      if (url === "/api/github-star" && init.method === "POST") {
        postCalls += 1;
        return {
          ok: false,
          status: 401,
          headers: { get: () => "application/json" },
          json: async () => ({ code: "unauthorized" }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "Star on GitHub (88)" });
    fireEvent.click(link);

    await waitFor(() => {
      expect(window.open).toHaveBeenCalledWith("https://github.com/xiufengsun/TokenTracker", "_blank");
    });
    expect(clearLocalApiAuthToken).toHaveBeenCalledTimes(1);
    expect(getLocalApiAuthHeaders).toHaveBeenCalledTimes(2);
    expect(postCalls).toBe(2);

    // Subsequent click falls through directly to the repository link without retrying POST.
    const nextClickAllowed = fireEvent.click(screen.getByRole("link", { name: "Star on GitHub (88)" }));
    expect(nextClickAllowed).toBe(true);
    expect(postCalls).toBe(2);
  });

  it("exposes an explicit direct link when async fallback popup is blocked by the browser", async () => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (url === "/api/github-star" && (!init.method || init.method === "GET")) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            repo: "xiufengsun/TokenTracker",
            starred: false,
            count: 77,
            canStar: true,
          }),
        };
      }
      if (url === "/api/github-star" && init.method === "POST") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            ok: false,
            starred: false,
            reason: "request_failed",
            fallbackUrl: "https://github.com/xiufengsun/TokenTracker",
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "Star on GitHub (77)" });
    fireEvent.click(link);

    const fallbackLink = await screen.findByRole("link", { name: "Open GitHub (77)" });
    expect(screen.getByText("Open GitHub")).toBeTruthy();

    // Clicking the fallback link lets the anchor open GitHub directly.
    const directClickAllowed = fireEvent.click(fallbackLink);
    expect(directClickAllowed).toBe(true);
  });

  it("does not let a slower status read overwrite a newer star broadcast in another control", async () => {
    let resolveSlowGet;
    let getCount = 0;
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (url === "/api/github-star" && (!init.method || init.method === "GET")) {
        getCount += 1;
        if (getCount === 1) {
          return {
            ok: true,
            status: 200,
            headers: { get: () => "application/json" },
            json: async () => ({
              repo: "xiufengsun/TokenTracker",
              starred: false,
              count: 200,
              canStar: true,
            }),
          };
        }
        return new Promise((resolve) => {
          resolveSlowGet = () =>
            resolve({
              ok: true,
              status: 200,
              headers: { get: () => "application/json" },
              json: async () => ({
                repo: "xiufengsun/TokenTracker",
                starred: false,
                count: 200,
                canStar: true,
              }),
            });
        });
      }
      if (url === "/api/github-star" && init.method === "POST") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            ok: true,
            repo: "xiufengsun/TokenTracker",
            starred: true,
            count: 201,
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <div>
        <HeaderGithubStar />
        <HeaderGithubStar />
      </div>,
    );

    const firstReady = await screen.findByRole("link", { name: "Star on GitHub (200)" });
    fireEvent.click(firstReady);

    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "GitHub Stars (201)" })).toHaveLength(2);
    });

    // Resolve the second instance's older GET response; it must not revert the count.
    await act(async () => {
      resolveSlowGet();
    });
    expect(screen.getAllByRole("link", { name: "GitHub Stars (201)" })).toHaveLength(2);
  });

  it("coalesces clicks across controls without opening a second fallback", async () => {
    let posts = 0;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (_url, init = {}) => {
      if (init.method === "POST") {
        posts++;
        await waiting;
        return { ok: true, json: async () => ({ ok: true, starred: true, count: 201 }) };
      }
      return { ok: true, json: async () => ({ starred: false, canStar: true, count: 200 }) };
    }));
    render(<><HeaderGithubStar /><HeaderGithubStar /></>);
    const links = await screen.findAllByRole("link", { name: "Star on GitHub (200)" });
    fireEvent.click(links[0]);
    fireEvent.click(links[1]);
    release();
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "GitHub Stars (201)" })).toHaveLength(2);
    });
    expect(posts).toBe(1);
    expect(window.open).not.toHaveBeenCalled();
  });

  it("can fill a missing count after failure without reviving stale authorization", async () => {
    let gets = 0;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (_url, init = {}) => {
      if (init.method === "POST") return { ok: false, status: 403, json: async () => ({}) };
      if (++gets === 2) await waiting;
      return { ok: true, json: async () => ({ starred: false, canStar: true, count: 200 }) };
    }));
    render(<><HeaderGithubStar /><HeaderGithubStar /></>);
    fireEvent.click(await screen.findByRole("link", { name: "Star on GitHub (200)" }));
    await waitFor(() => expect(window.open).toHaveBeenCalledTimes(1));
    release();
    await waitFor(() => {
      expect(screen.getAllByRole("link", { name: "Star on GitHub (200)" })).toHaveLength(2);
    });
  });

  it("falls back to GitHub public API when local API is unavailable", async () => {
    const fetchMock = vi.fn(async (url) => {
      if (url === "/api/github-star") {
        return { ok: false, status: 404, headers: { get: () => "text/plain" }, json: async () => null };
      }
      if (url === "https://api.github.com/repos/xiufengsun/TokenTracker") {
        return { ok: true, status: 200, json: async () => ({ stargazers_count: 345 }) };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "Star on GitHub (345)" });
    const clickAllowed = fireEvent.click(link);
    expect(clickAllowed).toBe(true);
  });

  it("shows the GitHub icon and star count when this GitHub account already starred", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ starred: true, canStar: true, count: 500 }),
    })));

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "GitHub Stars (500)" });
    expect(screen.getByText("500")).toBeTruthy();
    expect(screen.queryByText("Star")).toBeNull();
    expect(link.querySelector("svg")).toBeTruthy();
    expect(fireEvent.click(link)).toBe(true);
    expect(window.open).not.toHaveBeenCalled();
  });

  it("holds a click that arrives before star status is known, then stars", async () => {
    let releaseGet;
    const gate = new Promise((resolve) => { releaseGet = resolve; });
    const fetchMock = vi.fn(async (url, init = {}) => {
      if (url === "/api/github-star" && init.method === "POST") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ ok: true, starred: true, count: 11 }),
        };
      }
      if (url === "/api/github-star") {
        await gate;
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ starred: false, canStar: true, count: 10 }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    expect(fireEvent.click(screen.getByRole("link", { name: "Star on GitHub" }))).toBe(false);
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    releaseGet();

    await waitFor(() => {
      expect(screen.getByRole("link", { name: "GitHub Stars (11)" })).toBeTruthy();
    });
    expect(window.open).not.toHaveBeenCalled();
  });

  it("still loads star status when reduced motion is requested", async () => {
    window.matchMedia = vi.fn(() => ({ matches: true }));
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ starred: false, canStar: true, count: 42 }),
    })));

    render(<HeaderGithubStar />);

    expect(await screen.findByRole("link", { name: "Star on GitHub (42)" })).toBeTruthy();
  });
});
