"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { createLimitProfiles, ProfileError } = require("../src/lib/limit-profiles");
const { fetchAntigravityLimits, resetAntigravityCliCache, CLI_CACHE_FILE } = require("../src/lib/antigravity-cli-limits");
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
    assert.equal(options.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(options.env.GEMINI_API_KEY, undefined);
    assert.notEqual(options.env.HOME, home);
    assert.notEqual(options.env.USERPROFILE, home);
    for (const value of Object.values(options.env)) {
      assert.notEqual(value, "private");
      assert.notEqual(value, env.GOOGLE_APPLICATION_CREDENTIALS);
      assert.notEqual(value, env.GEMINI_API_KEY);
      assert.notEqual(value, env.GEMINI_HOME);
    }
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

function idToken(sub) {
  const payload = Buffer.from(JSON.stringify({ sub, email: sub + "@example.test" })).toString("base64url");
  return "hdr." + payload + ".sig";
}

function writeAntigravityLogin(root, sub, accessToken = "secret-access") {
  const dir = path.join(root, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "antigravity-oauth-token"), JSON.stringify({
    token: { access_token: accessToken, refresh_token: "secret-refresh", token_type: "Bearer" },
    auth_method: "consumer",
    id_token: idToken(sub),
  }));
}

function antigravityUsage(remaining, time) {
  const buckets = ["3p-weekly", "3p-5h", "gemini-weekly", "gemini-5h"].map((id, i) => ({
    id, remaining_fraction: remaining - i / 100,
    reset_time: new Date(time + 600000).toISOString(),
  }));
  return { status: 0, stdout: JSON.stringify({ status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ buckets }] } } }) };
}

test("Antigravity profile cache follows the file login and reuses an unchanged login", async t => {
  resetAntigravityCliCache();
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  writeAntigravityLogin(work, "account-a");
  const binary = path.join(home, process.platform === "win32" ? "agy.exe" : "agy");
  fs.writeFileSync(binary, "", { mode: 0o755 });
  const env = { HOME: home, USERPROFILE: home, TOKENTRACKER_ANTIGRAVITY_CLI_PATH: binary };
  const calls = [];
  let remaining = 0.4;
  const time = Date.parse("2026-12-20T10:00:00Z");
  const commandRunner = (command, args, options) => {
    calls.push({ command, args, home: options.env.HOME });
    if (args.includes("--help")) return { status: 0, stderr: "Usage: agy usage [flags]" };
    if (!fs.existsSync(path.join(options.env.HOME, ".gemini", "antigravity-cli", "antigravity-oauth-token"))) {
      return { status: 1, stderr: "Not signed in" };
    }
    return antigravityUsage(remaining, time);
  };
  const profiles = createLimitProfiles({ home, env, trackerDir: home, commandRunner, now: () => time });
  const [{ id }] = profiles.change("add", { provider: "antigravity", root: work, name: "Work" });
  const first = await profiles.refresh(id);
  assert.equal(first.status, "ok");
  assert.equal(first.primary_window.used_percent, 60);
  const afterFirst = calls.filter(call => call.args.includes("--json")).length;
  writeAntigravityLogin(work, "account-a", "rotated-access");
  remaining = 0.1;
  assert.deepEqual(await profiles.refresh(id), first, "an unchanged login reuses the cached quota");
  assert.equal(calls.filter(call => call.args.includes("--json")).length, afterFirst);

  writeAntigravityLogin(work, "account-b");
  remaining = 0.2;
  const switched = await profiles.refresh(id);
  assert.equal(switched.status, "ok");
  assert.equal(switched.primary_window.used_percent, 80);
  assert.equal(calls.filter(call => call.args.includes("--json")).length, afterFirst + 1);
  assert.doesNotMatch(JSON.stringify([profiles.list(), first, switched]), /secret-|account-|example\.test|id_token/);

  fs.rmSync(path.join(work, ".gemini", "antigravity-cli", "antigravity-oauth-token"));
  assert.deepEqual(await profiles.refresh(id), { status: "signin" });
});

test("a registry with an unknown provider still loads known profiles", async t => {
  const home = fs.realpathSync(temp(t));
  const root = path.join(home, "codex");
  fs.mkdirSync(root);
  const known = {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "codex",
    name: "Personal",
    root,
  };
  const future = {
    id: "22222222-2222-4222-8222-222222222222",
    provider: "future-cli",
    name: "Later",
    root,
  };
  fs.writeFileSync(path.join(home, "limit-profiles.json"), JSON.stringify([known, future]));
  const profiles = createLimitProfiles({ trackerDir: home, home });
  assert.deepEqual(profiles.list(), [{ id: known.id, provider: "codex", name: "Personal" }]);
  profiles.change("rename", { id: known.id, name: "Renamed" });
  const saved = JSON.parse(fs.readFileSync(path.join(home, "limit-profiles.json"), "utf8"));
  assert.equal(saved.some(profile => profile.provider === "future-cli"), true);
  assert.equal(saved.find(profile => profile.id === known.id).name, "Renamed");
});

