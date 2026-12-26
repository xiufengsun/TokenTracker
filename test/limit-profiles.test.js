"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { createLimitProfiles, ProfileError } = require("../src/lib/limit-profiles");
const { fetchAntigravityLimits, CLI_CACHE_FILE } = require("../src/lib/antigravity-cli-limits");
const { recordAntigravityStatusline } = require("../src/lib/antigravity-statusline");
const { fetchTraeCnLimits, normalizeEntitlements } = require("../src/lib/trae-cn-limits");
const { createLocalApiHandler } = require("../src/lib/local-api");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-limit-profiles-"));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return dir;
}

test("Antigravity homes isolate four windows, CLI environments, refreshes and sign-out from the main card", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work profile");
  const other = path.join(home, "other");
  for (const root of [home, work, other]) {
    fs.mkdirSync(path.join(root, ".gemini", "antigravity-cli"), { recursive: true });
  }
  const binary = path.join(home, process.platform === "win32" ? "antigravity.exe" : "antigravity");
  fs.writeFileSync(binary, "", { mode: 0o755 });
  const env = { HOME: home, USERPROFILE: home, GEMINI_HOME: path.join(home, ".gemini"),
    AGY_ADC_AUTH: "true", GOOGLE_APPLICATION_CREDENTIALS: "private", GEMINI_API_KEY: "private",
    TOKENTRACKER_ANTIGRAVITY_CLI_PATH: binary };
  const calls = [];
  let time = Date.parse("2026-12-20T10:00:00Z");
  let error = "";
  const commandRunner = (command, args, options) => {
    calls.push({ command, args, options });
    if (args.includes("--help")) return { status: 0, stderr: "Usage: antigravity usage [flags]" };
    const root = options.env.HOME;
    if (root === work && error) return { status: 1, stderr: error };
    const remaining = root === home ? 0.1 : root === work ? 0.5 : 0.9;
    const buckets = ["3p-weekly", "3p-5h", "gemini-weekly", "gemini-5h"].map((id, i) => ({
      id, remaining_fraction: remaining - i / 100, private: "secret",
      reset_time: new Date(time + (root === work && i === 3 ? 30000 : 600000)).toISOString(),
    }));
    return { status: 0, stdout: JSON.stringify({ status: "SUCCESS", response: "private",
      command: { name: "usage", data: { groups: [{ buckets }] } } }) };
  };
  const options = { home, env, trackerDir: home, commandRunner, now: () => time };
  const main = await fetchAntigravityLimits({ ...options, nowMs: time });
  assert.equal(main.primary_window.used_percent, 90);
  recordAntigravityStatusline({ product: "antigravity", quota: {
    "3p-weekly": { remaining_fraction: 0.2 },
  } }, { trackerDir: home, nowMs: time + 1 });
  const snapshots = () => [CLI_CACHE_FILE, "antigravity-statusline-quota.json"].map(file =>
    fs.readFileSync(path.join(home, file), "utf8"));
  const before = snapshots();
  calls.length = 0;
  const profiles = createLimitProfiles(options);
  const add = root => profiles.change("add", { provider: "antigravity", root, name: "Team" });
  assert.throws(() => add(home), ProfileError);
  assert.throws(() => add(path.join(home, ".gemini")), ProfileError);
  add("~/work profile");
  assert.throws(() => add(work), /duplicate/);
  const [a, b] = add(other);
  const [row, same, second] = await Promise.all([profiles.refresh(a.id), profiles.refresh(a.id), profiles.refresh(b.id)]);
  assert.deepEqual(row, same);
  assert.deepEqual([row.primary_window, row.secondary_window, row.tertiary_window, row.quaternary_window]
    .map(w => w.used_percent), [50, 51, 52, 53]);
  assert.equal(row.quaternary_window.reset_at, new Date(time + 30000).toISOString());
  assert.equal(row.fetched_at, new Date(time).toISOString());
  assert.equal(second.primary_window.used_percent, 10);
  assert.doesNotMatch(JSON.stringify([a, b, row, second]), /private|secret|work profile|\.gemini/);
  assert.equal(calls.length, 2);
  for (const [i, { command, args, options }] of calls.entries()) {
    const root = [work, other][i];
    assert.equal(command, binary);
    assert.deepEqual(args, ["usage", "--json"]);
    assert.equal(options.useShell, false);
    assert.equal(options.env.HOME, root);
    assert.equal(options.env.USERPROFILE, root);
    assert.equal(options.env.GEMINI_HOME, path.join(root, ".gemini"));
    assert.equal(options.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
    assert.equal(options.env.AGY_ADC_AUTH, undefined);
    assert.doesNotMatch(JSON.stringify(options.env), /private/);
  }
  time += 30000;
  profiles.change("rename", { id: a.id, name: "Work" });
  assert.equal((await profiles.refresh(a.id)).fetched_at, new Date(time).toISOString());
  assert.equal(calls.length, 3, "the fourth window alone can expire a cached profile");
  error = "Not signed in: private";
  assert.deepEqual(await profiles.refresh(a.id, true), { status: "signin" });
  error = "429 Too many requests";
  assert.deepEqual(await profiles.refresh(a.id), { status: "rate_limited" });
  assert.deepEqual(await profiles.refresh(b.id), second);
  assert.equal(calls.length, 5);
  assert.deepEqual(snapshots(), before);
  assert.equal(env.HOME, home);
  assert.equal(fs.existsSync(path.join(home, "limit-history")), false);
  assert.equal(createLimitProfiles(options).list()[0].name, "Work");
  profiles.change("remove", { id: a.id });
  await assert.rejects(profiles.refresh(a.id), /not_found/);
  assert.ok(fs.existsSync(path.join(work, ".gemini", "antigravity-cli")));
});

