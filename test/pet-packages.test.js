const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { after, before, test } = require("node:test");

const pets = require("../src/lib/pet-packages");
const { petWebpFixture } = require("./helpers/pet-webp-fixture");

let root;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "tokentracker-pets-test-"));
  process.env.TOKENTRACKER_PETS_DIR = root;
  // Isolate the Codex-side sources so migration / reverse-import never read the real
  // ~/.codex/pets or an installed Codex.app during tests.
  process.env.TOKENTRACKER_CODEX_PETS_DIR = path.join(root, "codex-pets");
  process.env.TOKENTRACKER_CODEX_ASAR = path.join(root, "no-such-app.asar");
});
after(() => {
  delete process.env.TOKENTRACKER_PETS_DIR;
  delete process.env.TOKENTRACKER_CODEX_PETS_DIR;
  delete process.env.TOKENTRACKER_CODEX_ASAR;
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(root + "-avatars", { recursive: true, force: true });
});

function webpFixture(width, height) {
  if (width === 1536 && (height === 1872 || height === 2288)) return petWebpFixture(height);
  return webpHeader(width, height);
}

function webpHeader(width, height) {
  const buffer = Buffer.alloc(30);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(22, 4);
  buffer.write("WEBP", 8, "ascii");
  buffer.write("VP8X", 12, "ascii");
  buffer.writeUInt32LE(10, 16);
  buffer.writeUIntLE(width - 1, 24, 3);
  buffer.writeUIntLE(height - 1, 27, 3);
  return buffer;
}

const crcTable = Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value >>> 0;
});

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function storeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, contents] of Object.entries(files)) {
    const filename = Buffer.from(name);
    const data = Buffer.from(contents);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(filename.length, 26);
    locals.push(local, filename, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(filename.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, filename);
    offset += local.length + filename.length + data.length;
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralDirectory, end]);
}

function manifest(id, version = 1) {
  return Buffer.from(JSON.stringify({
    id,
    displayName: id === "v2-pet" ? "V2 Pet" : "V1 Pet",
    description: "A test pet package.",
    spritesheetPath: "spritesheet.webp",
    ...(version === 2 ? { spriteVersionNumber: 2 } : {}),
    kind: "creature",
  }));
}

test("validates V1 and V2 Codex atlas dimensions", () => {
  assert.equal(pets.validatePackageFiles(manifest("v1-pet"), webpFixture(1536, 1872)).manifest.spriteVersionNumber, 1);
  assert.equal(pets.validatePackageFiles(manifest("v2-pet", 2), webpFixture(1536, 2288)).manifest.spriteVersionNumber, 2);
  assert.throws(
    () => pets.validatePackageFiles(manifest("v2-pet", 2), webpFixture(1536, 1872)),
    /1536x2288/,
  );
  const explicitV1 = JSON.parse(manifest("v1-pet").toString("utf8"));
  explicitV1.spriteVersionNumber = 1;
  assert.throws(
    () => pets.validatePackageFiles(Buffer.from(JSON.stringify(explicitV1)), webpFixture(1536, 1872)),
    /must be 2 when provided/,
  );
});

test("imports and discovers an exact two-file standard package", async () => {
  const result = await pets.importPetZip(storeZip({
    "pet.json": manifest("v2-pet", 2),
    "spritesheet.webp": webpFixture(1536, 2288),
  }));
  assert.equal(result.id, "v2-pet");
  assert.equal(result.spriteVersionNumber, 2);
  assert.ok(fs.existsSync(path.join(root, "v2-pet", "pet.json")));
  assert.deepEqual(pets.listInstalledPets().map((pet) => pet.id), ["v2-pet"]);
});

test("rejects non-standard zip entries and reserved ids", async () => {
  await assert.rejects(
    pets.importPetZip(storeZip({
      "pet.json": manifest("extra-pet"),
      "spritesheet.webp": webpFixture(1536, 1872),
      "readme.txt": "unexpected",
    })),
    /only pet.json and spritesheet.webp/,
  );
  assert.throws(
    () => pets.validatePackageFiles(manifest("clawd"), webpFixture(1536, 1872)),
    /reserved/,
  );
});

test("parses only codex-pets.net detail and package URLs", () => {
  assert.equal(pets.petIdFromCodexPetsUrl("https://codex-pets.net/#/pets/samara-v2"), "samara-v2");
  assert.equal(pets.petIdFromCodexPetsUrl("https://codex-pets.net/api/pets/samara-v2/download"), "samara-v2");
  assert.throws(() => pets.petIdFromCodexPetsUrl("https://example.com/#/pets/samara-v2"), /Only/);
});

test("accepts pre-kind manifests and unknown future kinds (codex-pets.net legacy packages)", async () => {
  const legacy = JSON.parse(manifest("nimbus-like").toString("utf8"));
  delete legacy.kind;
  const result = await pets.importPetZip(storeZip({
    "pet.json": Buffer.from(JSON.stringify(legacy)),
    "spritesheet.webp": webpFixture(1536, 1872),
  }));
  assert.equal(result.id, "nimbus-like");
  assert.equal("kind" in result, false);
  const installed = JSON.parse(fs.readFileSync(path.join(root, "nimbus-like", "pet.json"), "utf8"));
  assert.equal("kind" in installed, false);
  assert.ok(pets.listInstalledPets().some((pet) => pet.id === "nimbus-like"));

  const future = { ...legacy, id: "future-kind", kind: "mecha-golem" };
  const futureResult = pets.validatePackageFiles(Buffer.from(JSON.stringify(future)), webpFixture(1536, 1872));
  assert.equal(futureResult.manifest.kind, "mecha-golem");
  assert.throws(
    () => pets.validatePackageFiles(
      Buffer.from(JSON.stringify({ ...legacy, id: "bad-kind", kind: "Not A Slug!" })),
      webpFixture(1536, 1872),
    ),
    /kind must be a short lowercase label/,
  );
});

