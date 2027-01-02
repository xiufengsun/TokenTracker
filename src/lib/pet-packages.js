const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const yauzl = require("yauzl");

const PET_MANIFEST = "pet.json";
const PET_SPRITESHEET = "spritesheet.webp";
const MAX_PACKAGE_BYTES = 12 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 16 * 1024;
const MAX_SPRITESHEET_BYTES = 10 * 1024 * 1024;
// `bot` joins clawd as a built-in with no sprite atlas: it is drawn from the
// vector engine in dashboard/src/lib/bot/, so it costs no disk space and is
// therefore not in REMOVABLE_BUILTIN_IDS — that list exists to reclaim the
// space an atlas takes.
const BUILTIN_IDS = new Set(["clawd", "bot", "sprout", "byte", "ember"]);
const REMOVABLE_BUILTIN_IDS = new Set(["sprout", "byte", "ember"]);
const HIDDEN_BUILTINS_FILE = ".hidden-builtins.json";
// codex-pets.net added `kind` to pet.json long after launch, and its enum may keep
// growing — packages published before that (and future kinds) must stay importable,
// so kind is optional metadata validated only as a short slug.
const KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;
const PET_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?(?![\s\S])/;
const petDirectoryCache = new Map();
let codexAsarCache = null;

// TokenTracker keeps its own pets under ~/.tokentracker/pets and never writes to the
// Codex app: URL/zip imports stay here, and Codex is only ever read from (reverse
// import). `~/.codex/pets` is reachable purely as an import source.
const MIGRATION_MARKER = ".migrated-v1";
// Per-pet migration ledgers so deleting an already-migrated ordinary pet does not
// re-import it while the global marker is still withheld by a failed private
// avatar migration. Ordinary ids live in the ordinary root; private avatar ids
// live ONLY in the private store, keeping private identities out of the ordinary
// namespace. Hidden/dot-prefixed, so older runtimes ignore these files.
const MIGRATION_IDS_FILE = ".migrated-v1-ids.json";
const MAX_MIGRATION_LEDGER_BYTES = 1024 * 1024;

function resolvePetsDir() {
  return path.resolve(
    process.env.TOKENTRACKER_PETS_DIR || path.join(os.homedir(), ".tokentracker", "pets"),
  );
}

// A sibling directory is invisible to older runtimes scanning the ordinary
// pet store. Keep private avatars outside that store even on downgrade.
function resolvePrivateAvatarsDir() {
  return resolvePetsDir() + "-avatars";
}

function normalizePetId(id) {
  return String(id || "").trim().toLowerCase();
}

function isPrivateAvatarId(id) {
  return normalizePetId(id).startsWith("avatar-");
}

function migratePrivateAvatars() {
  const root = resolvePetsDir();
  const privateRoot = resolvePrivateAvatarsDir();
  let names;
  let rootIdentity;
  try {
    rootIdentity = directoryIdentity(root);
    names = fs.readdirSync(root);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    // A configured non-directory/reparse root is unavailable for mutation.
    if (!rootIdentity && error?.message === "Pet store path is not a verifiable directory") return;
    throw error;
  }
  for (const name of names) {
    if (!PET_ID_RE.test(name) || !isPrivateAvatarId(name)) continue;
    const source = path.join(root, name);
    try {
      if (!fs.lstatSync(source).isDirectory()) continue;
      assertDirectoryIdentity(root, rootIdentity);
      fs.mkdirSync(privateRoot, { recursive: true, mode: 0o700 });
      const privateIdentity = directoryIdentity(privateRoot);
      // Preserve any conflicting older package without exposing either copy.
      const destination = fs.existsSync(path.join(privateRoot, name))
        ? path.join(privateRoot, ".conflict-" + name + "-" + crypto.randomBytes(6).toString("hex"))
        : path.join(privateRoot, name);
      assertDirectoryIdentity(root, rootIdentity);
      assertDirectoryIdentity(privateRoot, privateIdentity);
      fs.renameSync(source, destination);
      petDirectoryCache.delete(source);
    } catch {
      // Retry on the next access. A private-store failure must not break unrelated
      // pets; the ordinary catalog/asset routes still exclude avatar-prefixed IDs.
    }
  }
}

function resolveCodexPetsDir() {
  return path.resolve(
    process.env.TOKENTRACKER_CODEX_PETS_DIR || path.join(os.homedir(), ".codex", "pets"),
  );
}

function readHiddenBuiltinIds() {
  const file = path.join(resolvePetsDir(), HIDDEN_BUILTINS_FILE);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed
      .map((id) => String(id || "").trim().toLowerCase())
      .filter((id) => REMOVABLE_BUILTIN_IDS.has(id)))].sort();
  } catch {
    return [];
  }
}

function hideBuiltinPet(id) {
  const normalized = String(id || "").trim().toLowerCase();
  if (normalized === "clawd") throw new Error("Clawd cannot be removed");
  if (!REMOVABLE_BUILTIN_IDS.has(normalized)) throw new Error("Invalid built-in pet id");

  const root = resolvePetsDir();
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const hidden = new Set(readHiddenBuiltinIds());
  hidden.add(normalized);
  const destination = path.join(root, HIDDEN_BUILTINS_FILE);
  const stage = path.join(root, `${HIDDEN_BUILTINS_FILE}.${process.pid}-${crypto.randomBytes(6).toString("hex")}`);
  const backup = `${stage}-backup`;
  try {
    fs.writeFileSync(stage, `${JSON.stringify([...hidden].sort(), null, 2)}\n`, { mode: 0o600 });
    if (fs.existsSync(destination)) fs.renameSync(destination, backup);
    fs.renameSync(stage, destination);
  } catch (error) {
    try { fs.rmSync(stage, { force: true }); } catch {}
    if (!fs.existsSync(destination) && fs.existsSync(backup)) fs.renameSync(backup, destination);
    throw error;
  }
  try { fs.rmSync(backup, { force: true }); } catch {}
  return { id: normalized, hidden: true };
}

function readUInt24LE(buffer, offset) {
  return buffer[offset] | (buffer[offset + 1] << 8) | (buffer[offset + 2] << 16);
}