test("three opt-in Codex profiles use independent read-only sessions, caches and error states", async t => {
  const home = temp(t);
  const calls = [];
  const profiles = createLimitProfiles({ trackerDir: home, home, fetchImpl: async (url, opts) => {
    assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(opts.redirect, "error");
    const account = opts.headers["ChatGPT-Account-Id"];
    calls.push(account);
    if (account === "private-1") return new Response("", { status: 401 });
    return Response.json({ plan_type: "plus", rate_limit: {
      primary_window: { used_percent: account === "private-0" ? 25 : 65, limit_window_seconds: 604800,
        reset_at: 1950000000, private: "secret-data" },
      secondary_window: { used_percent: 3, limit_window_seconds: 18000, reset_at: 1950000000 },
    } });
  } });
  const files = [];
  for (let i = 0; i < 3; i++) {
    const root = path.join(home, "account-" + i);
    fs.mkdirSync(root);
    const bytes = JSON.stringify({ tokens: { access_token: "fixture", refresh_token: "do-not-refresh", account_id: "private-" + i } });
    const file = path.join(root, "auth.json");
    fs.writeFileSync(file, bytes);
    files.push({ file, bytes });
    profiles.change("add", { provider: "codex", root: "~/account-" + i, name: "profile " + i });
  }
  const list = profiles.list();
  const fetchAll = () => Promise.all(list.map(p => profiles.refresh(p.id)));
  const [rows, again] = await Promise.all([fetchAll(), fetchAll()]);
  assert.deepEqual(rows, again);
  assert.deepEqual(rows.map(p => p.status), ["ok", "signin", "ok"]);
  assert.equal(rows[0].plan_label, "plus");
  assert.equal(rows[0].primary_window.used_percent, 3);
  assert.equal(rows[0].secondary_window.used_percent, 25);
  assert.equal(rows[2].secondary_window.used_percent, 65);
  assert.equal(calls.filter(id => id === "private-0").length, 1);
  assert.doesNotMatch(JSON.stringify([list, rows]), /private-|fixture|secret-data|auth.json|do-not-refresh|account-/);
  assert.ok(!fs.readFileSync(path.join(home, "limit-profiles.json"), "utf8").includes("fixture"));
  for (const { file, bytes } of files) assert.equal(fs.readFileSync(file, "utf8"), bytes);
  await profiles.refresh(list[0].id, true);
  assert.equal(calls.filter(id => id === "private-0").length, 2);
  fs.writeFileSync(files[0].file, files[1].bytes);
  assert.equal((await profiles.refresh(list[0].id)).status, "signin", "a login change bypasses the old cache");
  assert.throws(() => profiles.change("add", { provider: "codex", root: "~/account-1", name: "repeat" }), ProfileError);
  profiles.change("rename", { id: list[0].id, name: "Personal" });
  assert.equal(profiles.list()[0].name, "Personal");
  profiles.change("remove", { id: list[0].id });
  assert.equal(createLimitProfiles({ trackerDir: home }).list().length, 2);
  await assert.rejects(profiles.refresh(list[0].id), ProfileError);
  assert.ok(fs.existsSync(files[0].file));
});