// --- Codex decoupling: own directory, one-way reverse import (never writes to Codex) ---

async function withCodexEnv(fn) {
  const prev = {
    pets: process.env.TOKENTRACKER_PETS_DIR,
    codex: process.env.TOKENTRACKER_CODEX_PETS_DIR,
    asar: process.env.TOKENTRACKER_CODEX_ASAR,
  };
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "tt-codex-sync-"));
  const ttDir = path.join(base, "tt");
  const codexDir = path.join(base, "codex");
  process.env.TOKENTRACKER_PETS_DIR = ttDir;
  process.env.TOKENTRACKER_CODEX_PETS_DIR = codexDir;
  process.env.TOKENTRACKER_CODEX_ASAR = path.join(base, "none.asar");
  try { return await fn({ base, ttDir, codexDir }); } finally {
    for (const [key, envName] of [["pets", "TOKENTRACKER_PETS_DIR"], ["codex", "TOKENTRACKER_CODEX_PETS_DIR"], ["asar", "TOKENTRACKER_CODEX_ASAR"]]) {
      if (prev[key] === undefined) delete process.env[envName]; else process.env[envName] = prev[key];
    }
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function seedCodexPet(codexDir, id, { version = 2 } = {}) {
  const dir = path.join(codexDir, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "pet.json"), JSON.stringify({
    id,
    displayName: id,
    description: "seeded codex pet",
    spritesheetPath: "spritesheet.webp",
    ...(version === 2 ? { spriteVersionNumber: 2 } : {}),
  }));
  fs.writeFileSync(path.join(dir, "spritesheet.webp"), webpFixture(1536, version === 2 ? 2288 : 1872));
}

// Minimal asar writer matching the reader in pet-packages.js (Chromium Pickle prelude).
function buildAsar(entries) {
  const tree = { files: {} };
  const chunks = [];
  let dataOffset = 0;
  for (const [rel, buf] of Object.entries(entries)) {
    const parts = rel.split("/");
    let node = tree;
    for (let i = 0; i < parts.length - 1; i += 1) {
      node.files[parts[i]] = node.files[parts[i]] || { files: {} };
      node = node.files[parts[i]];
    }
    node.files[parts[parts.length - 1]] = { size: buf.length, offset: String(dataOffset) };
    chunks.push(buf);
    dataOffset += buf.length;
  }
  const json = Buffer.from(JSON.stringify(tree), "utf8");
  const prelude = Buffer.alloc(16);
  prelude.writeUInt32LE(4, 0);
  prelude.writeUInt32LE(json.length + 8, 4);
  prelude.writeUInt32LE(json.length + 4, 8);
  prelude.writeUInt32LE(json.length, 12);
  const base = 16 + json.length;
  const pad = Buffer.alloc(base % 4 ? 4 - (base % 4) : 0);
  return Buffer.concat([prelude, json, pad, ...chunks]);
}

test("pets live in TokenTracker's own directory, not ~/.codex/pets", () => {
  const home = os.homedir();
  const previous = process.env.TOKENTRACKER_PETS_DIR;
  const previousCodex = process.env.TOKENTRACKER_CODEX_PETS_DIR;
  delete process.env.TOKENTRACKER_PETS_DIR;
  delete process.env.TOKENTRACKER_CODEX_PETS_DIR;
  try {
    assert.equal(pets.resolvePetsDir(), path.join(home, ".tokentracker", "pets"));
    assert.equal(pets.resolveCodexPetsDir(), path.join(home, ".codex", "pets"));
  } finally {
    process.env.TOKENTRACKER_PETS_DIR = previous;
    process.env.TOKENTRACKER_CODEX_PETS_DIR = previousCodex;
  }
});

test("install never writes to Codex (TokenTracker stays independent)", async () => {
  await withCodexEnv(async ({ ttDir, codexDir }) => {
    await pets.importPetZip(storeZip({
      "pet.json": manifest("stayhome", 2),
      "spritesheet.webp": webpFixture(1536, 2288),
    }));
    assert.ok(fs.existsSync(path.join(ttDir, "stayhome")), "pet saved in TokenTracker dir");
    assert.ok(!fs.existsSync(path.join(codexDir, "stayhome")), "pet must NOT leak into Codex");
  });
});

test("one-time migration copies legacy Codex pets into the local dir", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "legacy-a", { version: 2 });
    seedCodexPet(codexDir, "legacy-b", { version: 1 });
    fs.mkdirSync(path.join(codexDir, "byte")); // reserved id — must be skipped
    const first = pets.listInstalledPets().map((pet) => pet.id).sort();
    assert.deepEqual(first, ["legacy-a", "legacy-b"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
    // Idempotent: a new legacy pet added after the marker is NOT re-migrated.
    seedCodexPet(codexDir, "legacy-c", { version: 2 });
    assert.deepEqual(pets.listInstalledPets().map((pet) => pet.id).sort(), ["legacy-a", "legacy-b"]);
  });
});

