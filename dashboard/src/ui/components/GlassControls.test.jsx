import React from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeGlassCanvas, useGlassRenderer } from "../foundation/glass-health.js";
import { Button } from "./Button.jsx";
import { CheckOption, Control, GLASS_GROUP_TINT, GlassTextField } from "./GlassControls.jsx";
import { Select } from "./Select.jsx";

const mockUseGlass = vi.fn(() => null);
vi.mock("../foundation/AppearanceProvider.jsx", () => ({
  useGlass: () => mockUseGlass(),
}));

afterEach(() => {
  cleanup();
  mockUseGlass.mockReturnValue(null);
});

describe("glass renderer health", () => {
  it("falls back when the detached context is lost", () => {
    const canvas = document.createElement("canvas");
    observeGlassCanvas(canvas, "surface");
    function Status() {
      return <output>{useGlassRenderer("surface") ? "ready" : "fallback"}</output>;
    }
    render(<Status />);
    expect(screen.getByText("ready")).toBeInTheDocument();
    act(() => canvas.dispatchEvent(new Event("webglcontextlost")));
    expect(screen.getByText("fallback")).toBeInTheDocument();
    act(() => canvas.dispatchEvent(new Event("webglcontextrestored")));
    expect(screen.getByText("ready")).toBeInTheDocument();
  });
});

describe("glass is reserved for floating layers", () => {
  const createMockKit = () => ({
    GlassLayer: ({ material }) => <span data-testid="glass-layer" data-material={material} />,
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

  it("paints a lens only for clear glass over imagery", () => {
    mockUseGlass.mockReturnValue(createMockKit());
    render(
      <>
        <Control type="button">{"Neutral"}</Control>
        <Control type="button" material="tinted" className="bg-emerald-500">{"Custom"}</Control>
        <Control type="button" quiet>{"Row action"}</Control>
        <Control type="button" tile>{"Tile"}</Control>
        <Control type="button" material="clear">{"Clear"}</Control>
      </>,
    );
    const button = name => screen.getByRole("button", { name });
    expect(button("Neutral")).toHaveClass("tt-glass-surface");
    expect(button("Custom")).not.toHaveClass("tt-glass-surface");
    expect(button("Row action")).toHaveClass("tt-quiet-control");
    expect(button("Row action")).not.toHaveClass("tt-glass-surface");
    expect(button("Tile")).not.toHaveClass("tt-glass-control");
    expect(button("Tile")).toHaveClass("tt-focus-ring");
    for (const name of ["Neutral", "Custom", "Row action", "Tile"]) {
      expect(button(name)).not.toHaveAttribute("data-glass-host");
    }
    expect(screen.getAllByTestId("glass-layer")).toHaveLength(1);
    expect(button("Clear").querySelector('[data-testid="glass-layer"]')).toHaveAttribute("data-material", "clear");
  });

  it("keeps the flat text field clearable, focused and connected to its ref", () => {
    mockUseGlass.mockReturnValue(createMockKit());
    const change = vi.fn();
    const ref = React.createRef();
    const view = render(<GlassTextField ref={ref} aria-label="Search" value="pdf" clearable onValueChange={change} />);
    const input = screen.getByRole("textbox", { name: "Search" });
    expect(ref.current).toBe(input);
    expect(input.parentElement).toHaveClass("tt-glass-field", "tt-glass-surface");
    fireEvent.change(input, { target: { value: "pdfs" } });
    expect(change).toHaveBeenLastCalledWith("pdfs");
    fireEvent.click(screen.getByRole("button"));
    expect(change).toHaveBeenLastCalledWith("");
    expect(input).toHaveFocus();
    view.rerender(<GlassTextField ref={ref} aria-label="Search" value="" clearable onValueChange={change} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("uses the native checkbox in both appearances", () => {
    const change = vi.fn();
    mockUseGlass.mockReturnValue(createMockKit());
    render(<CheckOption label="Codex" checked={false} onChange={change} />);
    expect(screen.getByRole("checkbox", { name: "Codex" })).toHaveClass("tt-focus-ring");
    fireEvent.click(screen.getByRole("checkbox", { name: "Codex" }));
    expect(change).toHaveBeenCalledWith(true);
  });

  it("keeps buttons flat while a select trigger still opens a glass popup", () => {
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
      expect(secondary).toHaveClass("tt-glass-surface");
      const primary = screen.getByRole("button", { name: "Save" });
      expect(primary).toHaveClass("bg-oai-black");
      expect(primary).not.toHaveClass("tt-glass-surface");
      for (const button of [secondary, primary]) expect(button).not.toHaveAttribute("data-glass-host");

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
