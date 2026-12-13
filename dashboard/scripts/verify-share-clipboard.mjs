import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chromium } from "playwright";

const url = process.argv[2] || process.env.DASHBOARD_URL || "http://localhost:5173/dashboard?mock=1";
const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });

try {
  const context = await browser.newContext({ locale: "en-US" });
  // Exercise the editor and PNG encoder without touching the system clipboard or sending a post.
  await context.addInitScript(() => {
    window.__posters = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async write([item]) {
          const blob = await item.getType("image/png");
          const bitmap = await createImageBitmap(blob);
          window.__posters.push([bitmap.width, bitmap.height]);
          bitmap.close();
        },
      },
    });
  });
  const page = await context.newPage();
  const intentURL = "https://twitter.com/intent/tweet";
  await context.route(intentURL + "**", (route) => route.abort());
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "Open share card" }).click();
  const dialog = page.getByRole("dialog");
  const button = (name) => dialog.getByRole("button", { name });
  assert.equal(await button("Stats").getAttribute("aria-pressed"), "true");
  await dialog.getByLabel("Display name").fill("Alex");
  await button(/Copy image/i).click();
  await page.waitForFunction(() => window.__posters.length === 1);
  await button("Orbit").click();
  await button(/Copy image/i).click();
  await page.waitForFunction(() => window.__posters.length === 2);
  await button("Neon").click();
  await button(/Copy image/i).click();
  await page.waitForFunction(() => window.__posters.length === 3);
  await button("Stats").click();
  await dialog.getByLabel("Display name").fill("");
  const [intent] = await Promise.all([
    context.waitForEvent("request", { predicate: (req) => req.url().startsWith(intentURL) }),
    button(/Share on X/i).click(),
  ]);
  await page.waitForFunction(() => window.__posters.length === 4);
  const request = new URL(intent.url());
  assert.equal(request.searchParams.get("url"), "https://www.tokentracker.cc/?ref=share");
  assert.match(request.searchParams.get("text"), /tokens/i);
  assert.deepEqual(await page.evaluate(() => window.__posters), [[2160, 3120], [2160, 2700], [2160, 3730], [2160, 3120]]);
  console.log("OK: Stats, Orbit and Neon PNGs, style switching and anonymous X share URL verified.");
} finally {
  await browser.close();
}
