// Real-browser regression for the Harness session browser (PR #1392 follow-up).
//
// Runs against the local preview/dev server with synthetic fixtures only — it
// never reads the user's session history. Exercises the mixed multi-source
// list, source picker selection (Kilo CLI / WorkBuddy AI / aliases), Kilo
// subagent expansion, search and sort on desktop and mobile viewports, and
// captures screenshots.
//
//   npm --prefix dashboard run preview -- --port 4173 &
//   DASHBOARD_URL=http://localhost:4173 node dashboard/scripts/verify-harness-sessions.mjs
//
// Optional: SCREENSHOT_DIR=<dir> to choose where PNGs are written.

import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const base = process.argv[2] || process.env.DASHBOARD_URL || "http://localhost:4173";
const screenshotDir = process.env.SCREENSHOT_DIR || path.resolve("harness-session-screenshots");
mkdirSync(screenshotDir, { recursive: true });

const now = Date.now();
const iso = (minutesAgo) => new Date(now - minutesAgo * 60_000).toISOString();

function sessionRow({
  hash,
  id = hash,
  source,
  title,
  project = "harness-demo",
  model = "claude-sonnet-4-5",
  tokens = 1000,
  cost = 0.12,
  minutesAgo = 10,
  parent = null,
  threadKind = parent ? "subagent" : "root",
  children = 0,
  descendants = 0,
  subagentTokens = 0,
  precision = "event",
}) {
  return {
    session_hash: hash,
    session_id: id,
    title,
    source,
    project_key: project,
    project_ref: `/work/${project}`,
    model,
    started_at: iso(minutesAgo + 5),
    ended_at: iso(minutesAgo),
    duration_ms: 300_000,
    usage_time_precision: precision,
    turns: 2,
    edit_turns: 1,
    retry_turns: 0,
    subagent_calls: children,
    parent_session_id: parent ? parent.session_id : null,
    parent_session_hash: parent ? parent.session_hash : null,
    root_session_hash: parent ? parent.session_hash : hash,
    thread_kind: threadKind,
    agent_nickname: null,
    agent_role: null,
    orphaned_subagent: false,
    parent_link_conflict: false,
    direct_subagent_count: children,
    descendant_subagent_count: descendants,
    own_total_tokens: tokens,
    subagent_total_tokens: subagentTokens,
    combined_total_tokens: tokens + subagentTokens,
    total_tokens: tokens,
    own_cost_usd: cost,
    subagent_cost_usd: 0,
    combined_cost_usd: cost,
    cost_usd: cost,
    cost_source: "model_pricing",
    usage_precision: "reported",
    usage_is_incomplete: false,
    cost_is_partial: false,
    usage_events: 2,
    model_calls: 2,
    api_duration_ms: 30_000,
    context_tokens_used: 0,
    context_window_tokens: 0,
    context_usage_percent: 0,
    tool_calls: 1,
    tool_failures: 0,
    error_count: 0,
    compaction_count: 0,
    productive: true,
    first_pass: false,
    resume_command: null,
    input_tokens: tokens,
    cached_input_tokens: 0,
    cache_creation_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
  };
}

const kiloRoot = sessionRow({
  hash: "kilo-root",
  id: "ses_kilo_root",
  source: "kilo-cli",
  title: "Kilo root session",
  project: "kilo-app",
  model: "claude-sonnet-4-5",
  tokens: 190,
  minutesAgo: 5,
  children: 1,
  descendants: 1,
  subagentTokens: 50,
});
const kiloChild = sessionRow({
  hash: "kilo-child",
  id: "ses_kilo_child",
  source: "kilo-cli",
  title: "Kilo child session",
  project: "kilo-app",
  model: "gpt-5.4",
  tokens: 50,
  minutesAgo: 4,
  parent: kiloRoot,
});

