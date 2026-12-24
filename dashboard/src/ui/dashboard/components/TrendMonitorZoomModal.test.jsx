import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TrendMonitorZoomModal } from "./TrendMonitorZoomModal.jsx";

const useTrendData = vi.hoisted(() => vi.fn(() => ({ rows: [], from: null, to: null, loading: false })));
vi.mock("../../../hooks/use-trend-data", () => ({ useTrendData }));

vi.mock("../../components/DatePicker.jsx", () => ({
  DateField: () => null,
  DateRangeField: () => null,
}));

describe("TrendMonitorZoomModal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function renderModal(onClose) {
    return render(
      <TrendMonitorZoomModal
        zoomConfig={{ now: new Date("2026-09-01T10:00:00.000Z") }}
        period="month"
        from="2026-08-01"
        to="2026-09-01"
        timeZoneLabel="UTC"
        onClose={onClose}
        renderChart={() => null}
      />,
    );
  }

  it("opens the year from the rows it was given, without a request of its own", () => {
    const yearRows = [{ day: "2026-08-31", total_tokens: 5 }];
    const renderChart = vi.fn().mockReturnValue(null);
    render(<TrendMonitorZoomModal zoomConfig={{}} period="day" from="2026-09-01" to="2026-09-01"
      yearRows={yearRows} startWithYear onClose={vi.fn()} renderChart={renderChart} />);
    // sharedRows is what makes useTrendData skip its fetch.
    expect(useTrendData).toHaveBeenLastCalledWith(expect.objectContaining({ sharedRows: yearRows }));
    expect(renderChart).toHaveBeenLastCalledWith(expect.objectContaining({ view: "year", yearRows }));
    expect(screen.queryByText("Conversations")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "Day" }));
    expect(useTrendData.mock.lastCall[0]).not.toHaveProperty("sharedRows");
  });

  it("finishes closing when CSS animationend is not delivered", () => {
    const onClose = vi.fn();
    renderModal(onClose);

    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(250));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("finishes once when the exit animation completes normally", () => {
    const onClose = vi.fn();
    const { container } = renderModal(onClose);

    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    const overlay = container.querySelector(".fixed.inset-0");
    expect(overlay).not.toBeNull();
    fireEvent.animationEnd(overlay);
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => vi.advanceTimersByTime(250));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