test("one-time migration retries after a transient legacy-directory read failure", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "retry-me", { version: 2 });
    const originalReaddirSync = fs.readdirSync;
    fs.readdirSync = function failingLegacyRead(directory, ...args) {
      if (path.resolve(String(directory)) === path.resolve(codexDir)) {
        const error = new Error("temporary read failure");
        error.code = "EIO";
        throw error;
      }
      return originalReaddirSync.call(this, directory, ...args);
    };
    try {
      assert.deepEqual(pets.listInstalledPets(), []);
      assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
    } finally {
      fs.readdirSync = originalReaddirSync;
    }

    assert.deepEqual(pets.listInstalledPets().map((pet) => pet.id), ["retry-me"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("resolving a persisted legacy pet triggers migration before the first catalog request", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "persisted", { version: 2 });

    const resolved = pets.resolvePetAsset("persisted");

    assert.equal(resolved?.manifest.id, "persisted");
    assert.ok(fs.existsSync(path.join(ttDir, "persisted", "spritesheet.webp")));
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("Codex preview assets receive the same package validation as imports", async () => {
  await withCodexEnv(({ codexDir }) => {
    const invalidDir = path.join(codexDir, "invalid-preview");
    fs.mkdirSync(invalidDir, { recursive: true });
    fs.writeFileSync(path.join(invalidDir, "pet.json"), JSON.stringify({
      id: "invalid-preview",
      displayName: "Invalid preview",
      description: "not a spritesheet",
      spritesheetPath: "spritesheet.webp",
      spriteVersionNumber: 2,
    }));
    fs.writeFileSync(path.join(invalidDir, "spritesheet.webp"), "not-webp");

    assert.equal(pets.readCodexImportableAsset("invalid-preview"), null);
  });
});

test("reverse-imports pets from ~/.codex/pets and from a Codex.app asar", async () => {
  await withCodexEnv(({ ttDir, codexDir, base }) => {
    // Simulate a machine where the one-time migration already ran, then the user
    // installs a new pet through Codex — it should appear as importable, not be
    // silently auto-migrated.
    fs.mkdirSync(ttDir, { recursive: true });
    fs.writeFileSync(path.join(ttDir, ".migrated-v1"), "done\n");
    // A Codex-dir pet (installed via Codex), plus a bundled app pet inside a fake asar.
    seedCodexPet(codexDir, "fromdir", { version: 2 });
    const asarPath = path.join(base, "codex.asar");
    fs.writeFileSync(asarPath, buildAsar({
      "webview/assets/rocky-spritesheet-v5-abc.webp": webpFixture(1536, 2288),
    }));
    process.env.TOKENTRACKER_CODEX_ASAR = asarPath;

    const originalOpenSync = fs.openSync;
    let asarOpenCount = 0;
    fs.openSync = function countedOpenSync(file, ...args) {
      if (path.resolve(String(file)) === path.resolve(asarPath)) asarOpenCount += 1;
      return originalOpenSync.call(this, file, ...args);
    };

    try {
      const builtin = pets.readCodexBuiltinPets(asarPath);
      assert.deepEqual(builtin.map((pet) => pet.id), ["rocky"]);
      assert.equal(builtin[0].displayName, "Rocky");
      assert.equal(builtin[0].spriteVersionNumber, 2);

      const importable = pets.listCodexImportablePets().map((pet) => `${pet.id}:${pet.source}`).sort();
      assert.deepEqual(importable, ["fromdir:codex-dir", "rocky:codex-app"]);

      const result = pets.importFromCodex(["fromdir", "rocky"]);
      assert.deepEqual(result.imported.map((pet) => pet.id).sort(), ["fromdir", "rocky"]);
      assert.ok(fs.existsSync(path.join(ttDir, "rocky", "spritesheet.webp")));
      assert.ok(fs.existsSync(path.join(ttDir, "fromdir", "spritesheet.webp")));
      // Already-imported pets drop out of the importable list.
      assert.deepEqual(pets.listCodexImportablePets(), []);
      assert.equal(asarOpenCount, 1, "one parsed asar should serve listing, preview, and import");
    } finally {
      fs.openSync = originalOpenSync;
    }
  });
});

test("reverse import never overwrites an existing TokenTracker pet", async () => {
  await withCodexEnv(async ({ ttDir, codexDir }) => {
    fs.mkdirSync(ttDir, { recursive: true });
    fs.writeFileSync(path.join(ttDir, ".migrated-v1"), "done\n");
    await pets.importPetZip(storeZip({
      "pet.json": manifest("protected"),
      "spritesheet.webp": webpFixture(1536, 1872),
    }));
    const localSprite = fs.readFileSync(path.join(ttDir, "protected", "spritesheet.webp"));
    seedCodexPet(codexDir, "protected", { version: 2 });

    assert.throws(() => pets.importFromCodex(["protected"]), /already installed/);
    assert.deepEqual(
      fs.readFileSync(path.join(ttDir, "protected", "spritesheet.webp")),
      localSprite,
    );
  });
});

test("removing a pet only touches TokenTracker's dir, never Codex", async () => {
  await withCodexEnv(async ({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "codex-native", { version: 2 }); // Codex's own — must survive
    await pets.importPetZip(storeZip({
      "pet.json": manifest("mine", 2),
      "spritesheet.webp": webpFixture(1536, 2288),
    }));
    pets.removeInstalledPet("mine");
    assert.ok(!fs.existsSync(path.join(ttDir, "mine")), "local pet removed");
    assert.ok(fs.existsSync(path.join(codexDir, "codex-native")), "Codex pet untouched");
  });
});

test("removing bundled pets hides every built-in except Clawd", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    assert.deepEqual(pets.readHiddenBuiltinIds(), []);

    assert.deepEqual(
      pets.removeInstalledPet("sprout"),
      { id: "sprout", hidden: true },
    );
    assert.deepEqual(
      pets.removeInstalledPet("ember"),
      { id: "ember", hidden: true },
    );
    assert.deepEqual(pets.readHiddenBuiltinIds(), ["ember", "sprout"]);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(ttDir, ".hidden-builtins.json"), "utf8")),
      ["ember", "sprout"],
    );

    assert.throws(() => pets.removeInstalledPet("clawd"), /Clawd cannot be removed/);
    assert.deepEqual(pets.readHiddenBuiltinIds(), ["ember", "sprout"]);
  });
});

