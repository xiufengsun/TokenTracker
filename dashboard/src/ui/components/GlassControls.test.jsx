import React, { useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeGlassCanvas, useGlassRenderer } from "../foundation/glass-health.js";
import { ControlledChoice, useChoiceFocus } from "./GlassControls.jsx";

afterEach(cleanup);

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
