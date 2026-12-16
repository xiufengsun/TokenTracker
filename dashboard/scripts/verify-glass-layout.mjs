// Run with a local dashboard build: node scripts/verify-glass-layout.mjs http://localhost:5173
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const base = process.argv[2] || process.env.DASHBOARD_URL || "http://localhost:5173";
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
try {
  const page = await browser.newPage({ locale: "en-US", colorScheme: "light", viewport: { width: 1320, height: 850 } });
  await page.addInitScript(() => sessionStorage.setItem("tokentracker.leaderboard.preview.joined", "1"));
  await page.goto(new URL("/dashboard?mock=1", base).href, { waitUntil: "domcontentloaded" });
  const periods = page.locator(".tt-period-tabs.tt-glass-tabs");
  await periods.waitFor();
  assert.equal(await page.locator(".tt-sidebar-header [data-glass-host]").count(), 0);

  // The kit controls its own shading at rest and during interaction.
  const groups = page.locator('.tt-period-actions [role="group"]');
  const glass = groups.locator(":scope > canvas");
  await glass.first().waitFor({ state: "attached" });
  assert.equal(await groups.count(), 2);
  assert.equal(await glass.count(), 2);
  const usesDefaultPaint = () => glass.evaluateAll(nodes => nodes.every(el =>
    getComputedStyle(el).opacity === "1" && !getComputedStyle(el).getPropertyValue("--glass-tint")
  ));
  assert.ok(await usesDefaultPaint());
  await groups.first().getByRole("button").hover();
  assert.ok(await usesDefaultPaint());

  // The moving highlight grows vertically beyond its 32px track. Checking
  // the tab at rest alone misses a clipping horizontal scroll container.
  const week = periods.getByRole("tab", { name: "Week" });
  await week.hover();
  await page.mouse.down();
  const clearance = await periods.evaluate(track => {
    const box = track.getBoundingClientRect();
    for (let el = track; el; el = el.parentElement) {
      if (getComputedStyle(el).overflowY === "visible") continue;
      const clip = el.getBoundingClientRect();
      return Math.min(box.top - clip.top, clip.bottom - box.bottom);
    }
    return Infinity;
  });
  await page.mouse.up();
  assert.ok(clearance >= 6, "The period lens is clipped during travel");
  await page.locator('.tt-period-tabs [aria-selected="true"]').getByText("Week").waitFor();

  await page.goto(new URL("/leaderboard?mock=1", base).href, { waitUntil: "domcontentloaded" });
  await page.locator("tbody [data-column-key]").first().waitFor();
  await page.locator(".tt-glass-segments").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const borders = await page.locator(".tt-glass-segments").evaluateAll(tracks =>
    tracks.some(el => getComputedStyle(el).borderWidth !== "0px" || getComputedStyle(el).boxShadow !== "none")
  );
  assert.equal(borders, false);

  const table = page.locator("table").first();
  const before = await table.evaluate(el => [...el.rows[0].cells].map(cell => cell.getBoundingClientRect().left));
  const viewport = table.locator("..");
  const available = await viewport.evaluate(el => el.scrollWidth - el.clientWidth);
  assert.ok(available > 300, "The default tool columns were squeezed to fit");
  await table.locator("tbody tr").first().hover();
  await page.mouse.wheel(available, 0);
  await page.waitForFunction(() => {
    const el = document.querySelector("table").parentElement;
    return el.scrollLeft >= el.scrollWidth - el.clientWidth - 1;
  });
  const after = await table.evaluate(el => [...el.rows[0].cells].map(cell => cell.getBoundingClientRect().left));
  assert.ok(Math.abs(before[0] - after[0]) <= 1 && Math.abs(before[1] - after[1]) <= 1);
  assert.ok(Math.abs(before[2] - after[2] - available) <= 1);

  await page.goto(new URL("/cloud", base).href, { waitUntil: "domcontentloaded" });
  const free = page.getByRole("button", { name: "Use the free app" });
  await free.waitFor();
  await page.locator('html[data-appearance="glass"] .tt-plan-card button[data-glass-host].w-full').first().waitFor();
  const billing = page.locator(".tt-pro-period-control .tt-glass-segments");
  assert.ok(await billing.evaluate(el =>
    getComputedStyle(el, "::before").content === "none" &&
    el.querySelector('[role="radio"]').offsetHeight < el.offsetHeight
  ), "The classic billing track must not overlap glass tabs");
  const actions = await page.locator(".tt-plan-card button.w-full").evaluateAll(buttons =>
    buttons.map(button => ({
      height: button.offsetHeight,
      radius: parseFloat(getComputedStyle(button).borderTopLeftRadius),
      glass: button.hasAttribute("data-glass-host"),
    }))
  );
  assert.equal(actions.length, 2);
  assert.equal(actions[0].glass, false);
  assert.equal(actions[0].height, actions[1].height);
  assert.ok(actions.every(action => action.radius >= action.height / 2), "Both plan actions must be pills");
  // An offscreen CTA may keep its old canvas width until it scrolls into view.
  for (const width of [1024, 640, 390]) {
    await page.setViewportSize({ width, height: 850 });
    assert.ok(await page.locator("#app-main-content").evaluate(el => el.scrollWidth === el.clientWidth));
  }
  await free.click();
  await page.locator(".tt-login-dialog").waitFor();
  assert.equal(new URL(page.url()).pathname, "/cloud");
  await page.goto(new URL("/skills?mock=1", base).href, { waitUntil: "domcontentloaded" });
  await page.getByRole("radio", { name: "Browse", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Search skills" });
  await search.waitFor();
  for (const width of [1024, 640, 390]) {
    await page.setViewportSize({ width, height: 800 });
    assert.ok(await search.evaluate(el => el.clientWidth >= 180), "Skills search collapsed at " + width);
    assert.ok(await page.locator("#app-main-content").evaluate(el => el.scrollWidth === el.clientWidth));
  }
  console.log("OK: glass paint, period animation, plain identity, borderless tabs, sticky columns, plans and Skills search.");
} finally {
  await browser.close();
}