test("reclaims a directory whose id became a reserved built-in", () => {
  // `bot` became a built-in in 0.93.0. Before this reclaim, a package already sitting
  // at pets/bot/ was skipped by every listing (BUILTIN_IDS) and removeInstalledPet
  // routed it to hideBuiltinPet, which rejects a non-removable built-in — leaving it
  // invisible and undeletable.
  const reserved = path.join(root, "bot");
  fs.mkdirSync(reserved, { recursive: true });
  fs.writeFileSync(path.join(reserved, "pet.json"), JSON.stringify({
    id: "bot",
    displayName: "Third Party Bot",
    description: "A community pet that happened to claim the id we later reserved.",
    spritesheetPath: "spritesheet.webp",
  }));
  fs.writeFileSync(path.join(reserved, "spritesheet.webp"), webpFixture(1536, 1872));

  const listed = pets.listInstalledPets();

  assert.ok(!fs.existsSync(reserved), "the reserved directory must be vacated");
  const moved = path.join(root, "bot-imported");
  assert.ok(fs.existsSync(moved), "the package must be renamed, not deleted");
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(moved, "pet.json"), "utf8")).id,
    "bot-imported",
    "the manifest id must follow the directory or the package cannot load",
  );
  assert.ok(
    listed.some((pet) => pet.id === "bot-imported"),
    "the rescued package must be listed again",
  );

  // Idempotent: a second pass must not invent bot-imported-2.
  pets.listInstalledPets();
  assert.ok(!fs.existsSync(path.join(root, "bot-imported-2")));

  // And it is removable now, which it was not before.
  pets.removeInstalledPet("bot-imported");
  assert.ok(!fs.existsSync(moved));
});

test("imports user-provided avatars through the existing local atlas validator", () => {
  const atlas = webpFixture(1536, 1872);
  const pet = pets.importAvatarAtlas(atlas, "Dot");
  assert.match(pet.id, /^avatar-[0-9a-f]{24}$/);
  assert.equal(pet.displayName, "Dot");
  assert.equal(pet.spriteVersionNumber, 1);
  assert.equal(pets.importAvatarAtlas(atlas, "Dot").id, pet.id);
  assert.equal(pets.listInstalledPets().find((p) => p.id === pet.id).displayName, "Dot");
  assert.ok(!fs.existsSync(path.join(root, pet.id)), "older catalog cannot find private avatar");
  assert.ok(fs.existsSync(path.join(pets.resolvePrivateAvatarsDir(), pet.id, "spritesheet.webp")));
  assert.equal(pets.resolvePetAsset(pet.id).manifest.id, pet.id);
  assert.throws(() => pets.importAvatarAtlas(webpFixture(1, 1), "Dot"), /1536x1872/);
  assert.throws(() => pets.importAvatarAtlas(atlas, "bad\nname"), /Invalid avatar name/);
});

test("reserve private avatar IDs for local image imports and move preview avatars out of the older store", async () => {
  const id = "avatar-legacy";
  const atlas = webpFixture(1536, 1872);
  const zip = storeZip({ "pet.json": manifest(id), "spritesheet.webp": atlas });
  await assert.rejects(pets.importPetZip(zip), /reserved for local image imports/);
  const oldDir = path.join(root, id);
  fs.mkdirSync(oldDir);
  fs.writeFileSync(path.join(oldDir, "pet.json"), manifest(id));
  fs.writeFileSync(path.join(oldDir, "spritesheet.webp"), atlas);
  assert.ok(pets.listInstalledPets().some(p => p.id === id));
  assert.ok(!fs.existsSync(oldDir));
  assert.ok(fs.existsSync(path.join(pets.resolvePrivateAvatarsDir(), id, "pet.json")));
  assert.equal(pets.removeInstalledPet(" AVATAR-LEGACY ").id, id);
  assert.equal(pets.resolvePetAsset(id), null);
});

test("legacy avatar-prefixed Codex packages migrate privately without mutating Codex", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "avatar-from-codex", { version: 2 });
    const pet = pets.resolvePetAsset("avatar-from-codex");
    assert.equal(pet.manifest.spriteVersionNumber, 2);
    assert.ok(pets.listInstalledPets().some(p => p.id === "avatar-from-codex"));
    assert.ok(fs.existsSync(path.join(ttDir + "-avatars", "avatar-from-codex", "pet.json")));
    assert.ok(!fs.existsSync(path.join(ttDir, "avatar-from-codex")));
    assert.ok(fs.existsSync(path.join(codexDir, "avatar-from-codex", "pet.json")));
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("a broken private store does not interrupt ordinary catalog, asset, or removal; migration retries", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(ttDir, "avatar-preview", { version: 1 });
    seedCodexPet(ttDir, "ordinary-keep", { version: 1 });
    seedCodexPet(ttDir, "ordinary-remove", { version: 1 });
    seedCodexPet(codexDir, "avatar-codex-retry", { version: 1 });
    fs.writeFileSync(ttDir + "-avatars", "destination blocked");
    assert.deepEqual(pets.listInstalledPets().map(p => p.id).sort(), ["ordinary-keep", "ordinary-remove"]);
    assert.equal(pets.resolvePetAsset("ordinary-keep").manifest.id, "ordinary-keep");
    assert.equal(pets.resolvePetAsset("avatar-preview"), null);
    assert.equal(pets.removeInstalledPet("ordinary-remove").id, "ordinary-remove");
    assert.throws(() => pets.removeInstalledPet("avatar-preview"), /migration incomplete/);
    assert.ok(fs.existsSync(path.join(ttDir, "avatar-preview", "pet.json")));
    assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
    fs.rmSync(ttDir + "-avatars");
    assert.deepEqual(pets.listInstalledPets().map(p => p.id).sort(), ["avatar-codex-retry", "avatar-preview", "ordinary-keep"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("deleted migrated ordinary pet is not re-imported while a private avatar blocks the marker", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "ordinary-migrated");
    seedCodexPet(codexDir, "avatar-blocked-codex");
    // A non-directory avatar-* entry in the ordinary root blocks private
    // migration (migratePrivateAvatars only moves directories) and withholds
    // the global .migrated-v1 marker while ordinary pets still migrate.
    fs.mkdirSync(ttDir, { recursive: true });
    fs.writeFileSync(path.join(ttDir, "avatar-blocked-codex"), "blocked");

    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["ordinary-migrated"]);
    assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1-ids.json")));

    // User deletes the already-migrated ordinary pet.
    assert.equal(pets.removeInstalledPet("ordinary-migrated").id, "ordinary-migrated");
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), []);
    assert.ok(!fs.existsSync(path.join(ttDir, "ordinary-migrated")));

    // Once the private blocker is removed, migration completes privately
    // without resurrecting the deleted ordinary pet.
    fs.rmSync(path.join(ttDir, "avatar-blocked-codex"), { force: true });
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["avatar-blocked-codex"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
    assert.ok(!fs.existsSync(path.join(ttDir, "ordinary-migrated")));
  });
});