test("Antigravity profiles stay out of the shared registry an older reader loads", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  const codex = path.join(home, "codex");
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(codex);
  const profiles = createLimitProfiles({ trackerDir: home, home });
  profiles.change("add", { provider: "codex", root: codex, name: "Codex" });
  profiles.change("add", { provider: "antigravity", root: work, name: "Work" });
  const shared = JSON.parse(fs.readFileSync(path.join(home, "limit-profiles.json"), "utf8"));
  const olderProviders = new Set(["codex", "qoder", "qoderCn"]);
  assert.equal(shared.every(profile => olderProviders.has(profile.provider) &&
    /^[0-9a-f-]{36}$/.test(profile.id) && typeof profile.name === "string" && path.isAbsolute(profile.root)), true);
  assert.deepEqual(profiles.list().map(profile => profile.provider).sort(), ["antigravity", "codex"]);
  const sidecar = JSON.parse(fs.readFileSync(path.join(home, "limit-profiles-antigravity.json"), "utf8"));
  assert.equal(sidecar.length, 1);
  assert.equal(sidecar[0].provider, "antigravity");
});

test("a leftover Antigravity row in the shared registry is migrated without dropping Codex", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  const codex = path.join(home, "codex");
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(codex);
  fs.writeFileSync(path.join(home, "limit-profiles.json"), JSON.stringify([
    { id: "11111111-1111-4111-8111-111111111111", provider: "codex", name: "Codex", root: fs.realpathSync(codex) },
    { id: "33333333-3333-4333-8333-333333333333", provider: "antigravity", name: "Work", root: fs.realpathSync(work) },
  ]));
  const profiles = createLimitProfiles({ trackerDir: home, home });
  assert.deepEqual(profiles.list().map(profile => profile.name), ["Codex", "Work"]);
  const shared = JSON.parse(fs.readFileSync(path.join(home, "limit-profiles.json"), "utf8"));
  assert.deepEqual(shared.map(profile => profile.provider), ["codex"]);
});

test("a damaged Antigravity sidecar leaves shared profiles usable and stays intact", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  const codex = path.join(home, "codex");
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(codex);
  const row = { id: "11111111-1111-4111-8111-111111111111", provider: "codex", name: "Codex", root: fs.realpathSync(codex) };
  const sharedFile = path.join(home, "limit-profiles.json");
  const sidecarFile = path.join(home, "limit-profiles-antigravity.json");
  fs.writeFileSync(sharedFile, JSON.stringify([row]));
  const damaged = "{ not json";
  fs.writeFileSync(sidecarFile, damaged);
  const profiles = createLimitProfiles({ trackerDir: home, home });
  assert.deepEqual(profiles.list(), [{ id: row.id, provider: "codex", name: "Codex" }]);
  assert.deepEqual(await profiles.refresh(row.id), { status: "signin" });
  profiles.change("rename", { id: row.id, name: "Renamed" });
  assert.equal(profiles.list()[0].name, "Renamed");
  assert.equal(fs.readFileSync(sidecarFile, "utf8"), damaged);
  assert.throws(() => profiles.change("add", { provider: "antigravity", root: work, name: "Work" }), ProfileError);
  assert.equal(fs.readFileSync(sidecarFile, "utf8"), damaged);
});

