import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeGlassCanvas, useGlassRenderer } from "../foundation/glass-health.js";
import { Button } from "./Button.jsx";
import { Control, ControlledChoice, DownloadAction, GLASS_GROUP_TINT, GlassTextField, useChoiceFocus } from "./GlassControls.jsx";
import { Select } from "./Select.jsx";

const mockUseGlass = vi.fn(() => null);
vi.mock("../foundation/AppearanceProvider.jsx", () => ({
  useGlass: () => mockUseGlass(),
}));

vi.mock("@/components/liquid-glass/glass-action-button", () => ({
  GlassActionButton: ({ material, className, children }) => (
    <button type="button" data-testid="glass-action" data-material={material} className={className}>
      {children}
    </button>
  ),
}));

afterEach(() => {
  cleanup();
  mockUseGlass.mockReturnValue(null);
});

// Match the kit's immediate local update even if the parent rejects a save.
function OptimisticSwitch({ checked, onChange }) {
  const [value, setValue] = useState(checked);
  return <button role="switch" aria-checked={value} onClick={() => {
    setValue(!value);
    onChange(!value);
  }} />;
}

describe("controlled glass choices", () => {
  it("keeps the saved visibility after a rejected change and allows a second attempt", () => {
    const save = vi.fn();
    render(<ControlledChoice component={OptimisticSwitch} checked onChange={save} />);
    const control = () => screen.getByRole("switch");
    control().focus();
    fireEvent.click(control());
    expect(control()).toHaveAttribute("aria-checked", "true");
    expect(control()).toHaveFocus();
    fireEvent.click(control());
    expect(save.mock.calls).toEqual([[false], [false]]);
    expect(control()).toHaveAttribute("aria-checked", "true");
  });

  it("keeps the same animated control when its change is accepted", () => {
    function Parent() {
      const [checked, setChecked] = useState(false);
      return <ControlledChoice component={OptimisticSwitch} checked={checked} onChange={setChecked} />;
    }
    render(<Parent />);
    const original = screen.getByRole("switch");
    fireEvent.click(original);
    expect(screen.getByRole("switch")).toBe(original);
    expect(original).toHaveAttribute("aria-checked", "true");
  });

  it("hands focus between the native and canvas versions without taking it from another field", () => {
    function LateSwitch({ glass }) {
      const focusRef = useChoiceFocus();
      return glass
        ? <ControlledChoice component={OptimisticSwitch} focusRef={focusRef} checked onChange={vi.fn()} />
        : <button ref={focusRef} role="switch" aria-checked="true" />;
    }
    const renderSwitch = glass => <LateSwitch glass={glass} />;
    const view = render(renderSwitch(false));
    screen.getByRole("switch").focus();
    view.rerender(renderSwitch(true));
    expect(screen.getByRole("switch")).toHaveFocus();
    view.rerender(renderSwitch(false));
    expect(screen.getByRole("switch")).toHaveFocus();
    screen.getByRole("switch").blur();
    view.rerender(renderSwitch(true));
    expect(screen.getByRole("switch")).not.toHaveFocus();
  });

  it.each(["controls", "surface"])("falls back when the detached %s context is lost", renderer => {
    const canvas = document.createElement("canvas");
    observeGlassCanvas(canvas, renderer);
    function Status() {
      return <output>{useGlassRenderer(renderer) ? "ready" : "fallback"}</output>;
    }
    render(<Status />);
    expect(screen.getByText("ready")).toBeInTheDocument();
    act(() => canvas.dispatchEvent(new Event("webglcontextlost")));
    expect(screen.getByText("fallback")).toBeInTheDocument();
    act(() => canvas.dispatchEvent(new Event("webglcontextrestored")));
    expect(screen.getByText("ready")).toBeInTheDocument();
  });
});