test("private avatar ids stay out of the ordinary migration ledger and ledger dotfiles are not pets", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "ordinary-keep");
    seedCodexPet(codexDir, "avatar-private");
    seedCodexPet(codexDir, "avatar-blocker");
    // Block a different private avatar so the global marker stays absent.
    fs.mkdirSync(ttDir, { recursive: true });
    fs.writeFileSync(path.join(ttDir, "avatar-blocker"), "blocked");

    const ids = pets.listInstalledPets().map(p => p.id).sort();
    assert.deepEqual(ids, ["avatar-private", "ordinary-keep"]);
    assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));

    const ordinaryLedger = JSON.parse(fs.readFileSync(path.join(ttDir, ".migrated-v1-ids.json"), "utf8"));
    const privateLedger = JSON.parse(fs.readFileSync(path.join(ttDir + "-avatars", ".migrated-v1-ids.json"), "utf8"));
    assert.deepEqual(ordinaryLedger, ["ordinary-keep"]);
    assert.deepEqual(privateLedger, ["avatar-private"]);

    // Hidden ledger files must never be exposed as ordinary pets or removable.
    assert.equal(pets.resolvePetAsset(".migrated-v1-ids.json"), null);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1-ids.json")));
    assert.ok(fs.existsSync(path.join(ttDir + "-avatars", ".migrated-v1-ids.json")));
  });
});

test("pre-existing ordinary pet is recorded as handled and not re-imported after deletion", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "already-here");
    seedCodexPet(codexDir, "avatar-blocker");
    fs.mkdirSync(ttDir, { recursive: true });
    // Simulate a pet migrated by an older build or a same-name local import.
    fs.cpSync(path.join(codexDir, "already-here"), path.join(ttDir, "already-here"), { recursive: true });
    fs.writeFileSync(path.join(ttDir, "avatar-blocker"), "blocked");

    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["already-here"]);
    assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(ttDir, ".migrated-v1-ids.json"), "utf8")), ["already-here"]);

    assert.equal(pets.removeInstalledPet("already-here").id, "already-here");
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), []);
    assert.ok(!fs.existsSync(path.join(ttDir, "already-here")));

    fs.rmSync(path.join(ttDir, "avatar-blocker"), { force: true });
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["avatar-blocker"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
    assert.ok(!fs.existsSync(path.join(ttDir, "already-here")));
  });
});

test("ledger atomic rename failure cleans up its stage file without breaking catalog", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "ordinary-ledger");
    const originalRenameSync = fs.renameSync;
    fs.renameSync = function failingLedgerRename(source, destination, ...args) {
      if (String(source).includes(".migrated-v1-ids.json.tmp-")) {
        const error = new Error("injected ledger rename failure");
        error.code = "EPERM";
        throw error;
      }
      return originalRenameSync.call(this, source, destination, ...args);
    };
    try {
      assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["ordinary-ledger"]);
    } finally {
      fs.renameSync = originalRenameSync;
    }
    assert.deepEqual(fs.readdirSync(ttDir).filter(name => name.includes(".tmp-")), []);
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["ordinary-ledger"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("custom pets dir env override only falls back on empty string (no trimming)", () => {
  const previous = process.env.TOKENTRACKER_PETS_DIR;
  try {
    process.env.TOKENTRACKER_PETS_DIR = "";
    assert.equal(pets.resolvePetsDir(), path.resolve(path.join(os.homedir(), ".tokentracker", "pets")));
    process.env.TOKENTRACKER_PETS_DIR = "   ";
    assert.equal(pets.resolvePetsDir(), path.resolve("   "));
    assert.equal(pets.resolvePrivateAvatarsDir(), path.resolve("   ") + "-avatars");
  } finally {
    if (previous === undefined) delete process.env.TOKENTRACKER_PETS_DIR;
    else process.env.TOKENTRACKER_PETS_DIR = previous;
  }
});

test("failed migration ledger persistence preserves a copied pet and blocks resurrection", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "ledger-retry");
    const file = path.join(ttDir, ".migrated-v1-ids.json");
    const rename = fs.renameSync;
    fs.renameSync = function injectLedgerFailure(from, to, ...args) {
      if (to === file) throw Object.assign(new Error("ledger write denied"), { code: "EACCES" });
      return rename.call(fs, from, to, ...args);
    };
    try {
      assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["ledger-retry"]);
      assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
      assert.throws(() => pets.removeInstalledPet("ledger-retry"), /ledger unavailable/);
      assert.ok(fs.existsSync(path.join(ttDir, "ledger-retry", "pet.json")));
    } finally { fs.renameSync = rename; }
    assert.equal(pets.removeInstalledPet("ledger-retry").id, "ledger-retry");
    assert.deepEqual(pets.listInstalledPets(), []);
    assert.ok(fs.existsSync(path.join(codexDir, "ledger-retry", "pet.json")));
  });
});
test("corrupted ordinary migration ledger cannot resurrect a previously removed legacy id", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "old-deleted");
    seedCodexPet(codexDir, "avatar-healthy");
    fs.mkdirSync(ttDir, { recursive: true });
    const file = path.join(ttDir, ".migrated-v1-ids.json");
    fs.writeFileSync(file, JSON.stringify(["old-deleted\n"]));
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["avatar-healthy"]);
    fs.writeFileSync(file, "{corrupt");
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["avatar-healthy"]);
    assert.equal(fs.readFileSync(file, "utf8"), "{corrupt");
    assert.ok(!fs.existsSync(path.join(ttDir, ".migrated-v1")));
    fs.writeFileSync(file, JSON.stringify(["old-deleted"]));
    assert.deepEqual(pets.listInstalledPets().map(p => p.id), ["avatar-healthy"]);
    assert.ok(fs.existsSync(path.join(ttDir, ".migrated-v1")));
  });
});

