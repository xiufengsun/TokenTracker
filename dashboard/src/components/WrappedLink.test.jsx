import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copy, getCopyLocale, setCopyLocale } from "../lib/copy";
import { WrappedLink } from "./WrappedLink.jsx";

const source = vi.hoisted(() => ({
  production: false,
}));
vi.mock("../lib/host-mode", () => ({ isProductionHost: () => source.production }));
const originalLocale = getCopyLocale();
const review = "/wrapped?from=dashboard";
const medal = "/wrapped?year=2026&from=achievements&scene=6";

function Page({ to, onClick }) {
  const { pathname, search } = useLocation();
  return <>
    <WrappedLink to={to} onClick={onClick}>{copy("wrapped.open")}</WrappedLink>
    <output>{pathname + search}</output>
  </>;
}

function mount(to = review, onClick) {
  render(<MemoryRouter initialEntries={["/dashboard"]}><Page to={to} onClick={onClick} /></MemoryRouter>);
  return screen.getByRole("link");
}

const path = () => screen.getByRole("status").textContent;
const mac = (postMessage) => vi.stubGlobal("webkit", { messageHandlers: { nativeBridge: { postMessage } } });

beforeEach(() => {
  source.production = false;
  setCopyLocale("zh-TW");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem("tokentracker_native_app");
  setCopyLocale(originalLocale);
});

it("keeps in-site router navigation when already on tokentracker.cc", () => {
  source.production = true;
  localStorage.setItem("tokentracker_native_app", "1");
  const open = vi.spyOn(window, "open");
  fireEvent.click(mount(medal));
  expect(path()).toBe(medal);
  expect(open).not.toHaveBeenCalled();
});

it.each(["mac", "windows"])("hands off only approved view options on %s in the click turn", (platform) => {
  const post = vi.fn();
  const onReview = vi.fn();
  const open = vi.spyOn(window, "open");
  if (platform === "mac") mac(post);
  else {
    vi.stubGlobal("chrome", { webview: { postMessage: post } });
    localStorage.setItem("tokentracker_native_app", "1");
  }
  fireEvent.click(mount(medal + "&scope=local&user_id=private&handle=private&app=1#other", onReview));
  expect(post).toHaveBeenCalledTimes(1);
  const message = post.mock.calls[0][0];
  expect(platform === "mac" ? message : JSON.parse(message)).toEqual({
    type: "action", name: "openURL",
    value: "https://www.tokentracker.cc" + medal + "&lang=zh-TW",
  });
  expect(onReview).toHaveBeenCalledTimes(1);
  expect(path()).toBe("/dashboard");
  expect(open).not.toHaveBeenCalled();
});

it.each(["linux", "browser"])("uses the official HTTPS link from a local %s dashboard", platform => {
  const invoke = vi.fn();
  if (platform === "linux") vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  setCopyLocale("de");
  const link = mount(review + "&year=invalid&scene=57&handle=alice&account=private");
  expect(link.href).toBe("https://www.tokentracker.cc/wrapped?from=dashboard&lang=de");
  expect(link.target).toBe("_blank");
  expect(link.rel).toBe("noopener noreferrer");
  expect(invoke).not.toHaveBeenCalled();
});

it("still opens the hosted web link on desktop even when offline", () => {
  const post = vi.fn();
  mac(post);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  fireEvent.click(mount(medal));
  expect(post).toHaveBeenCalledWith({
    type: "action",
    name: "openURL",
    value: "https://www.tokentracker.cc" + medal + "&lang=zh-TW",
  });
  expect(path()).toBe("/dashboard");
});
