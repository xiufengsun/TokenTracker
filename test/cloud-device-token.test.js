"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { bindCloudUploadOwner, createCloudDeviceTokenStore } = require("../src/lib/cloud-device-token");
const { DEFAULT_BASE_URL, CLOUDFLARE_API_URL } = require("../src/lib/runtime-config");

const binding = { userId: "account-a", baseUrl: "https://backend.test", machineId: "machine-a" };

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tt-device-store-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, file: path.join(dir, "cloud-device-token.json") };
}

test("official same-owner cutover preserves the complete cursor and throttle across restart", async (t) => {
  const { dir } = await fixture(t);
  const owner = path.join(dir, "cloud-upload-owner.json");
  const state = path.join(dir, "queue.state.json");
  const throttle = path.join(dir, "upload.throttle.json");
  const prefix = '{"offset":123,"cloudBaselineOffset":123,"updatedAt":"before","note":"keep"}';
  const cooldown = '{"serverNextAllowedAtMs":1796126400000}';
  await fs.writeFile(owner, JSON.stringify({ ownerId: "A", baseUrl: DEFAULT_BASE_URL + "/" }));
  await fs.writeFile(state, prefix);
  await fs.writeFile(throttle, cooldown);
  bindCloudUploadOwner(dir, "A", CLOUDFLARE_API_URL + "/");
  bindCloudUploadOwner(dir, "A", CLOUDFLARE_API_URL);
  assert.deepEqual(JSON.parse(await fs.readFile(owner)), { ownerId: "A", baseUrl: CLOUDFLARE_API_URL });
  assert.equal(await fs.readFile(state, "utf8"), prefix);
  assert.equal(await fs.readFile(throttle, "utf8"), cooldown);
});

for (const [label, previous, next] of [
  ["different account", { ownerId: "B", baseUrl: DEFAULT_BASE_URL }, CLOUDFLARE_API_URL],
  ["different custom backend", { ownerId: "A", baseUrl: "https://one.test" }, "https://two.test"],
  ["custom to official", { ownerId: "A", baseUrl: "https://one.test" }, CLOUDFLARE_API_URL],
  ["official rollback", { ownerId: "A", baseUrl: CLOUDFLARE_API_URL }, DEFAULT_BASE_URL],
  ["malformed binding", { ownerId: "A", baseUrl: [DEFAULT_BASE_URL] }, CLOUDFLARE_API_URL],
  ["unbound cursor", null, CLOUDFLARE_API_URL],
]) {
  test(`upload binding resets the cursor and clears throttle on ${label}`, async (t) => {
    const { dir } = await fixture(t);
    const owner = path.join(dir, "cloud-upload-owner.json");
    const state = path.join(dir, "queue.state.json");
    const throttle = path.join(dir, "upload.throttle.json");
    if (previous) await fs.writeFile(owner, JSON.stringify(previous));
    await fs.writeFile(state, '{"offset":100,"cloudBaselineOffset":100}');
    await fs.writeFile(throttle, '{"lastSuccessMs":1}');
    bindCloudUploadOwner(dir, "A", next);
    const reset = JSON.parse(await fs.readFile(state));
    assert.equal(reset.offset, 0);
    assert.equal(Object.hasOwn(reset, "cloudBaselineOffset"), false);
    assert.deepEqual(JSON.parse(await fs.readFile(owner)), { ownerId: "A", baseUrl: next });
    await assert.rejects(fs.stat(throttle), { code: "ENOENT" });
    await fs.writeFile(state, '{"offset":40}');
    bindCloudUploadOwner(dir, "A", next);
    assert.equal(await fs.readFile(state, "utf8"), '{"offset":40}', "rebind replays once");
  });
}

test("CLI credentials without a user_id resume only their own checkpoint", async t => {
  const { dir } = await fixture(t);
  const owner = path.join(dir, "cloud-upload-owner.json");
  const state = path.join(dir, "queue.state.json");
  const bind = token => bindCloudUploadOwner(dir, null, DEFAULT_BASE_URL, { deviceToken: token });
  bind("unknown-token-1");
  assert.ok(!(await fs.readFile(owner, "utf8")).includes("unknown-token-1"));
  await fs.writeFile(state, '{"offset":40,"cloudBaselineOffset":40}');
  bind("unknown-token-1");
  assert.deepEqual(JSON.parse(await fs.readFile(state)), { offset: 40, cloudBaselineOffset: 40 });
  bind("unknown-token-2");
  const reset = JSON.parse(await fs.readFile(state));
  assert.equal(reset.offset, 0);
  assert.equal(Object.hasOwn(reset, "cloudBaselineOffset"), false);
});

test("disk reuse requires the exact owner, API base and machine identity", async (t) => {
  const { dir, file } = await fixture(t);
  assert.equal(createCloudDeviceTokenStore(file).set(binding, "device-a"), true);
  const store = createCloudDeviceTokenStore(file);
  assert.equal(store.get({ ...binding, baseUrl: `${binding.baseUrl}/` }), null);
  assert.equal(store.get({ ...binding, machineId: "machine-b" }), null);
  assert.equal(store.get(binding), "device-a");
  store.invalidate("unrelated-token");
  store.clear({ ...binding, userId: "account-b" });
  assert.equal(store.get(binding), "device-a");
  assert.deepEqual(await fs.readdir(dir), [path.basename(file)]);
  assert.equal(store.get({ ...binding, userId: "account-b" }), null);
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("cache read repairs private permissions and matching revocation removes the file", async (t) => {
  const { file } = await fixture(t);
  await fs.writeFile(file, JSON.stringify({ version: 1, ...binding, token: "device-a" }), { mode: 0o644 });
  const store = createCloudDeviceTokenStore(file);
  assert.equal(store.get(binding), "device-a");
  if (process.platform !== "win32") assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  store.invalidate("device-a");
  await assert.rejects(fs.stat(file), { code: "ENOENT" });
});

test("malformed or unbound disk credentials are never reused", async (t) => {
  const { file } = await fixture(t);
  for (const data of ["{", JSON.stringify({ version: 1, token: "unbound-token" })]) {
    await fs.writeFile(file, data);
    assert.equal(createCloudDeviceTokenStore(file).get(binding), null);
  }
});

test("a symlink cache is rejected without reading or chmodding its target", { skip: process.platform === "win32" }, async (t) => {
  const { dir, file } = await fixture(t);
  const target = path.join(dir, "another-owner.json");
  await fs.writeFile(target, JSON.stringify({ version: 1, ...binding, token: "other-token" }), { mode: 0o644 });
  await fs.symlink(target, file);
  assert.equal(createCloudDeviceTokenStore(file).get(binding), null);
  assert.equal((await fs.stat(target)).mode & 0o777, 0o644);
});

test("unchanged credentials skip rewrite after load preserves version equality", async (t) => {
  const { file } = await fixture(t);
  const store = createCloudDeviceTokenStore(file);
  assert.equal(store.set(binding, "device-a"), true);
  const before = await fs.readFile(file, "utf8");
  // Force a fresh store so load() goes through readCloudDeviceTokenEntry.
  const reloaded = createCloudDeviceTokenStore(file);
  assert.equal(reloaded.get(binding), "device-a");
  assert.equal(reloaded.set(binding, "device-a"), true);
  assert.equal(await fs.readFile(file, "utf8"), before);
});

