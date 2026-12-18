import React from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copy, getCopyLocale, setCopyLocale } from "../lib/copy";
import { WrappedLink } from "./WrappedLink.jsx";

const source = vi.hoisted(() => ({ scope: "account" }));
vi.mock("../hooks/use-wrapped-report", () => ({ useWrappedSource: () => source }));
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
  source.scope = "account";
  setCopyLocale("zh-TW");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem("tokentracker_native_app");
  setCopyLocale(originalLocale);
});

it("keeps ordinary browser navigation in the router even with a remembered desktop flag", () => {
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
    value: window.location.origin + medal + "&lang=zh-TW&scope=account",
  });
  expect(onReview).toHaveBeenCalledTimes(1);
  expect(path()).toBe("/dashboard");
  expect(open).not.toHaveBeenCalled();
});

it("sends a local calendar through the dedicated Linux command, never OAuth", () => {
  source.scope = "local";
  setCopyLocale("de");
  const invoke = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  fireEvent.click(mount(review + "&year=invalid&scene=57"));
  expect(invoke).toHaveBeenCalledTimes(1);
  expect(invoke).toHaveBeenCalledWith("open_wrapped", {
    query: "from=dashboard&lang=de&scope=local",
  });
  expect(path()).toBe("/dashboard");
});

it("falls back to the in-app film if an older Linux build rejects the command", async () => {
  const invoke = vi.fn().mockRejectedValue(new Error("Unknown command"));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  fireEvent.click(mount());
  expect(invoke).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(path()).toBe(review));
});

it("keeps the original route on a synchronous bridge failure or pending sign-in", () => {
  const post = vi.fn(() => { throw new Error("unavailable"); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  mac(post);
  fireEvent.click(mount());
  expect(path()).toBe(review);
  cleanup();
  source.scope = "loading";
  fireEvent.click(mount(medal));
  expect(path()).toBe(medal);
  expect(post).toHaveBeenCalledTimes(1);
});
