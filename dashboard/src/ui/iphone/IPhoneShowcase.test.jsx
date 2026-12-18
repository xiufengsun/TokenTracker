import React from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copy, setCopyLocale } from "../../lib/copy";
import { MAC_DMG_URL, WIN_SETUP_URL } from "../../lib/config";
import { DownloadButtons } from "../marketing/v3/DownloadButtons.jsx";
import { IPhoneShowcase } from "./IPhoneShowcase.jsx";

const store = vi.hoisted(() => ({ url: null }));

vi.mock("../../lib/config", async (original) => ({
  ...await original(),
  get IPHONE_STORE_URL() { return store.url; },
}));

function device(userAgent) {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
}

function renderCTAs() {
  return render(<>
    <DownloadButtons source="hero" copy={copy} githubLabel={copy("landing.cta.secondary")} />
    <IPhoneShowcase source="landing" />
  </>);
}

beforeEach(() => {
  setCopyLocale("en");
  store.url = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setCopyLocale("en");
});

describe("iPhone acquisition", () => {
  it.each(["en", "zh-CN", "zh-TW", "ja", "ko", "fr", "de"])("keeps the product name intact in %s", (locale) => {
    setCopyLocale(locale);
    expect(copy("landing.meta.og_site_name")).toBe("TokenTracker");
    expect(copy("landing.v2.install.os_iphone")).toBe("TokenTracker APP");
    expect(copy("iphone.details")).toContain("TokenTracker APP");
  });

  it.each([
    ["Macintosh; Intel Mac OS X", "landing.v2.install.mac_cta", MAC_DMG_URL],
    ["Windows NT 10.0; Win64; x64", "landing.v2.install.win_cta", WIN_SETUP_URL],
  ])("keeps the native installer and points to the demo on %s", (ua, key, href) => {
    device(ua);
    renderCTAs();
    expect(screen.getByRole("link", { name: copy(key) })).toHaveAttribute("href", href);
    expect(screen.getByRole("link", { name: "TokenTracker APP" })).toHaveAttribute("href", "#app");
    expect(screen.getByRole("img", { name: copy("iphone.scan_preview") })).toBeVisible();
    expect(screen.getByText(copy("iphone.coming"))).toBeVisible();
    expect(screen.queryByText(copy("iphone.download"))).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: copy("iphone.details") })).toHaveAttribute("href", "/app");
  });

  it("offers a preview on iPhone without showing a QR code or an unavailable store link", () => {
    device("iPhone; CPU iPhone OS 26_0 like Mac OS X");
    renderCTAs();
    expect(screen.getByRole("link", { name: copy("iphone.preview") })).toHaveAttribute("href", "#app");
    expect(screen.queryByRole("img", { name: copy("iphone.scan_preview") })).toBeNull();
    expect(screen.queryByText(copy("iphone.download"))).toBeNull();
  });

  it("sends both iPhone CTAs directly to the configured App Store listing", () => {
    device("iPhone; CPU iPhone OS 26_0 like Mac OS X");
    store.url = "https://apps.apple.com/app/id1234567890";
    renderCTAs();
    const links = screen.getAllByRole("link", { name: copy("iphone.download") });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link).toHaveAttribute("href", store.url);
      expect(link).not.toHaveAttribute("target");
    }
    expect(screen.queryByRole("img", { name: copy("iphone.scan_download") })).toBeNull();
    expect(screen.queryByText(copy("iphone.coming"))).toBeNull();
  });

  it("pairs a scannable download with an external link for desktop users", () => {
    store.url = "https://apps.apple.com/app/id1234567890";
    render(<IPhoneShowcase source="page" />);
    expect(screen.getByRole("img", { name: copy("iphone.scan_download") })).toBeVisible();
    expect(screen.getByRole("link", { name: copy("iphone.download") })).toHaveAttribute("href", store.url);
    expect(screen.queryByText(copy("iphone.coming"))).toBeNull();
  });

  it("changes scenes automatically, supports pause and keeps manual controls usable", () => {
    const { container } = render(<IPhoneShowcase source="page" />);
    const controls = within(screen.getByRole("group", { name: copy("iphone.demo") }));
    fireEvent.animationEnd(container.querySelector(".tt-iphone-progress"));
    expect(controls.getByRole("button", { pressed: true })).toHaveTextContent(copy("iphone.limits"));
    fireEvent.click(controls.getByRole("button", { name: copy("iphone.pause") }));
    expect(screen.getByRole("region")).toHaveAttribute("data-playing", "false");
    fireEvent.click(controls.getByRole("button", { name: copy("iphone.widgets") }));
    expect(controls.getByRole("button", { pressed: true })).toHaveTextContent(copy("iphone.widgets"));
    expect(container.querySelector(".tt-phone-screen [data-active=true]")).toHaveAttribute("src", "/iphone-app/widgets-en.webp");
    fireEvent.click(controls.getByRole("button", { name: copy("iphone.play") }));
    expect(screen.getByRole("region")).toHaveAttribute("data-playing", "true");
  });

  it("keeps the Chinese screens and swipe navigation available with animation disabled", () => {
    setCopyLocale("zh-CN");
    const { container } = render(<IPhoneShowcase source="page" animate={false} />);
    expect(screen.queryByRole("button", { name: copy("iphone.pause") })).toBeNull();
    const stage = container.querySelector(".tt-phone-stage");
    fireEvent.touchStart(stage, { touches: [{ clientX: 200, clientY: 50 }] });
    fireEvent.touchEnd(stage, { changedTouches: [{ clientX: 300, clientY: 55 }] });
    expect(stage.querySelector("[data-active=true]")).toHaveAttribute("src", "/iphone-app/orbit-zh.webp");
    expect(screen.getByRole("button", { pressed: true })).toHaveTextContent(copy("iphone.share"));
  });
});
