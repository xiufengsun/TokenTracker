const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { once } = require("node:events");
const { test } = require("node:test");
const { createLocalApiHandler } = require("../src/lib/local-api");
const { recordAgentActivity } = require("../src/lib/agent-activity");

test("pet metadata and avatar uploads stay on authenticated loopback, not the usage queue", async (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "tt-pet-local-"));
  const oldPets = process.env.TOKENTRACKER_PETS_DIR;
  process.env.TOKENTRACKER_PETS_DIR = path.join(sandbox, "pets");
  const queuePath = path.join(sandbox, "queue.jsonl");
  const original = '{"source":"codex","total_tokens":1}\n';
  fs.writeFileSync(queuePath, original);
  recordAgentActivity(sandbox, "workbuddy", "UserPromptSubmit", { session_id: "private", prompt: "secret" });
  const handler = createLocalApiHandler({ queuePath, trackerDataDir: sandbox, localHosts: ["tt.local"] });
  const server = http.createServer(async (req, res) => {
    if (!await handler(req, res, new URL(req.url, "http://localhost"))) res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (oldPets === undefined) delete process.env.TOKENTRACKER_PETS_DIR;
    else process.env.TOKENTRACKER_PETS_DIR = oldPets;
    fs.rmSync(sandbox, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const get = (url, opts) => fetch(base + url, opts);
  const token = (await (await get("/api/local-auth")).json()).token;
  const auth = { "x-tokentracker-local-auth": token };
  const status = "/functions/tokentracker-agent-activity";
  assert.equal((await get(status)).status, 401);
  assert.equal((await get(status, { headers: { ...auth, origin: "https://example.com" } })).status, 401);
  assert.equal((await get(status, { headers: { ...auth, "sec-fetch-site": "cross-site" } })).status, 401);
  const response = await get(status, { headers: auth });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.activeSessions, 1);
  assert.equal(body.latestSource, "workbuddy");
  assert.ok(!JSON.stringify(body).includes("secret"));

  // A synthetic WebP dimension header, matching existing package tests.
  const atlas = Buffer.alloc(30);
  atlas.write("RIFF", 0, "ascii"); atlas.writeUInt32LE(22, 4);
  atlas.write("WEBP", 8, "ascii"); atlas.write("VP8X", 12, "ascii");
  atlas.writeUInt32LE(10, 16); atlas.writeUIntLE(1535, 24, 3); atlas.writeUIntLE(1871, 27, 3);
  const avatar = "/api/pets/import-avatar";
  const headers = { ...auth, "content-type": "image/webp", "x-tokentracker-pet-name": "Local%20Avatar" };
  assert.equal((await get(avatar, { method: "POST", body: atlas, headers: { ...headers, origin: "https://example.com" } })).status, 401);
  const uploaded = await get(avatar, { method: "POST", body: atlas, headers });
  assert.equal(uploaded.status, 200);
  const { pet } = await uploaded.json();
  assert.equal(pet.displayName, "Local Avatar");
  assert.equal((await get(pet.assetUrl)).status, 200);
  assert.equal((await get(pet.assetUrl, { headers: { origin: "https://example.com" } })).status, 403);
  const remove = (id, origin) => get("/functions/tokentracker-pets", {
    method: "POST", headers: { ...auth, "content-type": "application/json", origin },
    body: JSON.stringify({ action: "remove", id }),
  });
  assert.equal((await remove("  " + pet.id.toUpperCase() + "  ", "http://tt.local")).status, 403);
  assert.equal((await get(pet.assetUrl)).status, 200);
  assert.equal((await remove(pet.id, base)).status, 200);
  assert.equal((await get(pet.assetUrl)).status, 404);
  assert.equal(fs.readFileSync(queuePath, "utf8"), original);
});
