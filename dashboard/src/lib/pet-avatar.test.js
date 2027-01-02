import { describe, expect, it, vi } from "vitest";
import { avatarFrameRect, buildAvatarAtlas, isLocalAvatarOrigin } from "./pet-avatar.js";
import { importAvatarImage } from "./pets-api.js";

describe("local avatar import", () => {
  it("allows only loopback, not hosted or LAN pages", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]", "pet.localhost", "nested.pet.localhost."]) expect(isLocalAvatarOrigin(host)).toBe(true);
    for (const host of ["www.tokentracker.cc", "192.168.1.10", "localhost.example.com", "bad..localhost", "-bad.localhost"]) expect(isLocalAvatarOrigin(host)).toBe(false);
  });

  it("preserves the original aspect ratio and keeps every frame in its cell", () => {
    for (const [w, h] of [[1, 4096], [4096, 1], [100, 100], [64, 87]]) {
      for (let row = 0; row < 9; row++) for (let col = 0; col < 8; col++) {
        const r = avatarFrameRect(w, h, row, col);
        expect(r.w / r.h).toBeCloseTo(w / h);
        expect(r.x).toBeGreaterThanOrEqual(col * 192);
        expect(r.y).toBeGreaterThanOrEqual(row * 208);
        expect(r.x + r.w).toBeLessThanOrEqual((col + 1) * 192);
        expect(r.y + r.h).toBeLessThanOrEqual((row + 1) * 208);
      }
    }
  });

  it("rejects unsupported files before decoding", async () => {
    await expect(buildAvatarAtlas({ type: "image/svg+xml", size: 12 })).rejects.toThrow("invalid_avatar_image");
    await expect(buildAvatarAtlas({ type: "image/png", size: 6 * 1024 * 1024 })).rejects.toThrow("invalid_avatar_image");
  });

  it("never sends an avatar from the hosted dashboard", async () => {
    const send = vi.fn();
    vi.stubGlobal("location", { hostname: "www.tokentracker.cc" });
    vi.stubGlobal("fetch", send);
    try {
      await expect(importAvatarImage({ name: "example.png", type: "image/png", size: 12 })).rejects.toThrow("avatar_local_only");
      expect(send).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("avatar raster conversion", () => {
  it("rejects a fake raster file before any URL or request is created", async () => {
    const fake = { type: "image/png", size: 12,
      slice: () => ({ arrayBuffer: async () => new TextEncoder().encode("<svg></svg>").buffer }) };
    await expect(buildAvatarAtlas(fake)).rejects.toThrow("invalid_avatar_image");
  });

  it("paints all 72 frames on a V1 atlas, then releases the local object URL", async () => {
    const file = { type: "image/png", size: 12,
      slice: () => ({ arrayBuffer: async () => Uint8Array.from([137,80,78,71,13,10,26,10,0,0,0,0]).buffer }) };
    const drawImage = vi.fn();
    const canvas = { width: 0, height: 0, getContext: () => ({ drawImage }),
      toBlob: (callback) => callback({ type: "image/webp", size: 120 }) };
    const create = vi.fn(() => "blob:private-avatar");
    const revoke = vi.fn();
    class LocalImage {
      naturalWidth = 100;
      naturalHeight = 80;
      set src(value) { this.onload(); }
    }
    vi.stubGlobal("URL", { createObjectURL: create, revokeObjectURL: revoke });
    vi.stubGlobal("Image", LocalImage);
    const spy = vi.spyOn(document, "createElement").mockReturnValue(canvas);
    try {
      await expect(buildAvatarAtlas(file)).resolves.toMatchObject({ type: "image/webp" });
      expect(canvas.width).toBe(1536);
      expect(canvas.height).toBe(1872);
      expect(drawImage).toHaveBeenCalledTimes(72);
      expect(create).toHaveBeenCalledWith(file);
      expect(revoke).toHaveBeenCalledWith("blob:private-avatar");
    } finally {
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