test("known ordinary and private assets survive failure to enumerate the migration root", async (t) => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    fs.mkdirSync(ttDir, { recursive: true });
    seedCodexPet(ttDir, "ordinary-readable");
    seedCodexPet(ttDir + "-avatars", "avatar-readable");
    seedCodexPet(ttDir, "avatar-unmigrated");
    fs.writeFileSync(path.join(ttDir, ".migrated-v1"), "fixture marker");
    const readdir = fs.readdirSync;
    const mocked = t.mock.method(fs, "readdirSync", function (candidate, ...args) {
      if (path.resolve(String(candidate)) === path.resolve(ttDir)) {
        throw Object.assign(new Error("injected directory enumeration failure"), { code: "EACCES" });
      }
      return readdir.call(this, candidate, ...args);
    });
    try {
      assert.equal(pets.resolvePetAsset("ordinary-readable").manifest.id, "ordinary-readable");
      assert.equal(pets.resolvePetAsset("avatar-readable").manifest.id, "avatar-readable");
      assert.equal(pets.resolvePetAsset("avatar-unmigrated"), null, "ordinary avatar namespace stays private");
      assert.ok(fs.existsSync(path.join(ttDir, "avatar-unmigrated")));
    } finally { mocked.mock.restore(); }
    assert.equal(pets.resolvePetAsset("avatar-unmigrated").manifest.id, "avatar-unmigrated");
    assert.ok(!fs.existsSync(path.join(ttDir, "avatar-unmigrated")));
  });
});

test("migration ledger replacement after lstat must not resurrect an already removed pet", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "deleted-during-retry");
    fs.mkdirSync(ttDir, { recursive: true });
    const ledger = path.join(ttDir, ".migrated-v1-ids.json");
    fs.writeFileSync(ledger, JSON.stringify(["deleted-during-retry"]));
    const lstat = fs.lstatSync;
    let replaced = false;
    fs.lstatSync = function replaceAfterStat(candidate, ...args) {
      const stat = lstat.call(this, candidate, ...args);
      if (candidate === ledger && !replaced) {
        replaced = true;
        fs.renameSync(ledger, ledger + ".preserved");
        fs.writeFileSync(ledger, "[]");
      }
      return stat;
    };
    try {
      pets.migrateLegacyCodexPets();
      assert.equal(replaced, true, "real same-user replacement executed");
      assert.equal(fs.existsSync(path.join(ttDir, "deleted-during-retry")), false);
      assert.equal(fs.readFileSync(ledger + ".preserved", "utf8"), '["deleted-during-retry"]');
    } finally { fs.lstatSync = lstat; }
  });
});

function fixtureAtlas() {
  return fs.readFileSync(path.join(__dirname, "../dashboard/public/pets/sprout/spritesheet.webp"));
}
function downloadFixture(id, atlas = fixtureAtlas()) {
  const body = storeZip({ "pet.json": manifest(id), "spritesheet.webp": atlas });
  return new Response(body, { headers: { "content-type": "application/zip" } });
}

test("network pet installation cannot overwrite an existing file through a staged hard link", async () => {
  await withCodexEnv(async ({ base, ttDir }) => {
    const sentinel = path.join(base, "outside-sentinel");
    fs.writeFileSync(sentinel, "KEEP EXACT BYTES");
    const open = fs.openSync, write = fs.writeFileSync;
    let linked = false;
    function linkAtStage(candidate) {
      if (typeof candidate === "string" && path.basename(candidate) === "spritesheet.webp"
          && path.basename(path.dirname(candidate)).startsWith(".tokentracker-pet-") && !linked) {
        linked = true;
        fs.linkSync(sentinel, candidate);
      }
    }
    fs.openSync = function (candidate, ...args) { linkAtStage(candidate); return open.call(this, candidate, ...args); };
    fs.writeFileSync = function (candidate, ...args) { linkAtStage(candidate); return write.call(this, candidate, ...args); };
    try {
      const outcome = await pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture"))
        .then(() => "installed", () => "rejected");
      assert.equal(linked, true, "real hard-link substitution executed");
      assert.ok(fs.readFileSync(sentinel).equals(Buffer.from("KEEP EXACT BYTES")), "outside sentinel bytes are unchanged");
      assert.equal(outcome, "rejected");
      assert.equal(fs.existsSync(path.join(ttDir, "network-fixture")), false);
    } finally { fs.openSync = open; fs.writeFileSync = write; }
  });
});

test("network pet installation must reject a stage directory replaced by a junction", async () => {
  await withCodexEnv(async ({ base, ttDir }) => {
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside);
    const sentinel = path.join(outside, "spritesheet.webp");
    fs.writeFileSync(sentinel, "KEEP EXACT BYTES");
    const open = fs.openSync, write = fs.writeFileSync;
    let substituted = false, displaced;
    function replaceStage(candidate) {
      if (typeof candidate === "string" && path.basename(candidate) === "spritesheet.webp"
          && path.basename(path.dirname(candidate)).startsWith(".tokentracker-pet-") && !substituted) {
        substituted = true;
        const stage = path.dirname(candidate);
        displaced = stage + ".preserved";
        fs.renameSync(stage, displaced);
        fs.symlinkSync(outside, stage, "junction");
      }
    }
    fs.openSync = function (candidate, ...args) { replaceStage(candidate); return open.call(this, candidate, ...args); };
    fs.writeFileSync = function (candidate, ...args) { replaceStage(candidate); return write.call(this, candidate, ...args); };
    try {
      const outcome = await pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture"))
        .then(() => "installed", () => "rejected");
      assert.equal(substituted, true, "real directory junction substitution executed");
      assert.ok(fs.readFileSync(sentinel).equals(Buffer.from("KEEP EXACT BYTES")), "outside sentinel bytes are unchanged");
      assert.equal(outcome, "rejected");
      assert.equal(fs.existsSync(path.join(ttDir, "network-fixture")), false);
      assert.ok(fs.existsSync(displaced));
    } finally { fs.openSync = open; fs.writeFileSync = write; }
  });
});