const sessions = [
  sessionRow({ hash: "claude-1", source: "claude", title: "Claude Code review", model: "claude-opus-4-8", minutesAgo: 60 }),
  sessionRow({ hash: "codex-1", source: "codex", title: "Codex release check", model: "gpt-5.6-sol", minutesAgo: 55 }),
  sessionRow({ hash: "opencode-1", source: "opencode", title: "OpenCode refactor", model: "claude-sonnet-4-5", minutesAgo: 50 }),
  sessionRow({ hash: "grok-1", source: "grok", title: "Grok proxy debug", model: "grok-4.6", minutesAgo: 45 }),
  sessionRow({ hash: "zcode-1", source: "zcode", title: "ZCode migration", model: "glm-5", minutesAgo: 40 }),
  sessionRow({ hash: "kimi-1", source: "kimi", title: "Kimi session", model: "k3-256k", minutesAgo: 35 }),
  sessionRow({ hash: "omp-1", source: "omp", title: "OMP plugin pass", model: "claude-sonnet-4-5", minutesAgo: 30 }),
  sessionRow({ hash: "dsh-1", source: "dsh", title: "DeepSeek Harness pass", model: "deepseek-v4-pro", minutesAgo: 25 }),
  sessionRow({ hash: "pi-1", source: "pi", title: "Pi session pass", model: "claude-sonnet-4-5", minutesAgo: 20 }),
  sessionRow({ hash: "antigravity-1", source: "antigravity", title: "Antigravity transcript", model: "gemini-3-pro", minutesAgo: 15 }),
  sessionRow({ hash: "acode-1", source: "acode", title: "AStudio rollout", model: "gpt-5.6-sol", minutesAgo: 14 }),
  sessionRow({ hash: "every-code-1", source: "every-code", title: "Every Code rollout", model: "gpt-5.4", minutesAgo: 13 }),
  sessionRow({ hash: "codebuddy-1", source: "codebuddy", title: "CodeBuddy transcript", model: "hy3-preview-agent", minutesAgo: 12 }),
  sessionRow({ hash: "workbuddy-1", source: "workbuddy", title: "WorkBuddy transcript", model: "deepseek-v4.1-flash", minutesAgo: 11 }),
  sessionRow({ hash: "workbuddy-ai-1", source: "workbuddy-ai", title: "WorkBuddy AI transcript", model: "gpt-6-astra", minutesAgo: 10 }),
  sessionRow({ hash: "kilo-code-1", source: "kilo-code", title: "Kilo Code task", model: "gpt-5", minutesAgo: 9 }),
  kiloRoot,
  kiloChild,
  sessionRow({ hash: "mimo-1", source: "mimo", title: "Mimo database session", model: "mimo-v2.5-pro", minutesAgo: 9 }),
  sessionRow({ hash: "dumate-1", source: "dumate", title: "DuMate database session", model: "ernie-5.0", minutesAgo: 8 }),
  sessionRow({ hash: "free-pi-1", source: "free-pi", title: "free-pi session", model: "claude-sonnet-4-5", minutesAgo: 7 }),
  sessionRow({ hash: "deepai-1", source: "deepai", title: "DeepAI Code session", model: "gpt-5.4", minutesAgo: 6 }),
  sessionRow({ hash: "prime-1", source: "prime-agent", title: "Prime Agent session", model: "claude-opus-4-1", minutesAgo: 3 }),
  sessionRow({ hash: "omo-1", source: "omo", title: "OmO session", model: "deepseek-v4", minutesAgo: 2 }),
];

const health = {
  skipped_units: 0,
  sources: [
    { source: "kilo-cli", status: "observed" },
    { source: "workbuddy-ai", status: "observed" },
    { source: "kimi", status: "observed" },
    { source: "kilo-code", status: "observed" },
  ],
};

async function waitPickerClosed(page) {
  await page.waitForFunction(() => [...document.querySelectorAll('[role="option"]')]
    .every((el) => el.getClientRects().length === 0), null, { timeout: 5000 });
}

async function assertNoHorizontalOverflow(page, label) {
  const overflow = await page.evaluate(() => {
    const main = document.querySelector("#app-main-content");
    const doc = document.documentElement;
    return {
      main: main ? main.scrollWidth - main.clientWidth : 0,
      doc: doc.scrollWidth - window.innerWidth,
    };
  });
  assert.ok(overflow.main <= 1, `${label}: main content overflows horizontally by ${overflow.main}px`);
  assert.ok(overflow.doc <= 1, `${label}: document overflows horizontally by ${overflow.doc}px`);
}