test("Qoder credit samples stay local to a login and root, survive restart and are removed on disconnect", async t => {
  const home = temp(t);
  let used = 20;
  let user = "private-one";
  let time = Date.parse("2026-12-14T00:00:00Z");
  const options = { trackerDir: home, home, now: () => time,
    readQoderCn: async ({ env }) => {
      assert.equal(env.QODERCN_CONFIG_DIR, fs.realpathSync(home));
      return { userId: user, token: "private-token" };
    },
    fetchImpl: async (url, opts) => {
      assert.equal(url, "https://openapi.qoder.com.cn/api/v2/quota/usage");
      assert.equal(opts.redirect, "error");
      return Response.json({ user_id: user, user_type: "personal_pro",
        user_quota: { total: 100, used, remaining: 100 - used, percentage: used / 100, unit: "credits" },
        add_on_quota: { total: 20, used: 2, remaining: 18, unit: "credits" } });
    },
  };
  let profiles = createLimitProfiles(options);
  const [{ id }] = profiles.change("add", { provider: "qoderCn", root: home, name: "Work" });
  assert.equal((await profiles.refresh(id)).history.length, 1);
  assert.equal((await profiles.refresh(id, true)).history.length, 1);
  used = 29; time += 300000;
  const next = await profiles.refresh(id);
  assert.deepEqual(next.history.map(p => p.plan.used_credits), [20, 29]);
  assert.equal(next.history.at(-1).addon.remaining_credits, 18);
  user = "private-two";
  assert.equal((await profiles.refresh(id)).history.length, 1);
  user = "private-one";
  profiles = createLimitProfiles(options);
  const history = path.join(home, "limit-history", id + ".json");
  assert.equal((await profiles.refresh(id)).history.length, 2);
  assert.doesNotMatch(fs.readFileSync(history, "utf8"), /private-|token|\.auth/);
  assert.equal(fs.existsSync(path.join(home, "queue.jsonl")), false);
  profiles.change("remove", { id });
  assert.equal(fs.existsSync(history), false);
});

test("profile API requires loopback auth and never returns config paths", async t => {
  const home = temp(t);
  const handler = createLocalApiHandler({ queuePath: path.join(home, "queue.jsonl") });
  const server = http.createServer((req, res) => handler(req, res, new URL(req.url, "http://localhost")));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = (await (await fetch(base + "/api/local-auth")).json()).token;
  const endpoint = base + "/functions/tokentracker-limit-profiles";
  const post = (body, headers) => fetch(endpoint, { method: "POST", headers: { "x-tokentracker-local-auth": auth, ...headers }, body: JSON.stringify(body) });
  assert.equal((await fetch(endpoint)).status, 401);
  assert.equal((await post({ action: "add" }, { "sec-fetch-site": "cross-site" })).status, 401);
  const payload = { action: "add", provider: "codex", root: home, name: "Local" };
  assert.equal((await post({ ...payload, root: "not-an-absolute-root" })).status, 400);
  const list = await (await post(payload)).json();
  assert.deepEqual(Object.keys(list.profiles[0]).sort(), ["id", "name", "provider"]);
  const id = list.profiles[0].id;
  assert.deepEqual(await (await post({ action: "refresh", id })).json(), { status: "signin" });
  assert.equal((await post({ action: "remove", id })).status, 200);
  assert.equal((await post({ action: "refresh", id })).status, 400);
});

test("TRAE CN stays off without opt-in and distinguishes sign-in errors from invalid responses", async () => {
  assert.deepEqual(await fetchTraeCnLimits({ env: {}, readAuth: assert.fail, fetchImpl: assert.fail }), { status: "disabled" });
  const opts = { env: { TOKENTRACKER_TRAE_CN_USAGE: "1" }, readAuth: () => ({ token: "fixture" }) };
  assert.equal((await fetchTraeCnLimits({ ...opts, fetchImpl: async () => new Response("", { status: 401 }) })).status, "signin");
  assert.equal((await fetchTraeCnLimits({ ...opts, fetchImpl: async () => Response.json({}) })).status, "invalid_response");
  const calls = [];
  const pack = (limit, used, expires) => ({ group_name: "paid", entitlement_base_info: {
    end_time: expires, quota: { credits_limit: limit }, product_extra: { package_extra: { package_name: "Plan" } },
  }, usage: { credits_amount: used } });
  const data = await fetchTraeCnLimits({ ...opts, nowMs: 100000, fetchImpl: async (url, request) => {
    calls.push(url);
    assert.equal(new URL(url).hostname, "api.trae.cn");
    assert.equal(request.redirect, "error");
    assert.equal(request.method, "POST");
    assert.equal(request.body, "{}");
    assert.equal(request.headers.Authorization, "Cloud-IDE-JWT fixture");
    if (calls.length === 1) return new Response("");
    return Response.json({ user_entitlement_pack_list: [
      {}, pack(1000, 125.5, 500), pack(200, 200, 200), pack(50, 20, 500), pack(100, 5, 300), pack(10, 0, 50),
    ] });
  } });
  assert.equal(calls.length, 2);
  assert.equal(data.primary_window.remaining_credits, 999.5);
  assert.equal(data.primary_window.limit_credits, 1350);
  assert.deepEqual(data.grants.map(item => item.remaining_credits), [95, 904.5]);
  assert.equal(normalizeEntitlements({ user_entitlement_pack_list: [pack(100, null, 500)] }, 100000), null);
});