function readWebpDimensions(buffer) {
  if (
    !Buffer.isBuffer(buffer)
    || buffer.length < 30
    || buffer.subarray(0, 4).toString("ascii") !== "RIFF"
    || buffer.subarray(8, 12).toString("ascii") !== "WEBP"
  ) {
    throw new Error("spritesheet.webp is not a valid WebP file");
  }
  if (buffer.readUInt32LE(4) + 8 !== buffer.length) {
    throw new Error("spritesheet.webp has an invalid RIFF size");
  }

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.subarray(offset, offset + 4).toString("ascii");
    const size = buffer.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + size > buffer.length) throw new Error("spritesheet.webp is truncated");
    if (type === "VP8X" && size >= 10) {
      return {
        width: readUInt24LE(buffer, data + 4) + 1,
        height: readUInt24LE(buffer, data + 7) + 1,
      };
    }
    if (type === "VP8 " && size >= 10) {
      if (buffer[data + 3] !== 0x9d || buffer[data + 4] !== 0x01 || buffer[data + 5] !== 0x2a) {
        throw new Error("spritesheet.webp has an invalid VP8 frame header");
      }
      return {
        width: buffer.readUInt16LE(data + 6) & 0x3fff,
        height: buffer.readUInt16LE(data + 8) & 0x3fff,
      };
    }
    if (type === "VP8L" && size >= 5) {
      if (buffer[data] !== 0x2f) throw new Error("spritesheet.webp has an invalid VP8L header");
      const bits = buffer.readUInt32LE(data + 1);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    offset = data + size + (size % 2);
  }
  throw new Error("spritesheet.webp has no decodable image frame");
}

// New imports are untrusted media, not arbitrary files. Check the entire
// RIFF container (not just its first dimensions header), require a single
// static image of the advertised size, discard non-pixel metadata and rebuild
// the container. This is structural validation, not a WebP codec/decoder.
function normalizeImportedAtlas(buffer, dimensions) {
  if (buffer.toString("latin1", 0, 4) !== "RIFF" || buffer.toString("latin1", 8, 12) !== "WEBP") {
    throw new Error("spritesheet.webp has an invalid RIFF header");
  }
  let extended = null;
  let alpha = null;
  let frame = null;
  const metadata = new Set();
  const metadataFlags = { ICCP: 0x20, EXIF: 0x08, "XMP ": 0x04 };
  let offset = 12;
  while (offset < buffer.length) {
    if (offset + 8 > buffer.length) throw new Error("spritesheet.webp has a truncated chunk header");
    const type = buffer.toString("latin1", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    const next = end + (size % 2);
    if (next > buffer.length) throw new Error("spritesheet.webp has a truncated chunk");
    const data = buffer.subarray(start, end);
    if (type === "VP8X") {
      if (offset !== 12 || size !== 10 || (data[0] & 0xc3) || data[1] || data[2] || data[3]) {
        throw new Error("spritesheet.webp has an invalid or animated extended header");
      }
      extended = Buffer.from(data);
    } else if (type === "ALPH") {
      if (!extended || !(extended[0] & 0x10) || frame || alpha || size <= 1) {
        throw new Error("spritesheet.webp has an invalid alpha chunk");
      }
      alpha = data;
    } else if (type === "VP8 " || type === "VP8L") {
      if (frame) throw new Error("spritesheet.webp must contain one static image frame");
      let width, height;
      if (type === "VP8 ") {
        if (size <= 10 || (data[0] & 1) || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a) {
          throw new Error("spritesheet.webp has an invalid VP8 frame");
        }
        const partitionSize = (data[0] >>> 5) | (data[1] << 3) | (data[2] << 11);
        if (!partitionSize || partitionSize > size - 10) throw new Error("spritesheet.webp has a truncated VP8 frame");
        width = data.readUInt16LE(6) & 0x3fff;
        height = data.readUInt16LE(8) & 0x3fff;
      } else {
        if (size <= 5 || data[0] !== 0x2f || alpha) throw new Error("spritesheet.webp has an invalid VP8L frame");
        const bits = data.readUInt32LE(1);
        if (bits >>> 29) throw new Error("spritesheet.webp has an unsupported VP8L version");
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      }
      if (width !== dimensions.width || height !== dimensions.height) {
        throw new Error("spritesheet.webp frame and canvas dimensions do not match");
      }
      frame = [type, data];
    } else if (Object.hasOwn(metadataFlags, type)) {
      if (!extended || !(extended[0] & metadataFlags[type]) || metadata.has(type) || !size
          || (type === "ICCP" ? Boolean(frame || alpha) : !frame)) {
        throw new Error("spritesheet.webp has invalid metadata");
      }
      metadata.add(type);
    } else {
      throw new Error("spritesheet.webp has an unsupported chunk");
    }
    offset = next;
  }
  if (!frame) throw new Error("spritesheet.webp has no complete static image frame");
  if (frame[0] === "VP8 " && Boolean(extended?.[0] & 0x10) !== Boolean(alpha)) {
    throw new Error("spritesheet.webp alpha flag does not match its static frame");
  }
  const chunks = [];
  if (extended) {
    for (const [type, flag] of Object.entries(metadataFlags)) {
      if (Boolean(extended[0] & flag) !== metadata.has(type)) throw new Error("spritesheet.webp metadata flags do not match");
    }
    extended[0] &= 0x10; // only the static image's alpha flag remains
    chunks.push(["VP8X", extended]);
  }
  if (alpha) chunks.push(["ALPH", alpha]);
  chunks.push(frame);
  const normalized = Buffer.alloc(12 + chunks.reduce((total, [, data]) => total + 8 + data.length + (data.length % 2), 0));
  normalized.write("RIFF", 0, "ascii");
  normalized.writeUInt32LE(normalized.length - 8, 4);
  normalized.write("WEBP", 8, "ascii");
  let cursor = 12;
  for (const [type, data] of chunks) {
    normalized.write(type, cursor, "ascii");
    normalized.writeUInt32LE(data.length, cursor + 4);
    data.copy(normalized, cursor + 8);
    cursor += 8 + data.length + (data.length % 2);
  }
  return normalized;
}

function normalizeManifest(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("pet.json must contain a JSON object");
  }
  const id = String(value.id || "").trim().toLowerCase();
  const displayName = String(value.displayName || "").trim();
  const description = String(value.description || "").trim();
  const spritesheetPath = String(value.spritesheetPath || "").trim();
  const kind = String(value.kind || "").trim().toLowerCase();
  const versionProvided = value.spriteVersionNumber !== undefined;
  const spriteVersionNumber = versionProvided ? value.spriteVersionNumber : 1;

  if (!PET_ID_RE.test(id)) throw new Error("pet.json id must be a lowercase URL-safe slug");
  if (BUILTIN_IDS.has(id)) throw new Error(`${id} is reserved by a built-in TokenTracker pet`);
  if (!displayName || displayName.length > 80) throw new Error("pet.json displayName is required and must be at most 80 characters");
  if (!description || description.length > 280) throw new Error("pet.json description is required and must be at most 280 characters");
  if (spritesheetPath !== PET_SPRITESHEET) throw new Error("pet.json spritesheetPath must be spritesheet.webp");
  if (kind && !KIND_RE.test(kind)) throw new Error("pet.json kind must be a short lowercase label when provided");
  if (versionProvided && spriteVersionNumber !== 2) {
    throw new Error("pet.json spriteVersionNumber must be 2 when provided");
  }

  return {
    id,
    displayName,
    description,
    spritesheetPath: PET_SPRITESHEET,
    spriteVersionNumber,
    ...(kind ? { kind } : {}),
  };
}

