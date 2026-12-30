import { describe, expect, it } from "vitest";
import { copy } from "./copy";
import { formatDuration } from "./session-format.js";
describe("observed harness activity duration", () => {
  it("keeps unavailable activity absent and displays observed zero without changing legacy zero handling", () => {
    expect(formatDuration(null, { observed: true })).toBeNull();
    expect(formatDuration(null)).toBeNull();
    expect(formatDuration(0)).toBeNull();
    expect(formatDuration(0, { observed: true })).toBe(copy("sessions.duration.minutes", { minutes: 0 }));
    expect(formatDuration(60_000, { observed: true })).toBe(copy("sessions.duration.minutes", { minutes: 1 }));
  });
});