describe("unified tinted glass controls", () => {
  const createMockKit = () => ({
    GlassLayer: ({ material }) => <span data-testid="glass-layer" data-material={material} />,
    GlassInput: ({ material, className }) => (
      <div data-testid="glass-input" data-material={material} className={className} />
    ),
    GlassButton: ({ material, className, children, ...props }) => (
      <button type="button" data-testid="glass-button" data-material={material} className={className} {...props}>
        {children}
      </button>
    ),
    useGlassPopup: () => ({}),
    GlassPopupAnchor: () => null,
    GlassPopupSurface: () => null,
    GlassSelectRoot: ({ children }) => <div>{children}</div>,
    GlassSelectLabel: ({ children, className }) => <label className={className}>{children}</label>,
    GlassSelectTrigger: ({ children, ...props }) => <button type="button" {...props}>{children}</button>,
    GlassSelectValue: () => <span>{"Account-wide"}</span>,
    GlassSelectContent: ({ children, ...props }) => <div {...props}>{children}</div>,
    GlassSelectList: ({ children, ...props }) => <div {...props}>{children}</div>,
    GlassSelectItem: ({ children, ...props }) => <div {...props}>{children}</div>,
  });

  it("defaults neutral Control to tinted surface and keeps onIntent idle until engaged", () => {
    mockUseGlass.mockReturnValue(createMockKit());
    render(
      <>
        <Control type="button">{"Neutral"}</Control>
        <Control type="button" material="tinted" className="bg-emerald-500">{"Custom"}</Control>
        <Control type="button" material="clear">{"Clear"}</Control>
        <Control type="button" onIntent>{"Intent"}</Control>
      </>,
    );

    const neutral = screen.getByRole("button", { name: "Neutral" });
    expect(neutral).toHaveClass("tt-glass-surface");
    expect(neutral.querySelector('[data-testid="glass-layer"]')).toHaveAttribute("data-material", "tinted");

    const custom = screen.getByRole("button", { name: "Custom" });
    expect(custom).not.toHaveClass("tt-glass-surface");
    expect(custom.querySelector('[data-testid="glass-layer"]')).toHaveAttribute("data-material", "tinted");

    const clear = screen.getByRole("button", { name: "Clear" });
    expect(clear).not.toHaveClass("tt-glass-surface");
    expect(clear.querySelector('[data-testid="glass-layer"]')).toHaveAttribute("data-material", "clear");

    const intent = screen.getByRole("button", { name: "Intent" });
    expect(intent).not.toHaveClass("tt-glass-surface");
    expect(intent.querySelector('[data-testid="glass-layer"]')).toBeNull();

    fireEvent.pointerEnter(intent);
    expect(intent).toHaveClass("tt-glass-surface");
    expect(intent.querySelector('[data-testid="glass-layer"]')).toHaveAttribute("data-material", "tinted");

    fireEvent.pointerLeave(intent);
    expect(intent).not.toHaveClass("tt-glass-surface");
    fireEvent.focus(intent);
    expect(intent).toHaveClass("tt-glass-surface");
    fireEvent.blur(intent);
    expect(intent).not.toHaveClass("tt-glass-surface");
  });

  it("applies tinted surface and GLASS_GROUP_TINT to GlassTextField and DownloadAction", async () => {
    mockUseGlass.mockReturnValue(createMockKit());
    render(
      <>
        <GlassTextField value="" onValueChange={vi.fn()} />
        <DownloadAction onDownload={async () => true} disabled={false} resetKey="stats">
          <button type="button">{"Fallback"}</button>
        </DownloadAction>
      </>,
    );

    const input = screen.getByTestId("glass-input");
    expect(input).toHaveAttribute("data-material", "tinted");
    expect(input).toHaveClass("tt-glass-surface", "bg-white", "dark:bg-neutral-700");

    const action = await screen.findByTestId("glass-action");
    expect(action).toHaveAttribute("data-material", "tinted");
    for (const token of GLASS_GROUP_TINT.split(" ")) {
      expect(action).toHaveClass(token);
    }
  });

  it("renders secondary Button with tinted GLASS_GROUP_TINT and Select trigger with data-glass-fill", () => {
    mockUseGlass.mockReturnValue(createMockKit());
    const previousShowPopover = HTMLElement.prototype.showPopover;
    HTMLElement.prototype.showPopover = () => {};
    try {
      render(
        <>
          <Button variant="secondary">{"Cancel"}</Button>
          <Button variant="primary">{"Save"}</Button>
          <Select
            ariaLabel="Scope"
            value="account"
            onValueChange={vi.fn()}
            options={[{ value: "account", label: "Account-wide" }]}
          />
        </>,
      );

      const secondary = screen.getByRole("button", { name: "Cancel" });
      expect(secondary).toHaveAttribute("data-material", "tinted");
      for (const token of GLASS_GROUP_TINT.split(" ")) {
        expect(secondary).toHaveClass(token);
      }

      const primary = screen.getByRole("button", { name: "Save" });
      expect(primary).toHaveAttribute("data-material", "tinted");
      expect(primary).toHaveClass("bg-oai-black");

      const trigger = screen.getByRole("button", { name: /Account-wide/ });
      expect(trigger).toHaveAttribute("data-glass-host", "");
      expect(trigger).toHaveAttribute("data-glass-fill", "");
      expect(trigger).toHaveClass("tt-glass-surface");
      for (const token of GLASS_GROUP_TINT.split(" ")) {
        expect(trigger).toHaveClass(token);
      }
    } finally {
      if (previousShowPopover === undefined) delete HTMLElement.prototype.showPopover;
      else HTMLElement.prototype.showPopover = previousShowPopover;
    }
  });
});
