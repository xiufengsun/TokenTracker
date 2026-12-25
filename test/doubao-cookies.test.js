"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  DOUBAO_COOKIE_HOST_SUFFIX,
  DOUBAO_KEYCHAIN_ACCOUNT,
  DOUBAO_KEYCHAIN_SERVICE,
  resolveDoubaoDataDir,
  doubaoCookieDbPaths,
  deriveDoubaoKey,
  decryptDoubaoCookieValue,
  readDoubaoCookieSession,
  resetDoubaoKeychainCooldown,
} = require("../src/lib/doubao-cookies");

// Builds a Doubao-layout v10 blob: "v10" + 16-byte header + IV + AES-128-CBC,
// keyed by PBKDF2(secret, 'saltysalt', 1003, 16, sha1) — the non-standard
// layout reverse-engineered from Doubao 2.33.5.
function encryptDoubaoValue(plain, secret) {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv("aes-128-cbc", deriveDoubaoKey(secret), iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([Buffer.from("v10", "latin1"), crypto.randomBytes(16), iv, body]).toString("hex");
}

test("decryptDoubaoCookieValue round-trips the Doubao v10 layout", () => {
  const key = deriveDoubaoKey("keychain-secret");
  const hex = encryptDoubaoValue("session-value-123", "keychain-secret");
  assert.equal(decryptDoubaoCookieValue(hex, key), "session-value-123");
});

test("decryptDoubaoCookieValue rejects wrong keys, short blobs and non-v10 magic", () => {
  const key = deriveDoubaoKey("keychain-secret");
  const hex = encryptDoubaoValue("session-value-123", "keychain-secret");
  assert.equal(decryptDoubaoCookieValue(hex, deriveDoubaoKey("other-secret")), null);
  assert.equal(decryptDoubaoCookieValue("aabbcc", key), null);
  assert.equal(decryptDoubaoCookieValue("", key), null);
  assert.equal(decryptDoubaoCookieValue(null, key), null);
  const wrongMagic = Buffer.from(
    Buffer.from(hex, "hex").subarray().map((byte, index) => (index === 0 ? 0x78 : byte)),
  ).toString("hex");
  assert.equal(decryptDoubaoCookieValue(wrongMagic, key), null);
});

test("decryptDoubaoCookieValue rejects non-ASCII/control bytes and wrong-key PKCS#7 collisions", () => {
  const key = deriveDoubaoKey("keychain-secret");
  const encryptRaw = (rawBuffer, secret = "keychain-secret") => {
    const iv = crypto.randomBytes(16);
    const cipher = crypto.createCipheriv("aes-128-cbc", deriveDoubaoKey(secret), iv);
    const body = Buffer.concat([cipher.update(rawBuffer), cipher.final()]);
    return Buffer.concat([Buffer.from("v10", "latin1"), crypto.randomBytes(16), iv, body]).toString("hex");
  };

  assert.equal(decryptDoubaoCookieValue(encryptRaw(Buffer.from([0x80, 0xff, 0xfe])), key), null);
  assert.equal(decryptDoubaoCookieValue(encryptRaw(Buffer.from("bad\r\nvalue", "latin1")), key), null);
  assert.equal(decryptDoubaoCookieValue(encryptRaw(Buffer.from("nul\x00byte", "latin1")), key), null);
  assert.equal(decryptDoubaoCookieValue(encryptRaw(Buffer.from("del\x7fbyte", "latin1")), key), null);

  // Wrong-key AES-CBC passes PKCS#7 padding ~1/256 of the time; over 512
  // random ciphertexts we expect ~2 padding collisions, and all must still be
  // rejected instead of producing invalid ByteString header garbage.
  const wrongKey = deriveDoubaoKey("unrelated-secret");
  for (let i = 0; i < 512; i += 1) {
    assert.equal(decryptDoubaoCookieValue(encryptDoubaoValue("session-value", "keychain-secret"), wrongKey), null);
  }
});

test("resolveDoubaoDataDir honors DOUBAO_HOME and platform defaults", () => {
  assert.equal(
    resolveDoubaoDataDir({ home: "/home", env: { DOUBAO_HOME: "/custom/doubao" }, platform: "darwin" }),
    path.resolve("/custom/doubao"),
  );
  assert.equal(
    resolveDoubaoDataDir({ home: "/home", env: {}, platform: "darwin" }),
    path.join("/home", "Library", "Application Support", "Doubao"),
  );
  assert.equal(
    resolveDoubaoDataDir({ home: "/home", env: {}, platform: "win32" }),
    path.join("/home", "AppData", "Roaming", "Doubao"),
  );
  assert.equal(
    resolveDoubaoDataDir({ home: "/home", env: {}, platform: "linux" }),
    path.join("/home", ".config", "Doubao"),
  );
});

test("doubaoCookieDbPaths lists Default and Profile N stores only", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-dirs-"));
  try {
    for (const dir of ["Default", "Profile 1", "Profile 10", "Guest Profile", "System Profile"]) {
      fs.mkdirSync(path.join(dataDir, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(dataDir, "Default", "Cookies"), "db");
    fs.writeFileSync(path.join(dataDir, "Profile 1", "Cookies"), "db");
    fs.writeFileSync(path.join(dataDir, "Profile 10", "Cookies"), "db");
    fs.mkdirSync(path.join(dataDir, "Profile 2"), { recursive: true }); // no Cookies file
    const dbs = doubaoCookieDbPaths(dataDir);
    assert.equal(dbs.length, 3);
    assert.ok(dbs.every((dbPath) => dbPath.endsWith("Cookies")));
    assert.ok(dbs.every((dbPath) => !dbPath.includes("Guest Profile")));
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession prefers DOUBAO_COOKIE and never touches local stores", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-env-"));
  try {
    const session = await readDoubaoCookieSession({
      home,
      env: { DOUBAO_COOKIE: "sessionid=manual" },
      keychainReader: async () => {
        throw new Error("keychain must not be read when DOUBAO_COOKIE is set");
      },
      sqliteReader: {
        readJsonRowsAsync: async () => {
          throw new Error("cookie store must not be read when DOUBAO_COOKIE is set");
        },
      },
    });
    assert.deepEqual(session, { ok: true, cookieHeader: "sessionid=manual", source: "DOUBAO_COOKIE" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession reports no-data-dir without Doubao installed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-absent-"));
  try {
    const session = await readDoubaoCookieSession({ home, env: {}, keychainReader: async () => "secret" });
    assert.equal(session.ok, false);
    assert.equal(session.reason, "no-data-dir");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function writeDoubaoHome({ home, profileCookies }) {
  const dataDir = path.join(home, "Library", "Application Support", "Doubao");
  const dbs = [];
  profileCookies.forEach((cookies, index) => {
    const profileDir = index === 0 ? "Default" : `Profile ${index}`;
    fs.mkdirSync(path.join(dataDir, profileDir), { recursive: true });
    const dbPath = path.join(dataDir, profileDir, "Cookies");
    // A placeholder file: the injected sqliteReader never opens it, but
    // doubaoCookieDbPaths only lists profiles whose Cookies file exists.
    fs.writeFileSync(dbPath, "placeholder");
    dbs.push(dbPath);
  });
  return dbs;
}

test("readDoubaoCookieSession picks the most recently used signed-in profile", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-profiles-"));
  try {
    const dbs = writeDoubaoHome({ home, profileCookies: [[], []] });
    const secret = "kw-secret";
    let capturedArgs = null;
    const sqliteReader = {
      readJsonRowsAsync: async (dbPath) => {
        // Snapshot dirs are numbered in doubaoCookieDbPaths order: db-0 is
        // Default, db-1 is Profile 1.
        if (dbPath.includes("db-0")) {
          return [
            { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("stale-session", secret), last_access_utc: 100 },
          ];
        }
        return [
          { name: "sessionid_ss", encrypted_value_hex: encryptDoubaoValue("fresh-session", secret), last_access_utc: 900 },
          { name: "odin_tt", encrypted_value_hex: encryptDoubaoValue("odin", secret), last_access_utc: 900 },
        ];
      },
    };
    const session = await readDoubaoCookieSession({
      home,
      env: {},
      // The fixtures below build the macOS data-dir layout; pin the platform so
      // this unit test is deterministic on Linux/Windows runners too. Path
      // resolution itself is covered by the resolveDoubaoDataDir test above.
      platform: "darwin",
      keychainReader: async (args) => {
        capturedArgs = args;
        return secret;
      },
      sqliteReader,
    });
    assert.ok(session.ok, JSON.stringify(session));
    assert.equal(session.source, "local-keychain");
    assert.ok(session.cookieHeader.includes("sessionid_ss=fresh-session"), session.cookieHeader);
    assert.ok(!session.cookieHeader.includes("stale-session"), "must not mix cookies from the stale profile");
    assert.equal(capturedArgs?.service, DOUBAO_KEYCHAIN_SERVICE);
    assert.equal(capturedArgs?.account, DOUBAO_KEYCHAIN_ACCOUNT);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession distinguishes no-session, keychain and decrypt failures", async () => {
  const secret = "kw-secret";
  const makeHome = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

  const noSessionHome = makeHome("tokentracker-doubao-nosess-");
  const keychainHome = makeHome("tokentracker-doubao-kc-");
  const decryptHome = makeHome("tokentracker-doubao-dec-");
  try {
    writeDoubaoHome({ home: noSessionHome, profileCookies: [[], []] });
    writeDoubaoHome({ home: keychainHome, profileCookies: [[]] });
    writeDoubaoHome({ home: decryptHome, profileCookies: [[]] });

    const noSession = await readDoubaoCookieSession({
      home: noSessionHome,
      env: {},
      platform: "darwin",
      keychainReader: async () => "secret",
      sqliteReader: { readJsonRowsAsync: async () => [{ name: "ttwid", encrypted_value_hex: "aa", last_access_utc: 1 }] },
    });
    assert.deepEqual({ ok: noSession.ok, reason: noSession.reason }, { ok: false, reason: "no-session" });

    const emptyRows = { readJsonRowsAsync: async () => [] };
    const keychainDenied = await readDoubaoCookieSession({
      home: keychainHome,
      env: {},
      platform: "darwin",
      keychainReader: async () => null,
      sqliteReader: {
        ...emptyRows,
        readJsonRowsAsync: async () => [
          { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", secret), last_access_utc: 5 },
        ],
      },
    });
    assert.deepEqual({ ok: keychainDenied.ok, reason: keychainDenied.reason }, { ok: false, reason: "keychain-unavailable" });

    const decryptFailed = await readDoubaoCookieSession({
      home: decryptHome,
      env: {},
      platform: "darwin",
      keychainReader: async () => "wrong-keychain-secret",
      sqliteReader: {
        readJsonRowsAsync: async () => [
          { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", secret), last_access_utc: 5 },
        ],
      },
    });
    assert.deepEqual({ ok: decryptFailed.ok, reason: decryptFailed.reason }, { ok: false, reason: "decrypt-failed" });
  } finally {
    for (const dir of [noSessionHome, keychainHome, decryptHome]) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("cookie SQL filters to doubao hosts and exposes hex values", () => {
  const { DOUBAO_COOKIE_SQL } = require("../src/lib/doubao-cookies");
  assert.ok(DOUBAO_COOKIE_SQL.includes(DOUBAO_COOKIE_HOST_SUFFIX));
  assert.ok(/hex\(encrypted_value\)/.test(DOUBAO_COOKIE_SQL));
});

test("readDoubaoCookieSession cools down keychain failures and honors allowKeychain=false", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-cd-"));
  try {
    writeDoubaoHome({ home, profileCookies: [[]] });
    let calls = 0;
    const sqliteReader = {
      readJsonRowsAsync: async () => [
        { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", "secret-pw"), last_access_utc: 5 },
      ],
    };
    const baseMs = Date.parse("2030-07-29T00:00:00.000Z");
    const first = await readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs,
      keychainReader: async () => { calls += 1; return null; },
    });
    assert.equal(first.reason, "keychain-unavailable");
    assert.equal(calls, 1);

    const cooled = await readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs + 60_000,
      keychainReader: async () => { calls += 1; return "secret-pw"; },
    });
    assert.equal(cooled.reason, "keychain-unavailable");
    assert.equal(cooled.cachedCooldown, true);
    assert.equal(calls, 1);

    const skipped = await readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs + 60_000,
      allowKeychain: false,
      forceRefresh: true,
      keychainReader: async () => { calls += 1; return "secret-pw"; },
    });
    assert.equal(skipped.reason, "keychain-skipped");
    assert.equal(calls, 1);

    const retried = await readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs + 60_000,
      forceRefresh: true,
      keychainReader: async () => { calls += 1; return "secret-pw"; },
    });
    assert.equal(retried.ok, true);
    assert.equal(calls, 2);

    // Concurrent reads for the same dataDir share a single keychain invocation.
    const sharedHome = path.join(home, "shared");
    writeDoubaoHome({ home: sharedHome, profileCookies: [[]] });
    let resolveSecret;
    const sharedReader = () => {
      calls += 1;
      return new Promise((resolve) => { resolveSecret = resolve; });
    };
    const p1 = readDoubaoCookieSession({
      home: sharedHome,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs + 120_000,
      keychainReader: sharedReader,
    });
    const p2 = readDoubaoCookieSession({
      home: sharedHome,
      env: {},
      platform: "darwin",
      sqliteReader,
      nowMs: baseMs + 120_000,
      keychainReader: sharedReader,
    });
    await new Promise((r) => setImmediate(r));
    resolveSecret("secret-pw");
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession keeps one unanswered keychain prompt and remembers the answer", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-prompt-"));
  try {
    writeDoubaoHome({ home, profileCookies: [[]] });
    const prompts = [];
    const read = (extra = {}) => readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader: {
        readJsonRowsAsync: async () => [
          { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", "secret-pw"), last_access_utc: 5 },
        ],
      },
      keychainReader: () => new Promise((resolve) => { prompts.push(resolve); }),
      keychainWaitMs: 5,
      ...extra,
    });

    // The user has not answered yet: polls report it without waiting for them,
    // and neither a poll nor an explicit refresh opens a second prompt.
    const pending = Symbol("pending");
    const settle = (promise) => Promise.race([
      promise,
      new Promise((resolve) => { setTimeout(() => resolve(pending), 500); }),
    ]);
    const first = await settle(read());
    assert.equal(first.reason, "keychain-unavailable");
    resetDoubaoKeychainCooldown();
    await settle(read({ forceRefresh: true }));
    assert.equal(prompts.length, 1);

    // A late answer still counts, and later polls do not ask again.
    prompts[0]("secret-pw");
    assert.equal((await settle(read())).ok, true);
    assert.equal((await settle(read())).ok, true);
    assert.equal(prompts.length, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession cools down after a late denial and re-asks when the key stops working", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-denied-"));
  try {
    writeDoubaoHome({ home, profileCookies: [[]] });
    let answer = () => null;
    let calls = 0;
    let cookieSecret = "old-pw";
    const read = (extra = {}) => readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader: {
        readJsonRowsAsync: async () => [
          { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", cookieSecret), last_access_utc: 5 },
        ],
      },
      keychainReader: async () => { calls += 1; return answer(); },
      ...extra,
    });

    let deny;
    answer = () => new Promise((resolve) => { deny = resolve; });
    assert.equal((await read({ keychainWaitMs: 5 })).cachedCooldown, undefined);
    deny(null);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal((await read()).cachedCooldown, true);
    assert.equal(calls, 1);

    answer = () => cookieSecret;
    assert.equal((await read({ forceRefresh: true })).ok, true);
    cookieSecret = "new-pw";
    assert.equal((await read()).reason, "decrypt-failed");
    assert.equal((await read()).ok, true);
    assert.equal(calls, 3);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("readDoubaoCookieSession never kills `security` while its prompt may be open", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-doubao-timeout-"));
  try {
    writeDoubaoHome({ home, profileCookies: [[]] });
    let options = null;
    const session = await readDoubaoCookieSession({
      home,
      env: {},
      platform: "darwin",
      sqliteReader: {
        readJsonRowsAsync: async () => [
          { name: "sessionid", encrypted_value_hex: encryptDoubaoValue("s", "secret-pw"), last_access_utc: 5 },
        ],
      },
      securityRunner: (_bin, _args, opts) => {
        options = opts;
        return { status: 0, stdout: "secret-pw\n" };
      },
    });
    assert.equal(session.ok, true);
    assert.equal(options.timeout, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