function validatePackageFiles(manifestBuffer, spritesheetBuffer) {
  if (!Buffer.isBuffer(manifestBuffer) || manifestBuffer.length === 0 || manifestBuffer.length > MAX_MANIFEST_BYTES) {
    throw new Error("pet.json is missing or too large");
  }
  if (!Buffer.isBuffer(spritesheetBuffer) || spritesheetBuffer.length === 0 || spritesheetBuffer.length > MAX_SPRITESHEET_BYTES) {
    throw new Error("spritesheet.webp is missing or too large");
  }

  let parsed;
  try {
    parsed = JSON.parse(manifestBuffer.toString("utf8"));
  } catch {
    throw new Error("pet.json is not valid JSON");
  }
  const manifest = normalizeManifest(parsed);
  const dimensions = readWebpDimensions(spritesheetBuffer);
  const expectedHeight = manifest.spriteVersionNumber === 2 ? 2288 : 1872;
  if (dimensions.width !== 1536 || dimensions.height !== expectedHeight) {
    throw new Error(
      `spritesheet.webp must be 1536x${expectedHeight} for a v${manifest.spriteVersionNumber} pet`,
    );
  }
  return { manifest, dimensions };
}

function readZipEntries(zipBuffer) {
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length === 0 || zipBuffer.length > MAX_PACKAGE_BYTES) {
    return Promise.reject(new Error("Pet package is empty or exceeds 12 MB"));
  }
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(zipBuffer, { lazyEntries: true, validateEntrySizes: true }, (openError, zipfile) => {
      if (openError) return reject(new Error(`Invalid pet package: ${openError.message}`));
      const entries = new Map();
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        try { zipfile.close(); } catch {}
        reject(error);
      };
      zipfile.on("error", (error) => fail(new Error(`Invalid pet package: ${error.message}`)));
      zipfile.on("entry", (entry) => {
        const name = String(entry.fileName || "");
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
        if ((unixMode & 0xf000) === 0xa000) {
          fail(new Error("Pet package entries must not be symbolic links"));
          return;
        }
        if (name !== PET_MANIFEST && name !== PET_SPRITESHEET) {
          fail(new Error("A standard pet package must contain only pet.json and spritesheet.webp at its root"));
          return;
        }
        if (entries.has(name)) {
          fail(new Error(`Pet package contains duplicate ${name}`));
          return;
        }
        const limit = name === PET_MANIFEST ? MAX_MANIFEST_BYTES : MAX_SPRITESHEET_BYTES;
        if (entry.uncompressedSize <= 0 || entry.uncompressedSize > limit) {
          fail(new Error(`${name} is empty or too large`));
          return;
        }
        zipfile.openReadStream(entry, (streamError, stream) => {
          if (streamError) return fail(new Error(`Could not read ${name}: ${streamError.message}`));
          const chunks = [];
          let total = 0;
          stream.on("data", (chunk) => {
            total += chunk.length;
            if (total > limit) {
              stream.destroy(new Error(`${name} is too large`));
              return;
            }
            chunks.push(chunk);
          });
          stream.on("error", (error) => fail(error));
          stream.on("end", () => {
            if (settled) return;
            entries.set(name, Buffer.concat(chunks));
            zipfile.readEntry();
          });
        });
      });
      zipfile.on("end", () => {
        if (settled) return;
        settled = true;
        if (entries.size !== 2 || !entries.has(PET_MANIFEST) || !entries.has(PET_SPRITESHEET)) {
          reject(new Error("Pet package must contain pet.json and spritesheet.webp"));
          return;
        }
        resolve(entries);
      });
      zipfile.readEntry();
    });
  });
}

function publicPet(manifest, extra = {}) {
  const assetVersion = extra.assetVersion || "";
  return {
    ...manifest,
    custom: true,
    assetUrl: `/api/pets/local/${encodeURIComponent(manifest.id)}/${PET_SPRITESHEET}${assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : ""}`,
    ...extra,
  };
}

function loadPetDirectory(directory, expectedId = null) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Pet path is not a directory");
  const manifestPath = path.join(directory, PET_MANIFEST);
  const spritesheetPath = path.join(directory, PET_SPRITESHEET);
  const manifestStat = fs.lstatSync(manifestPath);
  const spriteStat = fs.lstatSync(spritesheetPath);
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink() || !spriteStat.isFile() || spriteStat.isSymbolicLink()) {
    throw new Error("Pet assets must be regular files");
  }
  if (manifestStat.size <= 0 || manifestStat.size > MAX_MANIFEST_BYTES) {
    throw new Error("pet.json is missing or too large");
  }
  if (spriteStat.size <= 0 || spriteStat.size > MAX_SPRITESHEET_BYTES) {
    throw new Error("spritesheet.webp is missing or too large");
  }
  const cacheKey = [
    manifestStat.mtimeMs,
    manifestStat.size,
    spriteStat.mtimeMs,
    spriteStat.size,
  ].join(":");
  const cacheId = directory;
  const cached = petDirectoryCache.get(cacheId);
  if (cached?.cacheKey === cacheKey) return cached.value;
  const result = validatePackageFiles(fs.readFileSync(manifestPath), fs.readFileSync(spritesheetPath));
  if (expectedId && result.manifest.id !== expectedId) throw new Error("Pet directory and manifest id do not match");
  const value = {
    ...result,
    directory,
    spritesheetPath,
    assetVersion: `${Math.trunc(spriteStat.mtimeMs)}-${spriteStat.size}`,
  };
  petDirectoryCache.set(cacheId, { cacheKey, value });
  return value;
}

