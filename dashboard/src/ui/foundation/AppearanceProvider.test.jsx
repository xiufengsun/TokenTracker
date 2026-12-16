import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeGlassCanvas } from "./glass-health.js";
import { AppearanceProvider, APPEARANCE_KEY, GlassScope, useAppearance, useGlass } from "./AppearanceProvider.jsx";

vi.mock("./glass-kit.js", () => ({ GlassButton: () => null, warmGlassShaders: async () => {} }));

function Probe() {
  const { appearance, setAppearance } = useAppearance();
  const kit = useGlass();
  return (
    <button
      type="button"
      data-kit={Boolean(kit)}
      aria-pressed={appearance === "glass"}
      onClick={() => setAppearance(appearance === "classic" ? "glass" : "classic")}
    />
  );
}

const button = () => screen.getByRole("button");
function mount() {
  return render(<AppearanceProvider><Probe /></AppearanceProvider>);
}
const expectAppearance = (name) => waitFor(() => {
  expect(document.documentElement.dataset.appearance).toBe(name);
  expect(button()).toHaveAttribute("data-kit", String(name === "glass"));
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class {});
  vi.stubGlobal("IntersectionObserver", class {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("appearance preference", () => {
  it("starts with glass, removes it immediately and respects classic on reload", async () => {
    const view = mount();
    await expectAppearance("glass");
    fireEvent.click(button());
    expect(button()).toHaveAttribute("data-kit", "false");
    expect(localStorage.getItem(APPEARANCE_KEY)).toBe("classic");
    view.unmount();
    mount();
    await expectAppearance("classic");
    fireEvent.click(button());
    await expectAppearance("glass");
  });

  it("does not replace a focused field when the glass chunk arrives mid-edit", async () => {
    render(
      <AppearanceProvider>
        <Probe />
        <input autoFocus defaultValue="搜索" />
        <input />
      </AppearanceProvider>,
    );
    const [first, second] = screen.getAllByRole("textbox");
    first.setSelectionRange(1, 2);
    await act(async () => { await import("./glass-kit.js"); });
    expect(first).toHaveFocus();
    expect(first.selectionStart).toBe(1);
    expect(button()).toHaveAttribute("data-kit", "false");
    second.focus();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(second).toHaveFocus();
    expect(button()).toHaveAttribute("data-kit", "false");
    second.blur();
    await expectAppearance("glass");
  });

  it("handles changes from another window and resetting storage", async () => {
    localStorage.setItem(APPEARANCE_KEY, "unexpected");
    mount();
    await expectAppearance("glass");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_KEY, newValue: "classic" })));
    await expectAppearance("classic");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    await expectAppearance("glass");
  });

  it("retries a discarded surface engine only when glass is explicitly re-enabled", async () => {
    mount();
    await expectAppearance("glass");
    const canvas = document.createElement("canvas");
    observeGlassCanvas(canvas, "surface");
    try {
      act(() => canvas.dispatchEvent(new Event("webglcontextlost")));
      await expectAppearance("classic");
      expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
      fireEvent.click(button());
      await expectAppearance("classic");
      fireEvent.click(button());
      await expectAppearance("glass");
    } finally {
      act(() => canvas.dispatchEvent(new Event("webglcontextrestored")));
    }
  });

  it("works in memory if access to persistent storage is blocked", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error(); });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error(); });
    mount();
    await expectAppearance("glass");
    fireEvent.click(button());
    await expectAppearance("classic");
  });

  it("keeps working with the original controls when observers are unavailable", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    mount();
    expect(button()).toHaveAttribute("data-kit", "false");
    expect(localStorage.getItem(APPEARANCE_KEY)).toBeNull();
  });

  it("does not mount a renderer for hidden settings panels", async () => {
    render(
      <AppearanceProvider>
        <Probe />
        <GlassScope active={false}><Probe /></GlassScope>
      </AppearanceProvider>,
    );
    const [visible, hidden] = screen.getAllByRole("button");
    await waitFor(() => expect(visible).toHaveAttribute("data-kit", "true"));
    expect(hidden).toHaveAttribute("data-kit", "false");
  });

  it("keeps classic controls while a capable host is slow to reply on a new port", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: { postMessage: vi.fn() } } });
    vi.stubGlobal("__TOKENTRACKER_NATIVE_APPEARANCE__", true);
    try {
      mount();
      act(() => window.dispatchEvent(new CustomEvent("native:settings", { detail: { locale: "en" } })));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(button()).toHaveAttribute("data-kit", "false");
      act(() => window.dispatchEvent(new CustomEvent("native:settings", { detail: { appearance: "classic" } })));
      expect(localStorage.getItem(APPEARANCE_KEY)).toBe("classic");
      expect(button()).toHaveAttribute("data-kit", "false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows an older desktop host without an appearance response to use glass", async () => {
    vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: { postMessage: vi.fn() } } });
    mount();
    await expectAppearance("glass");
  });

  it.each(["mac", "windows"])("restores the native %s preference on a new origin without echoing it", async (platform) => {
    const postMessage = vi.fn();
    if (platform === "mac") {
      vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: { postMessage } } });
    } else {
      vi.stubGlobal("chrome", { webview: { postMessage } });
      localStorage.setItem("tokentracker_native_app", "1");
    }
    mount();
    const calls = () => postMessage.mock.calls.map(([message]) => typeof message === "string" ? JSON.parse(message) : message);
    expect(calls()).toContainEqual({ type: "getSettings" });
    act(() => window.dispatchEvent(new CustomEvent("native:settings", { detail: { appearance: "classic" } })));
    await expectAppearance("classic");
    expect(calls().filter((message) => message.type === "setSetting")).toHaveLength(0);
    fireEvent.click(button());
    await expectAppearance("glass");
    expect(calls()).toContainEqual({ type: "setSetting", key: "appearance", value: "glass" });
  });
});
