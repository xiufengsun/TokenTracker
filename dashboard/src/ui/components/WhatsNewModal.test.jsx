import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { LocaleProvider } from "../foundation/LocaleProvider.jsx";
import { setCopyLocale } from "../../lib/copy";
import { WhatsNewModal } from "./WhatsNewModal.jsx";
import { WhatsNewNotice } from "../../components/WhatsNewNotice.jsx";
import {
  MAX_INLINE_VERSIONS,
  RELEASES_PAGE_URL,
  SEEN_VERSION_STORAGE_KEY,
  partitionWhatsNewEntries,
} from "../../lib/whats-new.js";

const mockUseGlass = vi.fn(() => null);
vi.mock("../foundation/AppearanceProvider.jsx", () => ({
  useGlass: () => mockUseGlass(),
}));

function createMockGlassKit() {
  return {
    GlassButton: ({ material, className, children, ...props }) => (
      <button
        type="button"
        data-glass-host=""
        data-material={material}
        className={className}
        {...props}
      >
        {children}
      </button>
    ),
  };
}

function renderWithLocale(ui, locale = "en") {
  window.localStorage.setItem("tokentracker-locale", locale);
  setCopyLocale(locale);
  return render(<LocaleProvider>{ui}</LocaleProvider>);
}

function makeRelease(version, summary, extra = {}) {
  return {
    version,
    tagName: `v${version}`,
    publishedAt: "2026-12-14T14:58:27Z",
    htmlUrl: `https://github.com/xiufengsun/TokenTracker/releases/tag/v${version}`,
    summary,
    items: [],
    moreItemsCount: 0,
    hasNotes: true,
    ...extra,
  };
}