/**
 * Move third-party packages out of directories whose id we have since reserved.
 *
 * `bot` became a built-in in 0.93.0. A user who had imported a package with that id
 * would otherwise lose it silently: BUILTIN_IDS skips it in every listing, and
 * removeInstalledPet routes it to hideBuiltinPet, which rejects a non-removable
 * built-in — so the directory became invisible AND undeletable, up to 10 MB of it.
 *
 * Renaming keeps the package usable instead of just deleting it. Idempotent by
 * construction: after the rename the reserved path no longer exists. If the manifest
 * rewrite fails mid-way the package is unusable but freely removable, which still
 * beats the state above.
 */
function reclaimReservedPetDirectories(root) {
  for (const reserved of BUILTIN_IDS) {
    const source = path.join(root, reserved);
    if (!fs.existsSync(path.join(source, PET_MANIFEST))) continue;
    let target = `${reserved}-imported`;
    for (let suffix = 2; fs.existsSync(path.join(root, target)); suffix += 1) {
      target = `${reserved}-imported-${suffix}`;
    }
    try {
      fs.renameSync(source, path.join(root, target));
    } catch {
      continue;
    }
    // The manifest id must match the directory name or the package fails to load.
    const manifestPath = path.join(root, target, PET_MANIFEST);
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      manifest.id = target;
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    } catch {
      // Left unusable but removable; nothing else to do here.
    }
  }
}

function listInstalledPets() {
  migratePrivateAvatars();
  migrateLegacyCodexPets();
  const root = resolvePetsDir();
  reclaimReservedPetDirectories(root);
  const pets = [];
  for (const [directory, privateStore] of [[root, false], [resolvePrivateAvatarsDir(), true]]) {
    let names = [];
    try { names = fs.readdirSync(directory); } catch (error) {
      if (privateStore || error?.code === "ENOENT") continue;
      throw error;
    }
    for (const name of names) {
      if (!PET_ID_RE.test(name) || BUILTIN_IDS.has(name) || isPrivateAvatarId(name) !== privateStore) continue;
      try {
        const loaded = loadPetDirectory(path.join(directory, name), name);
        pets.push(publicPet(loaded.manifest, { assetVersion: loaded.assetVersion }));
      } catch {
        // Invalid or partially copied directories are ignored until valid.
      }
    }
  }
  return pets.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

// A same-user rename or reparse-point substitution can occur between directory
// creation and a file write. Verify identities with bigint stats so the opened
// descriptor, not a subsequently resolved pathname, receives the bytes.
function sameIdentity(one, other) {
  return one.ino !== 0n && one.dev === other.dev && one.ino === other.ino;
}

function directoryIdentity(directory) {
  const stat = fs.lstatSync(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) {
    throw new Error("Pet store path is not a verifiable directory");
  }
  return stat;
}

function assertDirectoryIdentity(directory, expected) {
  if (!sameIdentity(directoryIdentity(directory), expected)) throw new Error("Pet store directory changed");
}

function verifyRegularFile(file, stat) {
  const named = fs.lstatSync(file, { bigint: true });
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1n
      || !stat.isFile() || stat.nlink !== 1n || !sameIdentity(stat, named)) {
    throw new Error("Pet file identity changed or is linked");
  }
  return named;
}

function writeExclusiveFile(directory, expectedDirectory, name, data, verifyParent = () => {}) {
  verifyParent();
  assertDirectoryIdentity(directory, expectedDirectory);
  const file = path.join(directory, name);
  // Exclusive creation never truncates a pre-existing file, symlink or hardlink.
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    verifyParent();
    assertDirectoryIdentity(directory, expectedDirectory);
    verifyRegularFile(file, fs.fstatSync(fd, { bigint: true }));
    fs.writeFileSync(fd, data);
    verifyParent();
    assertDirectoryIdentity(directory, expectedDirectory);
    return verifyRegularFile(file, fs.fstatSync(fd, { bigint: true }));
  } finally {
    fs.closeSync(fd);
  }
}

function directoryStillOwned(directory, expected) {
  try { assertDirectoryIdentity(directory, expected); return true; } catch { return false; }
}

