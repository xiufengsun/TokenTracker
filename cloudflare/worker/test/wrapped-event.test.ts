import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import schema from "../../migrations/0079_wrapped_events.sql?raw";
import { dispatchReports } from "../src/reports";

const url = "https://qa.test/functions/tokentracker-wrapped-event";
const event = { action: "signup", shell: "web", source: "share" };
const post = (value: unknown, extra = "") =>
  dispatchReports(new Request(url + extra, { method: "POST", body: JSON.stringify(value) }), env);

beforeAll(async () => {
  await env.DB.prepare(schema).run();
});

it("aggregates only fixed categories and refuses identity, links and payloads", async () => {
  expect((await post(event))?.status).toBe(204);
  expect((await post(event))?.status).toBe(204);
  for (const invalid of [{ user: "private" }, { source: "link-id" }, { action: "starred" }, { shell: "host" }]) {
    expect((await post({ ...event, ...invalid }))?.status).toBe(400);
  }
  expect((await post(event, "?id=private"))?.status).toBe(400);
  const rows = await env.DB.prepare("SELECT * FROM tt_wrapped_events").all();
  expect(rows.results).toEqual([{ day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), ...event, hits: 2 }]);
});