describe("WhatsNewModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    delete window.chrome;
    delete window.webkit;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    mockUseGlass.mockReturnValue(null);
    delete window.chrome;
    delete window.webkit;
  });

  it("keeps a plain header without a decorative badge icon", () => {
    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={[makeRelease("1.5.57", "Release notes")]}
        updatedTo="1.5.57"
        currentVersion="1.5.57"
      />,
    );

    const title = screen.getByText("Updated to v1.5.57");
    const header = title.closest(".border-b");
    expect(header).toBeTruthy();
    // Only the close control should contribute an SVG in the fixed header.
    expect(header.querySelectorAll("svg")).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    // Title row is compact; close is absolutely centered on the title line, not the whole header.
    expect(header.className).toContain("py-3");
    expect(header.className).not.toContain("items-start");
    const close = screen.getByRole("button", { name: "Close" });
    expect(close.className).toContain("absolute");
    expect(close.className).toContain("-translate-y-1/2");
  });

  it("centers timeline dots on each version heading in the recent-updates view", () => {
    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={[
          makeRelease("1.5.57", "Latest"),
          makeRelease("1.5.56", "Previous"),
        ]}
        currentVersion="1.5.57"
      />,
    );

    const heading = screen.getByText("v1.5.57");
    expect(heading.tagName).toBe("H3");
    const dot = heading.querySelector("[data-whats-new-timeline-dot]");
    expect(dot).toBeTruthy();
    expect(dot.className).toContain("top-1/2");
    expect(dot.className).toContain("-translate-y-[calc(50%+1px)]");
    expect(dot.className).not.toContain("top-2");
  });

  it("keeps the secondary footer action off Liquid Glass while the primary stays on the kit", () => {
    mockUseGlass.mockReturnValue(createMockGlassKit());
    try {
      renderWithLocale(
        <WhatsNewModal
          open
          onClose={vi.fn()}
          entries={[makeRelease("1.5.57", "Release notes")]}
          updatedTo="1.5.57"
        />,
      );

      const viewAll = screen.getByRole("button", { name: /View all releases/i });
      const gotIt = screen.getByRole("button", { name: "Got it" });
      expect(gotIt).toHaveAttribute("data-glass-host");
      expect(viewAll).not.toHaveAttribute("data-glass-host");
      // Plain text control — no filled capsule / border container.
      expect(viewAll.className).not.toContain("tt-filled-secondary");
      expect(viewAll.className).toContain("tt-text-action");
      expect(viewAll.className).toContain("text-sm");
      expect(viewAll.querySelector("svg")).toBeNull();
    } finally {
      mockUseGlass.mockReturnValue(null);
    }
  });

  it("renders post-update title without a since subtitle, version entries, and dismiss action", () => {
    const onClose = vi.fn();
    const entries = [
      makeRelease("1.5.56", "Fix the Liquid Glass dark-mode styles."),
      makeRelease("1.5.55", "Fix glass dropdown options wrapping."),
    ];

    renderWithLocale(
      <WhatsNewModal
        open
        onClose={onClose}
        entries={entries}
        updatedTo="1.5.56"
        since="1.5.54"
        currentVersion="1.5.56"
      />,
    );

    expect(screen.getByText("Updated to v1.5.56")).toBeInTheDocument();
    expect(screen.queryByText("What changed since v1.5.54")).not.toBeInTheDocument();
    expect(screen.getByText("v1.5.56")).toBeInTheDocument();
    expect(screen.getByText("v1.5.55")).toBeInTheDocument();
    expect(screen.getByText("Fix the Liquid Glass dark-mode styles.")).toBeInTheDocument();
    expect(screen.getByText("Fix glass dropdown options wrapping.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Got it" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides the repeated version heading and date when the post-update body lists only the titled version", () => {
    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={[
          makeRelease("1.5.57", "", {
            items: [{ type: "new", text: "Show Doubao subscription credit windows" }],
          }),
        ]}
        updatedTo="1.5.57"
        currentVersion="1.5.57"
      />,
    );

    expect(screen.getByText("Updated to v1.5.57")).toBeInTheDocument();
    expect(screen.queryByText("v1.5.57")).not.toBeInTheDocument();
    expect(screen.queryByText("Dec 14")).not.toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Details$/i })).not.toBeInTheDocument();
    const item = screen.getByText("Show Doubao subscription credit windows");
    const list = item.closest("ul");
    expect(list.className).not.toContain("mt-2");
    expect(screen.getByText("View all releases")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Got it" })).toBeInTheDocument();
  });

  it("keeps version headings in the recent-updates view even for a single version", () => {
    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={[makeRelease("1.5.57", "Release notes")]}
        currentVersion="1.5.57"
      />,
    );

    expect(screen.getByText("v1.5.57")).toBeInTheDocument();
  });

  it("renders structured items as plain bullet rows without type badges, plus the more-items link", () => {
    const entries = [
      makeRelease("1.5.41", "", {
        items: [
          { type: "new", text: "dashboard: add release notes dialog", prNumber: "1301" },
          { type: "fix", text: "cursor: preserve usage export diagnostics", prNumber: "1222" },
          { type: "improve", text: "sync: speed up cursor replay" },
        ],
        moreItemsCount: 3,
      }),
    ];

    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={entries}
        updatedTo="1.5.41"
      />,
    );

    for (const label of ["New", "Fix", "Improved"]) {
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    }
    expect(screen.getByText(/dashboard: add release notes dialog/)).toBeInTheDocument();
    expect(screen.getByText(/cursor: preserve usage export diagnostics/)).toBeInTheDocument();
    expect(screen.getByText(/sync: speed up cursor replay/)).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      const bullet = row.querySelector("[data-whats-new-bullet]");
      expect(bullet).toBeTruthy();
      expect(bullet.className).toContain("bg-current");
      expect(bullet.className).toContain("rounded-full");
    }
    expect(screen.getByText("+3 more in release details")).toBeInTheDocument();
  });

  it("caps inline versions at MAX_INLINE_VERSIONS and renders a GitHub Releases hyperlink for overflow", () => {
    const entries = Array.from({ length: 11 }, (_, idx) =>
      makeRelease(`1.5.${56 - idx}`, `Release highlights for 1.5.${56 - idx}.`),
    );
    const { visibleEntries, overflowCount } = partitionWhatsNewEntries(entries);
    expect(visibleEntries).toHaveLength(MAX_INLINE_VERSIONS);
    expect(overflowCount).toBe(3);

    const openSpy = vi.spyOn(window, "open").mockImplementation(() => {
      return null;
    });

    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={entries}
        updatedTo="1.5.56"
        since="1.5.45"
      />,
    );

    expect(screen.getByText("v1.5.56")).toBeInTheDocument();
    expect(screen.getByText("v1.5.49")).toBeInTheDocument();
    expect(screen.queryByText("v1.5.48")).not.toBeInTheDocument();
    expect(screen.getByText("3 earlier version(s) not shown")).toBeInTheDocument();

    const overflowLink = screen.getByRole("link", { name: /View all releases on GitHub/i });
    expect(overflowLink).toHaveAttribute("href", RELEASES_PAGE_URL);
    fireEvent.click(overflowLink);
    expect(openSpy).toHaveBeenCalledWith(RELEASES_PAGE_URL, "_blank", "noopener,noreferrer");
  });

  it("routes external release links through the native Windows WebView2 bridge when available", () => {
    const postMessage = vi.fn();
    window.chrome = { webview: { postMessage } };

    const entries = [makeRelease("1.5.56", "Fix dark-mode glass inputs.")];
    const onClose = vi.fn();

    renderWithLocale(
      <WhatsNewModal
        open
        onClose={onClose}
        entries={entries}
        updatedTo="1.5.56"
      />,
    );

    expect(screen.queryByRole("button", { name: /^Details$/i })).not.toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /View all releases/i }));
    expect(postMessage).toHaveBeenCalledWith(
      JSON.stringify({
        type: "action",
        name: "openURL",
        value: RELEASES_PAGE_URL,
      }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows retry and releases fallback when fetching release notes fails", () => {
    const onRetry = vi.fn();
    renderWithLocale(
      <WhatsNewModal
        open
        onClose={vi.fn()}
        entries={[]}
        updatedTo="1.5.56"
        fetchError
        onRetry={onRetry}
      />,
    );

    expect(screen.getByText("Couldn't load release notes")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});

describe("WhatsNewNotice", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    delete window.chrome;
    delete window.webkit;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("opens automatically after an upgrade and acknowledges on close", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        calls.push({ url: String(url), method: init?.method || "GET", body: init?.body });
        if (String(url).startsWith("/functions/tokentracker-whats-new?")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              currentVersion: "1.5.56",
              seenVersion: "1.5.54",
              shouldPrompt: true,
              isFreshInstall: false,
              releasesUrl: RELEASES_PAGE_URL,
              entries: [
                makeRelease("1.5.56", "Fix dark-mode glass inputs."),
                makeRelease("1.5.55", "Fix glass dropdown wrapping."),
              ],
              totalMatching: 2,
              fetchError: false,
            }),
          };
        }
        if (String(url) === "/api/local-auth") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ token: "local-test-token" }),
          };
        }
        if (String(url) === "/functions/tokentracker-whats-new/ack") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, seenVersion: "1.5.56" }),
          };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    renderWithLocale(<WhatsNewNotice />);

    await waitFor(() => {
      expect(screen.getByText("Updated to v1.5.56")).toBeInTheDocument();
    });
    expect(screen.queryByText("What changed since v1.5.54")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Got it" }));

    await waitFor(() => {
      expect(calls.some((c) => c.url === "/functions/tokentracker-whats-new/ack")).toBe(true);
    });
    expect(window.localStorage.getItem(SEEN_VERSION_STORAGE_KEY)).toBe("1.5.56");
  });

  it("silently records fresh installs without showing the modal", async () => {
    const calls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        calls.push({ url: String(url), method: init?.method || "GET" });
        if (String(url).startsWith("/functions/tokentracker-whats-new?")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              currentVersion: "1.5.56",
              seenVersion: null,
              shouldPrompt: false,
              isFreshInstall: true,
              releasesUrl: RELEASES_PAGE_URL,
              entries: [],
              totalMatching: 0,
              fetchError: false,
            }),
          };
        }
        if (String(url) === "/api/local-auth") {
          return { ok: true, status: 200, json: async () => ({ token: "local-test-token" }) };
        }
        if (String(url) === "/functions/tokentracker-whats-new/ack") {
          return { ok: true, status: 200, json: async () => ({ ok: true, seenVersion: "1.5.56" }) };
        }
        throw new Error(`Unexpected fetch: ${url}`);
      }),
    );

    renderWithLocale(<WhatsNewNotice />);

    await waitFor(() => {
      expect(calls.some((c) => c.url === "/functions/tokentracker-whats-new/ack")).toBe(true);
    });
    expect(screen.queryByText(/Updated to/)).not.toBeInTheDocument();
  });

  it("renders bundled Chinese summaries offline when local API skips remote fetch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        if (String(url).startsWith("/functions/tokentracker-whats-new?")) {
          expect(String(url)).toContain("bundled=");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              currentVersion: "1.5.56",
              seenVersion: "1.5.54",
              shouldPrompt: true,
              isFreshInstall: false,
              releasesUrl: RELEASES_PAGE_URL,
              entries: [],
              totalMatching: 0,
              fetchError: false,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }),
    );

    renderWithLocale(<WhatsNewNotice />, "zh");

    await waitFor(() => {
      expect(screen.getByText("已更新到 v1.5.56")).toBeInTheDocument();
    });
    expect(screen.queryByText("自 v1.5.54 以来的更新")).not.toBeInTheDocument();
    expect(screen.getByText(/修复深色模式下液态玻璃输入框底色和浅色边框残留的问题/)).toBeInTheDocument();
    expect(screen.getByText(/修复深色模式下液态玻璃按钮、菜单和启动加载页发白的问题/)).toBeInTheDocument();
  });
});