// Atomically writes one validated pet into the owner store. On substitution
// leave an unverifiable stage/backup untouched instead of recursively removing
// an unrelated directory; normal successful replacements retain old behavior.
function writePetIntoDir(root, manifest, spritesheetBuffer, markerName = null) {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const rootIdentity = directoryIdentity(root);
  const verifyRoot = () => assertDirectoryIdentity(root, rootIdentity);
  const stage = fs.mkdtempSync(path.join(root, ".tokentracker-pet-"));
  verifyRoot();
  const stageIdentity = directoryIdentity(stage);
  const destination = path.join(root, manifest.id);
  const backup = stage + "-backup";
  const files = new Map();
  const verifyStage = () => {
    verifyRoot();
    assertDirectoryIdentity(stage, stageIdentity);
    for (const [name, stat] of files) {
      const named = verifyRegularFile(path.join(stage, name), stat);
      if (named.size !== stat.size || named.mtimeNs !== stat.mtimeNs || named.ctimeNs !== stat.ctimeNs) {
        throw new Error("Staged pet file changed");
      }
    }
  };
  const writeStage = (name, data) => {
    files.set(name, writeExclusiveFile(stage, stageIdentity, name, data, verifyRoot));
  };
  let backupIdentity = null;
  try {
    writeStage(PET_MANIFEST, `${JSON.stringify({
      id: manifest.id,
      displayName: manifest.displayName,
      description: manifest.description,
      spritesheetPath: PET_SPRITESHEET,
      ...(manifest.spriteVersionNumber === 2 ? { spriteVersionNumber: 2 } : {}),
      kind: manifest.kind,
    }, null, 2)}\n`);
    writeStage(PET_SPRITESHEET, spritesheetBuffer);
    if (markerName) writeStage(markerName, "");
    verifyStage();
    loadPetDirectory(stage, manifest.id);
    verifyStage();
    petDirectoryCache.delete(destination);
    let previous;
    try { previous = directoryIdentity(destination); } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    if (previous) {
      verifyStage();
      assertDirectoryIdentity(destination, previous);
      fs.renameSync(destination, backup);
      backupIdentity = previous;
      assertDirectoryIdentity(backup, backupIdentity);
    }
    verifyStage();
    fs.renameSync(stage, destination);
    assertDirectoryIdentity(destination, stageIdentity);
    verifyRoot();
    petDirectoryCache.delete(stage);
  } catch (error) {
    petDirectoryCache.delete(stage);
    if (directoryStillOwned(root, rootIdentity) && directoryStillOwned(stage, stageIdentity)) {
      // Only our known, still-identical staged files are removable. A foreign
      // link or unexplained entry is left in the hidden stage for recovery.
      for (const [name, stat] of files) {
        const file = path.join(stage, name);
        try {
          verifyRoot();
          assertDirectoryIdentity(stage, stageIdentity);
          verifyRegularFile(file, stat);
          fs.unlinkSync(file);
        } catch {}
      }
      try {
        verifyRoot();
        assertDirectoryIdentity(stage, stageIdentity);
        fs.rmdirSync(stage);
      } catch {}
    }
    if (backupIdentity && directoryStillOwned(root, rootIdentity)
        && directoryStillOwned(backup, backupIdentity) && !fs.existsSync(destination)) {
      try { fs.renameSync(backup, destination); } catch {}
    }
    throw error;
  }
  if (backupIdentity && directoryStillOwned(root, rootIdentity) && directoryStillOwned(backup, backupIdentity)) {
    try { fs.rmSync(backup, { recursive: true, force: true }); } catch {}
  }
  return loadPetDirectory(destination, manifest.id);
}
function installValidatedPackage(manifestBuffer, spritesheetBuffer, privateAvatar = false) {
  const { manifest, dimensions } = validatePackageFiles(manifestBuffer, spritesheetBuffer);
  if (isPrivateAvatarId(manifest.id) !== privateAvatar) throw new Error("The avatar- id namespace is reserved for local image imports");
  const atlas = normalizeImportedAtlas(spritesheetBuffer, dimensions);
  if (privateAvatar) migratePrivateAvatars();
  const installed = writePetIntoDir(privateAvatar ? resolvePrivateAvatarsDir() : resolvePetsDir(), manifest, atlas);
  return publicPet(manifest, { assetVersion: installed.assetVersion });
}

// Custom avatars reuse the existing atlas installer/validator and never touch
// the cloud, Codex's directory, or the usage ledger.
function importAvatarAtlas(buffer, displayName) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > MAX_SPRITESHEET_BYTES) {
    throw new Error("Avatar atlas is missing or too large");
  }
  const name = typeof displayName === "string" ? displayName.trim() : "";
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Invalid avatar name");
  const id = "avatar-" + crypto.createHash("sha256").update(name).update(buffer).digest("hex").slice(0, 24);
  const manifest = Buffer.from(JSON.stringify({
    id, displayName: name, description: "User-provided local avatar.", spritesheetPath: PET_SPRITESHEET,
  }));
  return installValidatedPackage(manifest, buffer, true);
}

async function importPetZip(zipBuffer) {
  const entries = await readZipEntries(zipBuffer);
  return installValidatedPackage(entries.get(PET_MANIFEST), entries.get(PET_SPRITESHEET));
}

