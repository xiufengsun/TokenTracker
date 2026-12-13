// Run against the local dev or preview server. Never depend on the user's session history.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const base = process.argv[2] || process.env.DASHBOARD_URL || "http://localhost:5173";
const url = new URL("/sessions?mock=1", base);
const sessions = ["Review layout", "检查搜索"].map((title, index) => ({
  title,
  session_hash: String(index),
  session_id: String(index),
  source: "codex",
  project_key: "demo",
  model: "test-model-" + index,
  started_at: new Date().toISOString(),
  duration_ms: 1000,
  total_tokens: 100,
  cost_usd: 0,
}));

const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
try {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1024, height: 800 } });
  await page.route("**/functions/tokentracker-sessions**", route => route.fulfill({
    json: { available: true, session_count: sessions.length, returned_count: sessions.length, sessions },
  }));
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  const search = page.locator(".sessions-toolbar-search input");
  const order = page.locator(".tt-session-order [role=combobox]");
  await order.first().waitFor();
  await page.evaluate(() => document.fonts.ready);

  // At 1024px the expanded sidebar used to leave only the magnifier.
  assert.ok(await search.evaluate(input => input.clientWidth >= 180), "Search field collapsed");
  const first = page.getByText(sessions[0].title, { exact: true });
  await first.waitFor();
  await search.fill("检查");
  await first.waitFor({ state: "hidden" });
  await page.getByText(sessions[1].title, { exact: true }).waitFor();
  await search.press("Escape");
  await first.waitFor();

  await page.getByRole("button", { name: "Filter by session model" }).click();
  const query = page.getByRole("dialog").getByRole("combobox");
  await query.fill("model-1");
  await query.press("Enter");
  await first.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Clear filters" }).click();
  await first.waitFor();

  const assertLabelsFit = async () => {
    const clipped = await order.evaluateAll(triggers => triggers.flatMap(el =>
      [...el.querySelectorAll("span")].filter(s => s.scrollWidth > s.clientWidth).map(s => s.innerText)
    ));
    assert.deepEqual(clipped, []);
  };
  assert.equal(await order.first().innerText(), "By date");
  await assertLabelsFit();
  await order.first().click();
  await page.getByRole("option", { name: "By project" }).click();
  await order.first().getByText("By project", { exact: true }).waitFor();
  await page.setViewportSize({ width: 360, height: 800 });
  await assertLabelsFit();

  await page.getByRole("combobox", { name: "Filter by date range" }).click();
  await page.getByRole("option", { name: "Custom", exact: true }).click();
  const date = page.locator('input[type="date"]').first();
  await date.fill("2025-01-01");
  assert.equal(await date.inputValue(), "2025-01-01");
  console.log("OK: session search, model filtering, group labels and date input.");
} finally {
  await browser.close();
}
