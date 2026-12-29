import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { copy, setCopyLocale } from "../lib/copy";
import { EN_LOCALE, ZH_CN_LOCALE } from "../lib/locale";
import { WidgetsPage } from "./WidgetsPage.jsx";

function installNativeBridge(settings) {
  const messages = [];
  window.history.pushState({}, "", "/widgets?app=1");
  window.webkit = {
    messageHandlers: {
      nativeBridge: {
        postMessage(message) {
          messages.push(message);
        },
      },
    },
  };
  return {
    messages,
    pushSettings() {
      window.dispatchEvent(new CustomEvent("native:settings", { detail: settings }));
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  setCopyLocale(EN_LOCALE);
  window.history.pushState({}, "", "/");
  if (typeof window.localStorage?.removeItem === "function") {
    window.localStorage.removeItem("tokentracker_native_app");
  }
  delete window.webkit;
});

describe("WidgetsPage menu bar configurator", () => {
  it.each([true, false])("keeps a click target in no-icon mode with showStats=%s", async (showStats) => {
    const bridge = installNativeBridge({
      showStats, menuBarIconStyle: "none",
      menuBarItems: ["todayTokens", "todayCost"],
    });
    const { container } = render(<WidgetsPage />);
    act(() => bridge.pushSettings());
    const style = await screen.findByRole("combobox", { name: copy("settings.menubar.iconStyle") });
    expect(style).toHaveTextContent(copy("settings.menubar.iconStyle.none"));
    const icon = container.querySelector('img[src="/clawd/mini/idle-tight.svg"]');
    expect(Boolean(icon)).toBe(!showStats);
  });

  it("edits the two menu bar preview slots through NativeBridge", async () => {
    const user = userEvent.setup();
    const bridge = installNativeBridge({
      showStats: true,
      menuBarItems: ["todayTokens", "claude5h"],
      menuBarMaxItems: 2,
      menuBarAvailableItems: [
        { id: "todayTokens", label: "Today Tokens", shortLabel: "Tokens", category: "tokens" },
        { id: "todayCost", label: "Today Cost", shortLabel: "Cost", category: "cost" },
        { id: "claude5h", label: "Claude 5h Limit", shortLabel: "Cl 5h", category: "limits" },
      ],
    });

    render(<WidgetsPage />);
    act(() => bridge.pushSettings());

    const secondaryLabel = copy("menubar.slot.secondary");
    const primary = await screen.findByRole("combobox", { name: copy("menubar.slot.primary") });
    const secondary = screen.getByRole("combobox", { name: secondaryLabel });

    // The slots are now custom (base-ui) dropdowns: the trigger renders the
    // selected option's label as text rather than exposing a native value.
    expect(primary).toHaveTextContent(copy("menubar.metric.today_tokens"));
    expect(secondary).toHaveTextContent(copy("menubar.metric.claude_5h"));

    // Open the secondary dropdown and verify it dedupes the primary's metric.
    await act(async () => {
      await user.click(secondary);
    });
    // The popup mounts asynchronously (base-ui portal + floating-ui positioning),
    // so wait for the listbox rather than querying synchronously right after the
    // click — a sync getByRole races the mount and fails intermittently.
    const listbox = await screen.findByRole("listbox", { name: secondaryLabel });
    expect(
      within(listbox).queryByRole("option", { name: copy("menubar.metric.today_tokens") }),
    ).not.toBeInTheDocument();

    // Pick "Today Cost". A touch tap commits without first highlighting the
    // item — base-ui's mouse path requires a highlighted item, which jsdom's
    // lack of layout for floating-ui list navigation never sets.
    const todayCostOption = within(listbox).getByRole("option", {
      name: copy("menubar.metric.today_cost"),
    });
    await act(async () => {
      await user.pointer([
        { keys: "[TouchA>]", target: todayCostOption },
        { keys: "[/TouchA]", target: todayCostOption },
      ]);
    });

    await waitFor(() => {
      expect(bridge.messages).toContainEqual({
        type: "setSetting",
        key: "menuBarItems",
        value: ["todayTokens", "todayCost"],
      });
    });
  });

  it("localizes Codex credit and Spark native menu item labels through copy", async () => {
    setCopyLocale(ZH_CN_LOCALE);
    const bridge = installNativeBridge({
      showStats: true,
      menuBarItems: ["codexCredits", "codexSpark7d"],
      menuBarMaxItems: 2,
      menuBarAvailableItems: [
        {
          id: "codexCredits",
          label: "Codex Credit Limit",
          shortLabel: "Cx Cred",
          category: "limits",
        },
        {
          id: "codexSpark5h",
          label: "Codex Spark 5h Limit",
          shortLabel: "Cx Spark 5h",
          category: "limits",
        },
        {
          id: "codexSpark7d",
          label: "Codex Spark 7d Limit",
          shortLabel: "Cx Spark 7d",
          category: "limits",
        },
      ],
    });

    render(<WidgetsPage />);
    act(() => bridge.pushSettings());

    const primary = await screen.findByRole("combobox", { name: copy("menubar.slot.primary") });
    const secondary = screen.getByRole("combobox", { name: copy("menubar.slot.secondary") });

    expect(primary).toHaveTextContent(copy("menubar.metric.codex_credits"));
    expect(secondary).toHaveTextContent(copy("menubar.metric.codex_spark_7d"));
  });

  it.each([
    ["antigravityClaudeWeekly", "Antigravity Claude 7 天限额"],
    ["antigravityClaude5h", "Antigravity Claude 5 小时限额"],
    ["antigravityGeminiWeekly", "Antigravity Gemini 7 天限额"],
    ["antigravityGemini5h", "Antigravity Gemini 5 小时限额"],
  ])("localizes the Antigravity metric %s in Chinese", async (id, expectedLabel) => {
    setCopyLocale(ZH_CN_LOCALE);
    const user = userEvent.setup();
    const bridge = installNativeBridge({
      showStats: true,
      menuBarItems: [id, "todayTokens"],
      menuBarMaxItems: 2,
      menuBarAvailableItems: [
        { id: "todayTokens", label: "Today Tokens", category: "tokens" },
        { id: "antigravityClaudeWeekly", label: "Antigravity Claude 7d Limit", category: "limits" },
        { id: "antigravityClaude5h", label: "Antigravity Claude 5h Limit", category: "limits" },
        { id: "antigravityGeminiWeekly", label: "Antigravity Gemini 7d Limit", category: "limits" },
        { id: "antigravityGemini5h", label: "Antigravity Gemini 5h Limit", category: "limits" },
      ],
    });

    render(<WidgetsPage />);
    act(() => bridge.pushSettings());

    const primaryLabel = copy("menubar.slot.primary");
    const primary = await screen.findByRole("combobox", { name: primaryLabel });
    expect(primary).toHaveTextContent(expectedLabel);
    await act(async () => { await user.click(primary); });
    const listbox = await screen.findByRole("listbox", { name: primaryLabel });
    for (const label of [
      "Antigravity Claude 7 天限额",
      "Antigravity Claude 5 小时限额",
      "Antigravity Gemini 7 天限额",
      "Antigravity Gemini 5 小时限额",
    ]) {
      expect(within(listbox).getByRole("option", { name: label })).toBeInTheDocument();
    }
  });

  it("configures limit-reset toast and confetti independently", async () => {
    const user = userEvent.setup();
    const bridge = installNativeBridge({
      toastOnReset: true,
      confettiOnReset: true,
    });

    render(<WidgetsPage />);
    act(() => bridge.pushSettings());

    const toastSwitch = await screen.findByRole("switch", {
      name: copy("settings.menubar.toastOnReset"),
    });
    const confettiSwitch = screen.getByRole("switch", {
      name: copy("settings.menubar.confettiOnReset"),
    });

    await act(async () => {
      await user.click(toastSwitch);
    });
    await act(async () => {
      await user.click(confettiSwitch);
    });

    expect(bridge.messages).toContainEqual({
      type: "setSetting",
      key: "toastOnReset",
      value: false,
    });
    expect(bridge.messages).toContainEqual({
      type: "setSetting",
      key: "confettiOnReset",
      value: false,
    });
  });

  it("configures Dynamic Island Liquid Glass, floating capsule, Reset Radar, and sound preview", async () => {
    const user = userEvent.setup();
    const bridge = installNativeBridge({
      dynamicIslandEnabled: true,
      dynamicIslandMaterial: "liquid_glass",
      dynamicIslandFloatingCapsule: true,
      resetRadarEnabled: true,
      alertSoundEnabled: true,
      alertSoundPreset: "glass",
      alertSoundVolume: 0.7,
    });

    render(<WidgetsPage />);
    act(() => bridge.pushSettings());

    const capsuleSwitch = await screen.findByRole("switch", {
      name: copy("island.settings.floating_capsule"),
    });
    const radarSwitch = screen.getByRole("switch", {
      name: copy("island.settings.reset_radar"),
    });
    const previewButton = screen.getByRole("button", {
      name: copy("island.settings.sound_preview"),
    });

    await act(async () => {
      await user.click(capsuleSwitch);
    });
    await act(async () => {
      await user.click(radarSwitch);
    });
    await act(async () => {
      await user.click(previewButton);
    });

    expect(bridge.messages).toContainEqual({
      type: "setSetting",
      key: "dynamicIslandFloatingCapsule",
      value: false,
    });
    expect(bridge.messages).toContainEqual({
      type: "setSetting",
      key: "resetRadarEnabled",
      value: false,
    });
    expect(bridge.messages).toContainEqual({
      type: "action",
      name: "previewAlertSound",
    });
  });
});
