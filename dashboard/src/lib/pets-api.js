import { getLocalApiAuthHeaders } from "./local-api-auth";
import { copy } from "./copy";
import { buildAvatarAtlas, isLocalAvatarOrigin } from "./pet-avatar.js";

export const BUILTIN_PETS = [
  { id: "clawd", displayName: "Clawd", nameKey: "pet.character.clawd", spriteVersionNumber: 1, custom: false },
  // No assetUrl: bot is drawn from the vector engine in lib/bot/, not a sprite atlas.
  { id: "bot", displayName: "Bot", nameKey: "pet.character.bot", spriteVersionNumber: 1, custom: false },
  { id: "sprout", displayName: "Sprout", nameKey: "pet.character.sprout", spriteVersionNumber: 1, custom: false, assetUrl: "/pets/sprout/spritesheet.webp" },
  { id: "byte", displayName: "Byte", nameKey: "pet.character.byte", spriteVersionNumber: 1, custom: false, assetUrl: "/pets/byte/spritesheet.webp" },
  { id: "ember", displayName: "Ember", nameKey: "pet.character.ember", spriteVersionNumber: 1, custom: false, assetUrl: "/pets/ember/spritesheet.webp" },
];

async function payload(response) {
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.ok === false) {
    throw new Error(data?.error || `Pet request failed with HTTP ${response.status}`);
  }
  return data;
}

export async function listPets() {
  const response = await fetch("/functions/tokentracker-pets", {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  const data = await payload(response);
  const hiddenBuiltinIds = new Set(
    Array.isArray(data.hiddenBuiltinIds) ? data.hiddenBuiltinIds : [],
  );
  return [
    // clawd and bot have no atlas to reclaim, so they are never hideable — see
    // REMOVABLE_BUILTIN_IDS in src/lib/pet-packages.js.
    ...BUILTIN_PETS.filter((pet) => !pet.assetUrl || !hiddenBuiltinIds.has(pet.id)),
    ...(Array.isArray(data.pets) ? data.pets : []),
  ];
}

async function mutate(body) {
  const auth = await getLocalApiAuthHeaders();
  return payload(await fetch("/functions/tokentracker-pets", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json", ...auth },
    cache: "no-store",
    body: JSON.stringify(body),
  }));
}

export function installPetFromUrl(url) {
  return mutate({ action: "install_url", url });
}

export async function importPetPackage(file) {
  const auth = await getLocalApiAuthHeaders();
  return payload(await fetch("/api/pets/import", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/zip", ...auth },
    cache: "no-store",
    body: file,
  }));
}

export function avatarDisplayName(filename) {
  const stem = String(filename || "").replace(/\.[^.]+$/, "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  let name = "";
  // JS spreads a valid surrogate pair into one code point; do not split it or
  // preserve malformed isolated surrogate code units when encoding a header.
  for (const character of stem) {
    if (/^[\uD800-\uDFFF]$/.test(character)) continue;
    if (name.length + character.length > 80) break;
    name += character;
  }
  return name.trim() || copy("pet.import.avatar_name");
}

export async function importAvatarImage(file) {
  // Fail closed on the hosted dashboard; the image is never sent to a remote URL.
  if (!isLocalAvatarOrigin()) throw new Error("avatar_local_only");
  const blob = await buildAvatarAtlas(file);
  const name = avatarDisplayName(file.name);
  const auth = await getLocalApiAuthHeaders();
  return payload(await fetch("/api/pets/import-avatar", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "image/webp", "x-tokentracker-pet-name": encodeURIComponent(name), ...auth },
    cache: "no-store",
    redirect: "error",
    body: blob,
  }));
}

export function removePet(id) {
  return mutate({ action: "remove", id });
}

export async function listCodexImportable() {
  const response = await fetch("/functions/tokentracker-pets?scope=codex", {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  const data = await payload(response);
  return {
    importable: Array.isArray(data.importable) ? data.importable : [],
    codexDetected: data.codexDetected === true,
  };
}

export function importCodexPets(ids) {
  return mutate({ action: "import_codex", ids });
}
