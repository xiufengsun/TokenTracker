import React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HeaderGithubStar } from "./HeaderGithubStar.jsx";

vi.mock("../../lib/copy", () => ({
  copy: (key) => {
    if (key === "shared.github.star") return "Star";
    if (key === "shared.github.starred") return "Starred";
    return key;
  },
}));

vi.mock("../../lib/local-api-auth", () => ({
  getLocalApiAuthHeaders: vi.fn(async () => ({ "x-tokentracker-local-auth": "local-token" })),
  clearLocalApiAuthToken: vi.fn(),
}));

describe("HeaderGithubStar", () => {
  beforeEach(() => {
    window.matchMedia = vi.fn(() => ({ matches: false }));
    vi.spyOn(window, "open").mockImplementation(() => null);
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
      expect(screen.getByRole("link", { name: "Starred on GitHub (121)" })).toBeTruthy();
    });
    expect(screen.getByText("Starred")).toBeTruthy();
    expect(window.open).not.toHaveBeenCalled();

    // Once starred, clicking again should let the anchor navigate to GitHub.
    const secondClickAllowed = fireEvent.click(screen.getByRole("link", { name: "Starred on GitHub (121)" }));
    expect(secondClickAllowed).toBe(true);
  });

  it("falls back to opening GitHub when local star mutation fails", async () => {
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
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({
            ok: false,
            starred: false,
            reason: "unauthorized",
            fallbackUrl: "https://github.com/xiufengsun/TokenTracker",
          }),
        };
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<HeaderGithubStar />);

    const link = await screen.findByRole("link", { name: "Star on GitHub (88)" });
    fireEvent.click(link);

    await waitFor(() => {
      expect(window.open).toHaveBeenCalledWith(
        "https://github.com/xiufengsun/TokenTracker",
        "_blank",
        "noopener,noreferrer",
      );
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
});
