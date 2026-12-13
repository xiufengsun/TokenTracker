import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppearanceProvider, APPEARANCE_KEY, GlassScope, useAppearance, useGlass } from "./AppearanceProvider.jsx";

vi.mock("./glass-kit.js", () => ({ GlassButton: () => null }));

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

  it("handles changes from another window and resetting storage", async () => {
    localStorage.setItem(APPEARANCE_KEY, "unexpected");
    mount();
    await expectAppearance("glass");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_KEY, newValue: "classic" })));
    await expectAppearance("classic");
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: null })));
    await expectAppearance("glass");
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