async function verifyViewport(page, { label, viewport, mobile }) {
  await page.setViewportSize(viewport);
  await page.goto(new URL("/sessions?mock=1", base).href, { waitUntil: "domcontentloaded" });
  await page.getByText("Kilo root session", { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  await assertNoHorizontalOverflow(page, label);

  // Mixed multi-source list renders every harness together; the child is folded.
  for (const title of ["Claude Code review", "AStudio rollout", "Every Code rollout", "CodeBuddy transcript", "WorkBuddy transcript", "WorkBuddy AI transcript", "Kilo Code task", "Mimo database session", "DuMate database session", "free-pi session", "DeepAI Code session", "Prime Agent session", "OmO session", "Kimi session"]) {
    await page.getByText(title, { exact: true }).first().waitFor();
  }
  assert.equal(await page.getByText("Kilo child session", { exact: true }).count(), 0, `${label}: subagent should start collapsed`);
  await page.screenshot({ path: path.join(screenshotDir, `${label}-01-mixed-list.png`), fullPage: true });

  // Source picker exposes canonical names and the alias-aware labels.
  const sourcePicker = page.getByRole("combobox", { name: "Filter by session source" });
  await sourcePicker.click();
  for (const option of ["AStudio", "Every Code", "CodeBuddy", "WorkBuddy", "WorkBuddy AI", "Kilo CLI", "Kilo Code", "Mimo Code", "DuMate", "free-pi", "DeepAI Code", "Prime Agent", "OmO", "Kimi Code"]) {
    await page.getByRole("option", { name: option, exact: true }).waitFor();
  }
  await page.screenshot({ path: path.join(screenshotDir, `${label}-02-source-picker.png`), fullPage: true });

  // Kilo CLI filter + subagent expansion.
  await page.getByRole("option", { name: "Kilo CLI", exact: true }).click();
  await waitPickerClosed(page);
  await page.getByText("Kilo root session", { exact: true }).waitFor();
  assert.equal(await page.getByText("Claude Code review", { exact: true }).count(), 0, `${label}: source filter leaked another source`);
  assert.equal(await page.getByText("Kilo child session", { exact: true }).count(), 0, `${label}: child should stay folded after filtering`);
  await page.getByRole("button", { name: "Expand 1 subagents" }).click();
  await page.getByText("Kilo child session", { exact: true }).waitFor();
  await page.getByText("Subagent model usage").waitFor();
  await page.getByText("Kilo child session", { exact: true }).scrollIntoViewIfNeeded();
  await assertNoHorizontalOverflow(page, `${label} expanded`);
  await page.screenshot({ path: path.join(screenshotDir, `${label}-03-kilo-subagent-expanded.png`), fullPage: true });

  // WorkBuddy AI selection narrows the list; All tools restores the mix.
  await sourcePicker.click();
  await page.getByRole("option", { name: "WorkBuddy AI", exact: true }).click();
  await waitPickerClosed(page);
  await page.getByText("WorkBuddy AI transcript", { exact: true }).waitFor();
  assert.equal(await page.getByText("Kilo root session", { exact: true }).count(), 0, `${label}: WorkBuddy AI filter did not narrow`);
  await page.screenshot({ path: path.join(screenshotDir, `${label}-04-workbuddy-ai.png`), fullPage: true });

  await sourcePicker.click();
  await page.getByRole("option", { name: "All tools", exact: true }).click();
  await waitPickerClosed(page);
  await page.getByText("Kilo root session", { exact: true }).waitFor();

  // Search still works across the mixed list.
  const search = page.locator(".sessions-toolbar-search input");
  await search.fill("OmO session");
  await page.getByText("OmO session", { exact: true }).waitFor();
  assert.equal(await page.getByText("Claude Code review", { exact: true }).count(), 0, `${label}: search did not narrow`);
  await search.fill("");
  await page.getByText("Claude Code review", { exact: true }).waitFor();

  // Sort control remains usable with all supported sources present.
  const sort = page.getByRole("combobox", { name: "Sort sessions" });
  await sort.click();
  await page.getByRole("option", { name: "Most tokens", exact: true }).click();
  await waitPickerClosed(page);
  await sort.getByText("Most tokens", { exact: true }).waitFor();
  // Grouping is a second stationary control in the scrolling session list.
  const group = page.getByRole("combobox", { name: "Group sessions" });
  await group.click();
  await page.getByRole("option", { name: "By project", exact: true }).click();
  await waitPickerClosed(page);
  await group.getByText("By project", { exact: true }).waitFor();
  await group.click();
  await page.getByRole("option", { name: "By date", exact: true }).click();
  await waitPickerClosed(page);
  await group.getByText("By date", { exact: true }).waitFor();
  await assertNoHorizontalOverflow(page, `${label} sorted`);
  await page.screenshot({ path: path.join(screenshotDir, `${label}-05-sorted-mobile.png`), fullPage: true });
}

const browser = await chromium.launch(existsSync(chromium.executablePath()) ? {} : { channel: "chrome" });
try {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 1000 }, reducedMotion: "reduce" });
  await page.route("**/functions/tokentracker-sessions**", (route) => route.fulfill({
    json: {
      from: "",
      to: "",
      available: true,
      session_count: sessions.length,
      returned_count: sessions.length,
      sessions,
      data_health: health,
      facets: {
        projects: [...new Set(sessions.map((row) => row.project_key))],
        models: [...new Set(sessions.map((row) => row.model))],
        sources: [...new Set(sessions.map((row) => row.source))],
      },
    },
  }));

  await verifyViewport(page, { label: "desktop", viewport: { width: 1280, height: 1000 }, mobile: false });

  // Coverage matrix names and alias statuses are visible without implying rows.
  await page.getByText(/Session coverage:/).click();
  const coverage = page.getByText(/Session coverage:/).locator("xpath=ancestor::details");
  for (const name of ["Kimi Code", "Kilo Code", "Kilo CLI", "AStudio", "Every Code", "Claude Science"]) {
    await coverage.getByText(name, { selector: "span", exact: true }).first().waitFor();
  }
  await coverage.getByText("Request counters only").first().waitFor();
  await coverage.getByText("Included under its canonical source").first().waitFor();
  await coverage.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(screenshotDir, "desktop-06-platform-coverage.png"), fullPage: true });

  await verifyViewport(page, { label: "mobile", viewport: { width: 390, height: 844 }, mobile: true });

  console.log(`OK: mixed harness sessions rendered, filtered, searched, sorted and expanded on desktop + mobile. Screenshots: ${screenshotDir}`);
} finally {
  await browser.close();
}
