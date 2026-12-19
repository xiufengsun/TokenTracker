/** @vitest-environment jsdom */
/** @vitest-environment-options {"url":"http://127.0.0.1:17680/auth/callback?insforge_code=test-code&app=1"} */
import React from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { copy } from "../lib/copy";
import { NativeAuthCallbackPage } from "./NativeAuthCallbackPage.jsx";

const auth = vi.hoisted(() => {
  // WebView2 installs this before the callback module captures the code.
  vi.stubGlobal("webkit", { messageHandlers: { nativeOAuth: { postMessage: vi.fn() } } });
  return { signedIn: false, loading: true };
});
vi.mock("../contexts/InsforgeAuthContext.jsx", () => ({ useInsforgeAuth: () => auth }));
vi.mock("../hooks/useLocale.js", () => ({ useLocale: () => ({ resolvedLocale: "en" }) }));

const postMessage = vi.fn();
const page = () => (
  <MemoryRouter initialEntries={["/auth/callback"]}>
    <Routes>
      <Route path="/auth/callback" element={<NativeAuthCallbackPage />} />
      <Route path="/dashboard" element={<div data-testid="dashboard" />} />
      <Route path="/wrapped" element={<div data-testid="wrapped" />} />
    </Routes>
  </MemoryRouter>
);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("chrome", { webview: { postMessage } });
  vi.stubGlobal("fetch", vi.fn());
  // The SDK removes the URL parameter before React renders.
  window.history.replaceState({}, "", "/auth/callback?app=1");
  auth.loading = true;
  auth.signedIn = false;
});

afterEach(() => {
  cleanup();
  postMessage.mockClear();
  sessionStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("waits for the session even when the exchange outlasts the failure timer", () => {
  const view = render(page());
  act(() => vi.advanceTimersByTime(30_000));
  expect(fetch).not.toHaveBeenCalled();
  expect(postMessage).not.toHaveBeenCalled();
  expect(screen.queryByText(copy("auth.callback.failed"))).toBeNull();
  expect(screen.queryByTestId("dashboard")).toBeNull();

  auth.loading = false;
  auth.signedIn = true;
  view.rerender(page());
  expect(postMessage).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenCalledWith(JSON.stringify({ type: "authCompleted" }));
  expect(screen.getByTestId("dashboard")).toBeInTheDocument();
});

it("leaves a rejected exchange visible without reporting a successful login", () => {
  auth.loading = false;
  render(page());
  act(() => vi.advanceTimersByTime(15_000));
  expect(screen.getByText(copy("auth.callback.failed"))).toBeInTheDocument();
  expect(screen.queryByTestId("dashboard")).toBeNull();
  expect(postMessage).not.toHaveBeenCalled();
});

it("returns to a validated wrapped destination stored before OAuth", () => {
  sessionStorage.setItem("tt.cloud.return", "/wrapped?year=2026&scope=local&lang=zh-CN");
  auth.loading = false;
  auth.signedIn = true;
  render(page());
  expect(screen.getByTestId("wrapped")).toBeInTheDocument();
  expect(sessionStorage.getItem("tt.cloud.return")).toBeNull();
});

it("clears invalid stored return paths and falls back to dashboard", () => {
  sessionStorage.setItem("tt.cloud.return", "//evil.example/wrapped");
  auth.loading = false;
  auth.signedIn = true;
  render(page());
  expect(screen.getByTestId("dashboard")).toBeInTheDocument();
  expect(sessionStorage.getItem("tt.cloud.return")).toBeNull();
});