test("migration saves the sidecar before removing shared rows and retries safely", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  const codex = path.join(home, "codex");
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(codex);
  const codexRow = { id: "11111111-1111-4111-8111-111111111111", provider: "codex", name: "Codex", root: fs.realpathSync(codex) };
  const agRow = { id: "33333333-3333-4333-8333-333333333333", provider: "antigravity", name: "Work", root: fs.realpathSync(work) };
  const sharedFile = path.join(home, "limit-profiles.json");
  const sidecarFile = path.join(home, "limit-profiles-antigravity.json");
  fs.writeFileSync(sharedFile, JSON.stringify([codexRow, agRow]));
  const realRename = fs.renameSync;
  let blockSidecar = true;
  let blockShared = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (blockSidecar && to === sidecarFile) throw Object.assign(new Error("sidecar denied"), { code: "EACCES" });
    if (blockShared && to === sharedFile) throw Object.assign(new Error("shared denied"), { code: "EACCES" });
    return realRename(from, to);
  });
  const profiles = createLimitProfiles({ trackerDir: home, home });
  assert.deepEqual(profiles.list().map(p => p.name), ["Codex", "Work"]);
  assert.equal(fs.existsSync(sidecarFile), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedFile, "utf8")).map(p => p.id), [codexRow.id, agRow.id]);
  blockSidecar = false;
  assert.deepEqual(profiles.list().map(p => p.name), ["Codex", "Work"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sidecarFile, "utf8")).map(p => p.id), [agRow.id]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedFile, "utf8")).map(p => p.id), [codexRow.id]);
  fs.writeFileSync(sharedFile, JSON.stringify([codexRow, agRow]));
  blockShared = true;
  assert.deepEqual(profiles.list().map(p => p.name), ["Codex", "Work"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sidecarFile, "utf8")).map(p => p.id), [agRow.id]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedFile, "utf8")).map(p => p.id), [codexRow.id, agRow.id]);
  blockShared = false;
  assert.deepEqual(profiles.list().map(p => p.name), ["Codex", "Work"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(sharedFile, "utf8")).map(p => p.id), [codexRow.id]);
});

test("ordinary profile changes write only the affected registry", async t => {
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  const codex = path.join(home, "codex");
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(codex);
  const profiles = createLimitProfiles({ trackerDir: home, home });
  const codexId = profiles.change("add", { provider: "codex", root: codex, name: "Codex" })
    .find(p => p.provider === "codex").id;
  const agId = profiles.change("add", { provider: "antigravity", root: work, name: "Work" })
    .find(p => p.provider === "antigravity").id;
  const sharedFile = path.join(home, "limit-profiles.json");
  const sidecarFile = path.join(home, "limit-profiles-antigravity.json");
  const beforeSidecar = fs.readFileSync(sidecarFile, "utf8");
  const realRename = fs.renameSync;
  let blockSidecar = true;
  let blockShared = false;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (blockSidecar && to === sidecarFile) throw Object.assign(new Error("sidecar denied"), { code: "EACCES" });
    if (blockShared && to === sharedFile) throw Object.assign(new Error("shared denied"), { code: "EACCES" });
    return realRename(from, to);
  });
  profiles.change("rename", { id: codexId, name: "Renamed Codex" });
  assert.equal(fs.readFileSync(sidecarFile, "utf8"), beforeSidecar);
  assert.equal(JSON.parse(fs.readFileSync(sharedFile, "utf8")).find(p => p.id === codexId).name, "Renamed Codex");
  blockSidecar = false;
  blockShared = true;
  profiles.change("rename", { id: agId, name: "Renamed Work" });
  assert.equal(JSON.parse(fs.readFileSync(sidecarFile, "utf8")).find(p => p.id === agId).name, "Renamed Work");
  assert.equal(JSON.parse(fs.readFileSync(sharedFile, "utf8")).some(p => p.id === agId), false);
});

test("a profile unsupported CLI result does not poison the main-account capability cache", async t => {
  resetAntigravityCliCache();
  t.after(() => resetAntigravityCliCache());
  const home = fs.realpathSync(temp(t));
  const work = path.join(home, "work");
  fs.mkdirSync(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
  fs.mkdirSync(path.join(work, ".gemini", "antigravity-cli"), { recursive: true });
  const binary = path.join(home, process.platform === "win32" ? "agy.exe" : "agy");
  fs.writeFileSync(binary, "", { mode: 0o755 });
  const env = { HOME: home, USERPROFILE: home, TOKENTRACKER_ANTIGRAVITY_CLI_PATH: binary };
  const time = Date.parse("2026-12-20T10:00:00Z");
  const commandRunner = (command, args, options) => {
    if (args.includes("--help")) return { status: 0, stderr: "Usage: agy usage [flags]" };
    if (options.env.HOME === work) return { status: 1, stderr: "unknown command usage" };
    return antigravityUsage(0.5, time);
  };
  const profiles = createLimitProfiles({ home, env, trackerDir: home, commandRunner, now: () => time });
  const [{ id }] = profiles.change("add", { provider: "antigravity", root: work, name: "Work" });
  assert.deepEqual(await profiles.refresh(id, true), { status: "unsupported" });
  const main = await fetchAntigravityLimits({ home, env, trackerDir: home, commandRunner, nowMs: time });
  assert.equal(main.configured, true);
  assert.equal(main.primary_window.used_percent, 50);
  assert.notEqual(main.limits_status, "unavailable");
});
