import { expect, it } from "vitest";
import { dispatchReports } from "../src/reports";

const url = "https://qa.test/functions/tokentracker-wrapped-entry";

it("publishes the campaign switch without a session", async () => {
  const open = await dispatchReports(new Request(url), {
    DB: null as never,
    WRAPPED_ENTRY_ENABLED: "1",
    WRAPPED_ENTRY_YEAR: "2026",
  });
  expect(open?.status).toBe(200);
  expect(open?.headers.get("Cache-Control")).toBe("no-store");
  expect(await open?.json()).toEqual({ enabled: true, year: 2026 });

  const closed = await dispatchReports(new Request(url), {
    DB: null as never,
    WRAPPED_ENTRY_ENABLED: "0",
    WRAPPED_ENTRY_YEAR: "2026",
  });
  expect(await closed?.json()).toEqual({ enabled: false, year: 2026 });
});

it("rejects writes and answers the browser preflight", async () => {
  const denied = await dispatchReports(new Request(url, { method: "POST" }), { DB: null as never });
  expect(denied?.status).toBe(405);
  const preflight = await dispatchReports(new Request(url, { method: "OPTIONS" }), { DB: null as never });
  expect(preflight?.status).toBe(204);
});
