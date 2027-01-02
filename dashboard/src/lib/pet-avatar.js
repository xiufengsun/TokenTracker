// Local image -> existing V1 pet atlas. No remote image URLs and no generated
// artwork: every cell is the user-selected original, with a subtle vertical bob.
import { isLoopbackHostname } from "./host-mode";

export const AVATAR_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"]);
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

export function isLocalAvatarOrigin(hostname = globalThis.location?.hostname) {
  return isLoopbackHostname(hostname);
}

export function avatarFrameRect(width, height, row, column) {
  const scale = Math.min(156 / width, 172 / height);
  const w = width * scale;
  const h = height * scale;
  const bob = row === 8 ? 0 : Math.sin(column * Math.PI / 4) * (row === 0 ? 2 : 5);
  return { x: column * 192 + (192 - w) / 2, y: row * 208 + (208 - h) / 2 + bob, w, h };
}

async function hasRasterSignature(file) {
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const starts = (signature, offset = 0) => signature.every((value, i) => bytes[offset + i] === value);
  if (file.type === "image/png") return starts([137, 80, 78, 71, 13, 10, 26, 10]);
  if (file.type === "image/jpeg") return starts([255, 216, 255]);
  return starts([82, 73, 70, 70]) && starts([87, 69, 66, 80], 8);
}

export async function buildAvatarAtlas(file) {
  if (!file || !AVATAR_TYPES.includes(file.type) || !file.size || file.size > MAX_AVATAR_BYTES) {
    throw new Error("invalid_avatar_image");
  }
  if (!await hasRasterSignature(file)) throw new Error("invalid_avatar_image");
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("invalid_avatar_image"));
      image.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth > 4096 || image.naturalHeight > 4096) {
      throw new Error("invalid_avatar_image");
    }
    const canvas = document.createElement("canvas");
    canvas.width = 1536;
    canvas.height = 1872;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("avatar_encoding_failed");
    ctx.imageSmoothingEnabled = true;
    for (let row = 0; row < 9; row++) {
      for (let col = 0; col < 8; col++) {
        const { x, y, w, h } = avatarFrameRect(image.naturalWidth, image.naturalHeight, row, col);
        ctx.drawImage(image, x, y, w, h);
      }
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.92));
    if (!blob || blob.type !== "image/webp" || blob.size > 10 * 1024 * 1024) throw new Error("avatar_encoding_failed");
    return blob;
  } finally {
    URL.revokeObjectURL(url);
  }
}