test("remote download rejects an atlas without a complete image frame before writing", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    const header = webpHeader(1536, 1872);
    const payload = Buffer.concat([header, Buffer.from("unvalidated trailing bytes")]);
    payload.writeUInt32LE(payload.length - 8, 4);
    await assert.rejects(pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture", payload)),
      /WebP|webp|frame|truncat|chunk/);
    assert.equal(fs.existsSync(path.join(ttDir, "network-fixture")), false);
    assert.equal(fs.existsSync(ttDir), false, "validation precedes all store writes");
  });
});

test("remote download never follows a redirect across the trusted HTTPS origin", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    const requested = [];
    const fetchImpl = async (url, options) => {
      requested.push({ url, redirect: options.redirect });
      if (options.redirect === "follow") {
        requested.push({ url: "https://untrusted.invalid/pet.zip", redirect: "follow" });
        return downloadFixture("network-fixture");
      }
      return new Response(null, { status: 302, headers: { location: "https://untrusted.invalid/pet.zip" } });
    };
    await assert.rejects(pets.installFromCodexPets("network-fixture", fetchImpl), /redirect.*origin|origin.*redirect/i);
    assert.equal(requested.length, 1);
    assert.equal(requested[0].redirect, "manual");
    assert.equal(fs.existsSync(ttDir), false);
  });
});

test("a migration ledger growing after fstat is bounded and cannot resurrect a deleted pet", async () => {
  await withCodexEnv(({ ttDir, codexDir }) => {
    seedCodexPet(codexDir, "deleted-before-growth");
    fs.mkdirSync(ttDir, { recursive: true });
    const file = path.join(ttDir, ".migrated-v1-ids.json");
    const original = Buffer.from('["deleted-before-growth"]');
    fs.writeFileSync(file, original);
    const target = fs.statSync(file, { bigint: true });
    const fstat = fs.fstatSync, read = fs.readSync;
    let grew = false, bytesRequested = 0;
    fs.fstatSync = function (fd, ...args) {
      const stat = fstat.call(this, fd, ...args);
      if (stat.ino === target.ino && stat.dev === target.dev && !grew) {
        grew = true;
        fs.appendFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20));
      }
      return stat;
    };
    fs.readSync = function (fd, buffer, offset, length, ...args) {
      const stat = fstat.call(this, fd, { bigint: true });
      if (stat.ino === target.ino && stat.dev === target.dev) bytesRequested += length;
      return read.call(this, fd, buffer, offset, length, ...args);
    };
    try {
      pets.migrateLegacyCodexPets();
      assert.ok(grew);
      assert.ok(bytesRequested > 0 && bytesRequested <= original.length + 1);
      assert.equal(fs.existsSync(path.join(ttDir, "deleted-before-growth")), false);
      assert.equal(fs.existsSync(path.join(ttDir, ".migrated-v1")), false);
    } finally { fs.fstatSync = fstat; fs.readSync = read; }
  });
});

test("new import rejects a configured store junction without touching its target", async () => {
  await withCodexEnv(async ({ base, ttDir }) => {
    const outside = path.join(base, "outside-store");
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "sentinel"), "keep");
    fs.symlinkSync(outside, ttDir, "junction");
    await assert.rejects(pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture")),
      /verifiable directory/);
    assert.deepEqual(fs.readdirSync(outside), ["sentinel"]);
    assert.equal(fs.readFileSync(path.join(outside, "sentinel"), "utf8"), "keep");
  });
});

test("private avatar migration refuses a junction store and preserves the original preview avatar", async () => {
  await withCodexEnv(({ base, ttDir }) => {
    const outside = path.join(base, "outside-private");
    fs.mkdirSync(outside);
    seedCodexPet(ttDir, "avatar-old");
    fs.symlinkSync(outside, ttDir + "-avatars", "junction");
    assert.throws(() => pets.importAvatarAtlas(petWebpFixture(1872), "Fixture"), /verifiable directory/);
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.ok(fs.existsSync(path.join(ttDir, "avatar-old", "pet.json")));
  });
});

test("stage file substitution after exclusive open never receives the imported bytes", async () => {
  await withCodexEnv(async ({ base, ttDir }) => {
    const sentinel = path.join(base, "outside-sentinel");
    fs.writeFileSync(sentinel, "keep");
    const open = fs.openSync;
    let displaced = null;
    fs.openSync = function (candidate, ...args) {
      const fd = open.call(this, candidate, ...args);
      if (typeof candidate === "string" && path.basename(candidate) === "spritesheet.webp"
          && path.basename(path.dirname(candidate)).startsWith(".tokentracker-pet-") && !displaced) {
        displaced = candidate + ".preserved";
        fs.renameSync(candidate, displaced);
        fs.linkSync(sentinel, candidate);
      }
      return fd;
    };
    try {
      await assert.rejects(pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture")),
        /identity changed|linked/);
      assert.ok(displaced, "physical substitution ran after exclusive open");
      assert.equal(fs.statSync(displaced).size, 0, "opened but displaced file did not receive bytes");
      assert.equal(fs.readFileSync(sentinel, "utf8"), "keep");
      assert.equal(fs.existsSync(path.join(ttDir, "network-fixture")), false);
    } finally { fs.openSync = open; }
  });
});

