import React, { useLayoutEffect, useRef } from "react";
import { getCopyLocale } from "../../../lib/copy";
import { SHARE_PIXEL_RATIO, VARIANT_SIZES } from "../share-card-constants";
import type { ShareCardData } from "../build-share-card-data";
import "./orbit.css";

export const DISPLAY = '"TT Orbit"';
const SANS = '-apple-system, BlinkMacSystemFont, "Helvetica Neue", sans-serif';
export const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';

async function image(src: string) {
  const img = new Image();
  img.src = src;
  await img.decode();
  return img;
}

async function loadArt(background: string) {
  const [sky, bolt, unit] = await Promise.all([
    image(background),
    image("/token-tracker-bolt.svg"),
    image("/orbit-unit.svg"),
    document.fonts.load("234px " + DISPLAY),
  ]);
  return { sky, bolt, unit };
}

type Art = { sky: HTMLImageElement; bolt: HTMLImageElement; unit: HTMLImageElement };
const artwork = new Map<string, Promise<Art>>();

function painter(canvas: HTMLCanvasElement, art: Art) {
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const style = getComputedStyle(canvas);
  const ink = (key: string) => style.getPropertyValue("--orbit-" + key).trim();
  const white = ink("white");
  const ice = ink("ice");
  const amber = ink("amber");
  ctx.setTransform(SHARE_PIXEL_RATIO, 0, 0, SHARE_PIXEL_RATIO, 0, 0);
  // Fit measured text without distorting the lettering. Only names can be ellipsized.
  function text(value: string, x: number, y: number, width: number, size: number, {
    color = white as string | CanvasGradient, align = "left" as CanvasTextAlign,
    family = SANS, weight = 600, tracking = 0, min = 0,
  } = {}) {
    ctx.font = weight + " " + size + "px " + family;
    ctx.letterSpacing = tracking + "px";
    const length = ctx.measureText(value).width;
    if (length > width) {
      const scale = Math.max(min, width / length);
      ctx.font = weight + " " + size * scale + "px " + family;
      if (scale === min) {
        const letters = Array.from(value);
        while (letters.length && ctx.measureText(letters.join("") + "…").width > width) letters.pop();
        value = letters.join("") + "…";
      }
    }
    ctx.textAlign = align;
    ctx.textBaseline = "middle";
    ctx.fillStyle = color;
    ctx.fillText(value, x + tracking / 2, y);
  }

  return { ctx, art, text, ink, ice, white, amber };
}

// The visible canvas is also the PNG source, including in the Mac WKWebView.
// A click while assets decode waits for this edit's paint, never a blank canvas.
const paints = new WeakMap<HTMLCanvasElement, Promise<void>>();

export async function capturePoster(canvas: HTMLCanvasElement, ratio: number) {
  const pending = paints.get(canvas);
  if (!pending) return null;
  await pending;
  if (ratio !== SHARE_PIXEL_RATIO) {
    const scaled = document.createElement("canvas");
    scaled.width = canvas.width * ratio / SHARE_PIXEL_RATIO;
    scaled.height = canvas.height * ratio / SHARE_PIXEL_RATIO;
    scaled.getContext("2d")!.drawImage(canvas, 0, 0, scaled.width, scaled.height);
    canvas = scaled;
  }
  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
}

export type PosterPainter = ReturnType<typeof painter>;

interface PosterProps {
  variant: "orbit" | "stats";
  background: string;
  data: ShareCardData;
  description: string;
  paint: (p: PosterPainter, data: ShareCardData) => void;
}

export function PosterCanvas({ variant, background, data, description, paint }: PosterProps) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { width, height } = VARIANT_SIZES[variant];
  const locale = getCopyLocale();
  useLayoutEffect(() => {
    const canvas = ref.current!;
    const art = artwork.get(background) ?? loadArt(background);
    artwork.set(background, art);
    const next = art.then((images) => {
      if (paints.get(canvas) === next) paint(painter(canvas, images), data);
    });
    paints.set(canvas, next);
    next.catch(() => { artwork.delete(background); });
    return () => { paints.delete(canvas); };
  }, [data, background, paint, locale]);

  return (
    <canvas
      ref={ref}
      data-poster={variant}
      width={width * SHARE_PIXEL_RATIO}
      height={height * SHARE_PIXEL_RATIO}
      style={{ width, height }}
      role="img"
      aria-label={description}
    />
  );
}