function petIdFromCodexPetsUrl(input) {
  const raw = String(input || "").trim();
  if (PET_ID_RE.test(raw)) return raw;
  let parsed;
  try { parsed = new URL(raw); } catch { throw new Error("Enter a Codex Pets URL or pet id"); }
  if (parsed.origin !== "https://codex-pets.net" || parsed.username || parsed.password) {
    throw new Error("Only https://codex-pets.net pet URLs are supported");
  }
  const hashMatch = parsed.hash.match(/^#\/pets\/([a-z0-9-]+)\/?$/i);
  const pathMatch = parsed.pathname.match(/^\/api\/pets\/([a-z0-9-]+)(?:\/download)?\/?$/i);
  const id = String(hashMatch?.[1] || pathMatch?.[1] || "").toLowerCase();
  if (!PET_ID_RE.test(id)) throw new Error("The Codex Pets URL does not contain a valid pet id");
  return id;
}

async function installFromCodexPets(input, fetchImpl = fetch) {
  const id = petIdFromCodexPetsUrl(input);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  timeout.unref?.();
  let bodyConsumed = false;
  try {
    const origin = "https://codex-pets.net";
    let url = new URL(`/api/pets/${encodeURIComponent(id)}/download`, origin);
    let response;
    for (let redirects = 0; ; redirects += 1) {
      response = await fetchImpl(url.href, {
        redirect: "manual",
        signal: controller.signal,
        headers: { accept: "application/zip", "user-agent": "TokenTracker Pet Importer" },
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      try { await response.body?.cancel(); } catch {}
      if (!location || redirects >= 3) throw new Error("Codex Pets download has too many or invalid redirects");
      const next = new URL(location, url);
      if (next.origin !== origin || next.username || next.password) {
        throw new Error("Codex Pets download redirect crossed the trusted HTTPS origin");
      }
      url = next;
    }
    if (response.url && new URL(response.url).origin !== origin) {
      throw new Error("Codex Pets download response crossed the trusted HTTPS origin");
    }
    if (!response.ok) throw new Error(`Codex Pets download failed with HTTP ${response.status}`);
    const length = Number(response.headers.get("content-length") || 0);
    if (length > MAX_PACKAGE_BYTES) throw new Error("Pet package exceeds 12 MB");
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body || []) {
      total += chunk.length;
      if (total > MAX_PACKAGE_BYTES) throw new Error("Pet package exceeds 12 MB");
      chunks.push(Buffer.from(chunk));
    }
    bodyConsumed = true;
    const entries = await readZipEntries(Buffer.concat(chunks));
    const manifestBuffer = entries.get(PET_MANIFEST);
    const atlas = entries.get(PET_SPRITESHEET);
    const { manifest } = validatePackageFiles(manifestBuffer, atlas);
    if (manifest.id !== id) throw new Error("Codex Pets package id does not match the requested pet");
    return installValidatedPackage(manifestBuffer, atlas);
  } finally {
    // A rejection before consuming the response (e.g. oversized headers or
    // an HTTP error) must not keep an indefinitely streaming socket alive
    // after its deadline is cleared. Completed downloads can reuse connections.
    if (!bodyConsumed) controller.abort();
    clearTimeout(timeout);
  }
}

function removeInstalledPet(id) {
  const normalized = normalizePetId(id);
  if (!PET_ID_RE.test(normalized)) throw new Error("Invalid pet id");
  if (BUILTIN_IDS.has(normalized)) return hideBuiltinPet(normalized);
  if (isPrivateAvatarId(normalized)) {
    migratePrivateAvatars();
    if (fs.existsSync(path.join(resolvePetsDir(), normalized))) {
      throw new Error("Private avatar migration incomplete; retry after repairing the private store");
    }
  }
  const root = isPrivateAvatarId(normalized) ? resolvePrivateAvatarsDir() : resolvePetsDir();
  const destination = path.join(root, normalized);
  if (!destination.startsWith(`${root}${path.sep}`)) throw new Error("Invalid pet path");
  // With a pending global migration, record intentional removal before deleting
  // the local copy. If the ledger is unreadable or unwritable, preserve the pet
  // rather than silently allowing a future migration to resurrect it.
  const ordinaryRoot = resolvePetsDir();
  if (fs.existsSync(destination) && !fs.existsSync(path.join(ordinaryRoot, MIGRATION_MARKER))) {
    const privateAvatar = isPrivateAvatarId(normalized);
    const ids = readMigratedIds(ordinaryRoot, privateAvatar);
    if (!ids) throw new Error("Pet migration ledger unavailable; retry after repair");
    if (!ids.has(normalized)) {
      ids.add(normalized);
      if (!writeMigratedIds(ordinaryRoot, privateAvatar, ids)) {
        throw new Error("Pet migration ledger unavailable; retry after repair");
      }
    }
  }
  fs.rmSync(destination, { recursive: true, force: true });
  petDirectoryCache.delete(destination);
  return { id: normalized };
}

function resolvePetAsset(id) {
  // Native hosts can ask for the persisted custom pet before the dashboard has
  // listed the catalog. Migrate first so an upgrade does not turn that first
  // request into a 404 and reset the user's selection.
  const normalized = normalizePetId(id);
  if (!PET_ID_RE.test(normalized) || BUILTIN_IDS.has(normalized)) return null;
  try {
    migratePrivateAvatars();
    migrateLegacyCodexPets();
  } catch (_) {
    // An enumeration failure can coexist with readable known paths. Do not
    // mark migration complete here; retry on the next access. Lookup below
    // still selects only the authoritative private/ordinary namespace.
  }
  try { return loadPetDirectory(path.join(isPrivateAvatarId(normalized) ? resolvePrivateAvatarsDir() : resolvePetsDir(), normalized), normalized); } catch { return null; }
}

// --- One-time migration: copy legacy pets out of the shared Codex dir into our own ---

function ledgerPath(root, privateAvatar) {
  return path.join(privateAvatar ? resolvePrivateAvatarsDir() : root, MIGRATION_IDS_FILE);
}

function readMigratedIds(root, privateAvatar) {
  const file = ledgerPath(root, privateAvatar);
  const parent = path.dirname(file);
  let parentIdentity;
  try { parentIdentity = directoryIdentity(parent); } catch (error) {
    return error?.code === "ENOENT" ? new Set() : null;
  }
  let fd;
  try {
    // O_NOFOLLOW/O_NONBLOCK are not available on every platform. The opened
    // handle is also compared against lstat before any data is read, including
    // Windows where a path can otherwise resolve through a reparse point.
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd, { bigint: true });
    verifyRegularFile(file, stat);
    assertDirectoryIdentity(parent, parentIdentity);
    if (stat.size > BigInt(MAX_MIGRATION_LEDGER_BYTES)) return null;
    const buffer = Buffer.alloc(Number(stat.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const length = fs.readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (!length) break;
      offset += length;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    verifyRegularFile(file, after);
    assertDirectoryIdentity(parent, parentIdentity);
    if (offset !== Number(stat.size) || after.size !== stat.size
        || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs) return null;
    const parsed = JSON.parse(buffer.subarray(0, offset).toString("utf8"));
    if (!Array.isArray(parsed) || !parsed.every(id =>
      typeof id === "string" && PET_ID_RE.test(id) && isPrivateAvatarId(id) === privateAvatar)) return null;
    return new Set(parsed);
  } catch (error) {
    // Only an actually absent ledger in the same directory is empty. A broken
    // link or a disappearing/replaced opened file must not resurrect pets.
    if (fd === undefined && error?.code === "ENOENT" && directoryStillOwned(parent, parentIdentity)) {
      try { fs.lstatSync(file); } catch (missing) {
        if (missing?.code === "ENOENT") return new Set();
      }
    }
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}
function writeMigratedIds(root, privateAvatar, ids) {
  const file = ledgerPath(root, privateAvatar);
  const parent = path.dirname(file);
  const stageName = `${path.basename(file)}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const stage = path.join(parent, stageName);
  let parentIdentity, stageIdentity;
  try {
    const content = JSON.stringify([...ids].sort(), null, 2) + "\n";
    if (Buffer.byteLength(content) > MAX_MIGRATION_LEDGER_BYTES) return false;
    parentIdentity = directoryIdentity(parent);
    stageIdentity = writeExclusiveFile(parent, parentIdentity, stageName, content);
    assertDirectoryIdentity(parent, parentIdentity);
    verifyRegularFile(stage, stageIdentity);
    fs.renameSync(stage, file);
    return true;
  } catch {
    // Only clean up a stage whose identity and parent are still ours.
    if (stageIdentity && directoryStillOwned(parent, parentIdentity)) {
      try { verifyRegularFile(stage, stageIdentity); fs.unlinkSync(stage); } catch {}
    }
    return false;
  }
}
function migrateLegacyCodexPets() {
  const root = resolvePetsDir();
  const marker = path.join(root, MIGRATION_MARKER);
  try { if (fs.existsSync(marker)) return { migrated: 0 }; } catch { return { migrated: 0 }; }
  let rootIdentity;
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    rootIdentity = directoryIdentity(root);
  } catch { return { migrated: 0 }; }
  const ordinaryIds = readMigratedIds(root, false);
  const privateIds = readMigratedIds(root, true);
  let migrated = 0;
  let names = [];
  let scanComplete = false;
  try {
    names = fs.readdirSync(resolveCodexPetsDir());
    scanComplete = true;
  } catch (error) {
    // A missing legacy directory is a completed no-op. Permission and I/O
    // failures are not: leave the marker absent so the next launch can retry.
    if (error?.code === "ENOENT") scanComplete = true;
  }
  let copyFailed = !ordinaryIds || !privateIds;
  for (const name of names) {
    if (!PET_ID_RE.test(name) || BUILTIN_IDS.has(name)) continue;
    const privateAvatar = isPrivateAvatarId(name);
    const destinationRoot = privateAvatar ? resolvePrivateAvatarsDir() : root;
    const ledger = privateAvatar ? privateIds : ordinaryIds;
    if (!ledger) { copyFailed = true; continue; }
    // If a preview avatar could not be moved, retry rather than overwriting it.
    if (privateAvatar && fs.existsSync(path.join(root, name))) { copyFailed = true; continue; }
    // Once an id has been migrated successfully, a later deletion by the user is
    // intentional and must not be undone by retrying an incomplete migration.
    if (ledger.has(name)) continue;
    if (fs.existsSync(path.join(destinationRoot, name))) {
      // Already present (old-version migration or user's same-name import):
      // record as handled without touching the local pet, so deleting it later
      // does not cause a re-import from Codex.
      ledger.add(name);
      if (!writeMigratedIds(root, privateAvatar, ledger)) copyFailed = true;
      continue;
    }
    let loaded;
    try {
      loaded = loadPetDirectory(path.join(resolveCodexPetsDir(), name), name);
    } catch {
      // Invalid legacy packages are ignored just as they were by the old catalog.
      continue;
    }
    try {
      writePetIntoDir(destinationRoot, loaded.manifest, fs.readFileSync(loaded.spritesheetPath));
      migrated += 1;
      ledger.add(name);
      if (!writeMigratedIds(root, privateAvatar, ledger)) copyFailed = true;
    } catch {
      copyFailed = true;
    }
  }
  if (scanComplete && !copyFailed) {
    try { writeExclusiveFile(root, rootIdentity, MIGRATION_MARKER, `${new Date().toISOString()}\n`); } catch {}
  }
  return { migrated };
}

// --- Reverse import: pull Codex's own pets into TokenTracker ---

// Resolved per call (not frozen at load) so an env override applies at runtime.
function resolveCodexAsarPath() {
  return process.env.TOKENTRACKER_CODEX_ASAR
    || "/Applications/Codex.app/Contents/Resources/app.asar";
}
// Codex ships these native companions bundled inside its app; the display names are
// stable brand labels. Anything not listed falls back to a capitalized id.
const CODEX_BUILTIN_NAMES = {
  rocky: "Rocky", seedy: "Seedy", hoots: "Hoots", dewey: "Dewey", fireball: "Fireball",
  stacky: "Stacky", codex: "Codex", bsod: "BSOD", "null-signal": "Null Signal",
};

// Parses the asar header (Chromium Pickle) and returns the file tree plus the byte
// offset where file contents begin. Pure Node, no dependency — asar's layout is stable.
function readAsarHeader(fd) {
  const head = Buffer.alloc(16);
  if (fs.readSync(fd, head, 0, 16, 0) < 16) throw new Error("asar too small");
  const headerPayloadSize = head.readUInt32LE(4);
  const jsonStrLen = head.readUInt32LE(12);
  if (jsonStrLen <= 0 || jsonStrLen > 64 * 1024 * 1024) throw new Error("asar header size out of range");
  const jsonBuf = Buffer.alloc(jsonStrLen);
  fs.readSync(fd, jsonBuf, 0, jsonStrLen, 16);
  const header = JSON.parse(jsonBuf.toString("utf8"));
  const base = 8 + headerPayloadSize;
  return { header, baseOffset: base % 4 ? base + 4 - (base % 4) : base };
}

// Reads Codex's bundled companion spritesheets out of the app's asar. Returns
// [{ id, displayName, description, spriteVersionNumber, buffer }]. Degrades to [] if
// Codex isn't installed or the bundle can't be read.
function readCodexBuiltinPets(asarPath = resolveCodexAsarPath()) {
  const resolvedAsarPath = path.resolve(asarPath);
  let asarStat;
  try { asarStat = fs.statSync(resolvedAsarPath); } catch { return []; }
  const cacheKey = `${resolvedAsarPath}:${asarStat.mtimeMs}:${asarStat.size}`;
  if (codexAsarCache?.key === cacheKey) return codexAsarCache.pets;

  let fd;
  try { fd = fs.openSync(resolvedAsarPath, "r"); } catch { return []; }
  try {
    const { header, baseOffset } = readAsarHeader(fd);
    const entries = [];
    (function walk(node) {
      for (const [name, value] of Object.entries(node?.files || {})) {
        if (value?.files) walk(value);
        else if (/-spritesheet-.*\.webp$/i.test(name) && value?.offset != null) entries.push([name, value]);
      }
    })(header);
    const byId = new Map();
    for (const [name, entry] of entries) {
      const id = name.replace(/-spritesheet-.*$/i, "").toLowerCase();
      if (!PET_ID_RE.test(id) || BUILTIN_IDS.has(id) || byId.has(id)) continue;
      const size = Number(entry.size);
      if (!(size > 0) || size > MAX_SPRITESHEET_BYTES) continue;
      const buffer = Buffer.alloc(size);
      fs.readSync(fd, buffer, 0, size, baseOffset + Number(entry.offset));
      let dimensions;
      try { dimensions = readWebpDimensions(buffer); } catch { continue; }
      const spriteVersionNumber = dimensions.width === 1536 && dimensions.height === 2288 ? 2
        : dimensions.width === 1536 && dimensions.height === 1872 ? 1 : 0;
      if (!spriteVersionNumber) continue;
      byId.set(id, {
        id,
        displayName: CODEX_BUILTIN_NAMES[id] || (id.charAt(0).toUpperCase() + id.slice(1)),
        description: "Built-in Codex companion.",
        spriteVersionNumber,
        buffer,
      });
    }
    const pets = [...byId.values()];
    codexAsarCache = { key: cacheKey, pets };
    return pets;
  } catch {
    codexAsarCache = { key: cacheKey, pets: [] };
    return [];
  }
  finally { try { fs.closeSync(fd); } catch {} }
}

// Preview URL for an importable Codex pet (served before it lands in our own dir).
function codexAssetUrl(id, version) {
  return `/api/pets/codex/${encodeURIComponent(id)}/${PET_SPRITESHEET}${version ? `?v=${encodeURIComponent(version)}` : ""}`;
}

// Lists Codex pets that could be imported but aren't in TokenTracker yet: valid
// packages in ~/.codex/pets plus Codex's app-bundled companions. Each carries an
// assetUrl so the picker can preview sprites.
function listCodexImportablePets() {
  const alreadyHere = new Set(listInstalledPets().map((pet) => pet.id));
  const result = new Map();
  const codexRoot = resolveCodexPetsDir();
  let names = [];
  try { names = fs.readdirSync(codexRoot); } catch { names = []; }
  for (const name of names) {
    if (!PET_ID_RE.test(name) || BUILTIN_IDS.has(name) || isPrivateAvatarId(name) || alreadyHere.has(name)) continue;
    try {
      const loaded = loadPetDirectory(path.join(codexRoot, name), name);
      result.set(name, {
        ...loaded.manifest,
        custom: true,
        assetUrl: codexAssetUrl(name, loaded.assetVersion),
        assetVersion: loaded.assetVersion,
        source: "codex-dir",
      });
    } catch {}
  }
  for (const pet of readCodexBuiltinPets()) {
    if (isPrivateAvatarId(pet.id) || alreadyHere.has(pet.id) || result.has(pet.id)) continue;
    result.set(pet.id, {
      id: pet.id,
      displayName: pet.displayName,
      description: pet.description,
      spritesheetPath: PET_SPRITESHEET,
      spriteVersionNumber: pet.spriteVersionNumber,
      custom: true,
      assetUrl: codexAssetUrl(pet.id, `app${pet.spriteVersionNumber}`),
      source: "codex-app",
    });
  }
  return [...result.values()].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

// Returns { buffer, contentLength } for an importable Codex pet's spritesheet — from
// ~/.codex/pets first, then the app bundle. Powers the picker preview route.
function readCodexImportableAsset(id) {
  const normalized = String(id || "").trim().toLowerCase();
  if (!PET_ID_RE.test(normalized) || BUILTIN_IDS.has(normalized) || isPrivateAvatarId(normalized)) return null;
  const codexDir = path.join(resolveCodexPetsDir(), normalized);
  try {
    const loaded = loadPetDirectory(codexDir, normalized);
    return { buffer: fs.readFileSync(loaded.spritesheetPath) };
  } catch {}
  for (const pet of readCodexBuiltinPets()) {
    if (pet.id === normalized) return { buffer: pet.buffer };
  }
  return null;
}

function importFromCodex(ids) {
  const requested = new Set(
    (Array.isArray(ids) ? ids : [])
      .map((id) => String(id || "").trim().toLowerCase())
      .filter((id) => PET_ID_RE.test(id) && !BUILTIN_IDS.has(id) && !isPrivateAvatarId(id)),
  );
  if (requested.size === 0) throw new Error("No valid Codex pet ids to import");
  const root = resolvePetsDir();
  // The listing excludes already-installed ids, but enforce the same rule at
  // the write boundary so a handcrafted local API request cannot overwrite a
  // TokenTracker-owned pet with Codex's copy.
  for (const id of [...requested]) {
    if (fs.existsSync(path.join(root, id))) requested.delete(id);
  }
  if (requested.size === 0) throw new Error("Requested Codex pets are already installed");
  const codexRoot = resolveCodexPetsDir();
  const imported = [];
  for (const id of [...requested]) {
    try {
      const loaded = loadPetDirectory(path.join(codexRoot, id), id);
      const installed = writePetIntoDir(root, loaded.manifest, fs.readFileSync(loaded.spritesheetPath));
      imported.push(publicPet(loaded.manifest, { assetVersion: installed.assetVersion }));
      requested.delete(id);
    } catch {}
  }
  if (requested.size > 0) {
    for (const pet of readCodexBuiltinPets()) {
      if (!requested.has(pet.id)) continue;
      const manifest = normalizeManifest({
        id: pet.id,
        displayName: pet.displayName,
        description: pet.description,
        spritesheetPath: PET_SPRITESHEET,
        ...(pet.spriteVersionNumber === 2 ? { spriteVersionNumber: 2 } : {}),
      });
      try {
        const installed = writePetIntoDir(root, manifest, pet.buffer);
        imported.push(publicPet(manifest, { assetVersion: installed.assetVersion }));
        requested.delete(pet.id);
      } catch {}
    }
  }
  if (imported.length === 0) throw new Error("None of the requested Codex pets could be imported");
  return { imported };
}

module.exports = {
  MAX_PACKAGE_BYTES,
  MAX_SPRITESHEET_BYTES,
  importAvatarAtlas,
  normalizePetId,
  isPrivateAvatarId,
  resolvePrivateAvatarsDir,
  importFromCodex,
  importPetZip,
  installFromCodexPets,
  listCodexImportablePets,
  listInstalledPets,
  migrateLegacyCodexPets,
  normalizeManifest,
  petIdFromCodexPetsUrl,
  readCodexBuiltinPets,
  readCodexImportableAsset,
  readHiddenBuiltinIds,
  readWebpDimensions,
  reclaimReservedPetDirectories,
  removeInstalledPet,
  resolveCodexPetsDir,
  resolvePetAsset,
  resolvePetsDir,
  validatePackageFiles,
};