function riffChunk(type, data) {
  const chunk = Buffer.alloc(8 + data.length + data.length % 2);
  chunk.write(type, 0, "ascii");
  chunk.writeUInt32LE(data.length, 4);
  data.copy(chunk, 8);
  return chunk;
}

function withWebpMetadata(image, height) {
  const extended = Buffer.alloc(10);
  extended[0] = 0x18; // static alpha + EXIF
  extended.writeUIntLE(1535, 4, 3);
  extended.writeUIntLE(height - 1, 7, 3);
  const payload = Buffer.concat([image.subarray(0, 12), riffChunk("VP8X", extended),
    image.subarray(12), riffChunk("EXIF", Buffer.from("untrusted metadata marker"))]);
  payload.writeUInt32LE(payload.length - 8, 4);
  return payload;
}

test("valid static V1 and V2 imports retain pixel frames and remove ancillary metadata", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    for (const [id, version, height] of [["network-fixture", 1, 1872], ["network-v2", 2, 2288]]) {
      const image = petWebpFixture(height);
      const atlas = withWebpMetadata(image, height);
      const body = storeZip({ "pet.json": manifest(id, version), "spritesheet.webp": atlas });
      const calls = [];
      const result = await pets.installFromCodexPets(id, async (url, options) => {
        calls.push(url);
        assert.equal(options.redirect, "manual");
        return calls.length === 1
          ? new Response(null, { status: 302, headers: { location: "/download/fixture.zip" } })
          : new Response(body, { headers: { "content-type": "application/zip" } });
      });
      assert.equal(result.id, id);
      assert.equal(result.spriteVersionNumber, version);
      assert.deepEqual(calls, [`https://codex-pets.net/api/pets/${id}/download`, "https://codex-pets.net/download/fixture.zip"]);
      const stored = fs.readFileSync(path.join(ttDir, id, "spritesheet.webp"));
      assert.equal(stored.includes(Buffer.from("untrusted metadata marker")), false);
      assert.equal(stored[20], 0x10);
      assert.ok(stored.subarray(30).equals(image.subarray(12)), "pixel frame bytes are unchanged");
    }
  });
});

test("new ZIP and avatar imports reject incomplete image containers; legacy discovery stays compatible", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    const headerOnly = webpHeader(1536, 1872);
    await assert.rejects(pets.importPetZip(storeZip({ "pet.json": manifest("zip-fixture"), "spritesheet.webp": headerOnly })), /frame/);
    assert.throws(() => pets.importAvatarAtlas(headerOnly, "Fixture"), /frame/);
    assert.equal(fs.existsSync(ttDir), false);
    seedCodexPet(ttDir, "legacy-header-only", { version: 1 });
    fs.writeFileSync(path.join(ttDir, "legacy-header-only", "spritesheet.webp"), headerOnly);
    assert.deepEqual(pets.listInstalledPets().map(pet => pet.id), ["legacy-header-only"]);
  });
});

test("a downloaded package must match the requested id and malformed extended canvas cannot masquerade as a valid frame", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    await assert.rejects(pets.installFromCodexPets("requested-fixture", async () => downloadFixture("other-fixture")), /id does not match/);
    const malformed = withWebpMetadata(petWebpFixture(2288), 1872);
    await assert.rejects(pets.installFromCodexPets("network-fixture", async () => downloadFixture("network-fixture", malformed)), /dimensions do not match/);
    assert.equal(fs.existsSync(ttDir), false);
  });
});

test("rejected downloads release real unconsumed HTTP response sockets", async () => {
  const http = require("node:http");
  // The production URL is still validated. The injected fetch routes exclusively
  // to a synthetic loopback server that never finishes rejected response bodies.
  for (const scenario of [
    { status: 200, length: pets.MAX_PACKAGE_BYTES + 1, error: /exceeds 12 MB/ },
    { status: 503, length: 1024, error: /HTTP 503/ },
    { status: 200, length: 1024, finalUrl: "https://untrusted.invalid/package.zip", error: /response crossed/ },
  ]) {
    await withCodexEnv(async ({ ttDir }) => {
      let response, signal;
      let onClosed;
      const closed = new Promise(resolve => { onClosed = resolve; });
      const server = http.createServer((req, res) => {
        req.socket.once("close", () => onClosed(true));
        res.writeHead(scenario.status, {
          "Content-Type": "application/zip",
          "Content-Length": String(scenario.length),
        });
        res.write("x");
      });
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const fetchImpl = async (trustedUrl, options) => {
          signal = options.signal;
          response = await fetch(`http://127.0.0.1:${server.address().port}/synthetic`, options);
          Object.defineProperty(response, "url", { value: scenario.finalUrl || trustedUrl });
          return response;
        };
        await assert.rejects(pets.installFromCodexPets("fixture", fetchImpl), scenario.error);
        assert.equal(fs.existsSync(ttDir), false);
        let timer;
        const didClose = await Promise.race([
          closed,
          new Promise(resolve => { timer = setTimeout(() => resolve(false), 1000); }),
        ]);
        clearTimeout(timer);
        assert.equal(signal.aborted, true, "early rejection must abort the unconsumed response");
        assert.equal(didClose, true, "loopback server's unfinished response socket must close");
      } finally {
        // Ensure baseline failures cannot leave the test runner or sockets open.
        try { await response?.body?.cancel(); } catch {}
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    });
  }
});

test("a successful consumed remote package does not abort its reusable connection", async () => {
  await withCodexEnv(async ({ ttDir }) => {
    let signal;
    const pet = await pets.installFromCodexPets("network-fixture", async (_url, options) => {
      signal = options.signal;
      return downloadFixture("network-fixture");
    });
    assert.equal(pet.id, "network-fixture");
    assert.equal(signal.aborted, false);
    assert.ok(fs.existsSync(path.join(ttDir, "network-fixture", "spritesheet.webp")));
  });
});
