const STREAM_COUNT = 760;
const DUST_COUNT = 160;
const TAU = Math.PI * 2;

function createSeeds() {
  const particles = [];
  let s = 20260419;
  const rand = () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const gauss = () => (rand() + rand() + rand() - 1.5) * 0.68;

  for (let i = 0; i < STREAM_COUNT; i += 1) {
    const strand = i % 2;
    const t = (i / STREAM_COUNT) * TAU;
    const band = gauss();
    const lift = gauss();
    const isSpark = rand() < 0.08;
    const tint = strand === 0
      ? (rand() < 0.55 ? 0 : 1)
      : (rand() < 0.68 ? 2 : 1);
    particles.push({
      kind: 0,
      strand,
      u: t,
      band,
      lift,
      speed: (strand === 0 ? 0.24 : -0.19) * (0.82 + rand() * 0.36),
      size: isSpark ? 1.55 + rand() * 0.9 : 0.45 + Math.pow(rand(), 1.8) * 0.95,
      phase: rand() * TAU,
      spark: isSpark,
      tint,
    });
  }

  for (let i = 0; i < DUST_COUNT; i += 1) {
    const theta = rand() * TAU;
    const phi = Math.acos(2 * rand() - 1);
    const radius = 0.85 + rand() * 0.58;
    particles.push({
      kind: 1,
      theta,
      phi,
      radius,
      speed: 0.03 + rand() * 0.05,
      size: 0.38 + Math.pow(rand(), 2.2) * 0.72,
      phase: rand() * TAU,
      spark: false,
      tint: rand() < 0.35 ? 0 : (rand() < 0.7 ? 2 : 1),
    });
  }

  return particles;
}

function makeStarSprite(color, coreColor) {
  const sprite = document.createElement("canvas");
  const size = 32;
  sprite.width = size;
  sprite.height = size;
  const gctx = sprite.getContext("2d");
  if (!gctx) return null;
  const half = size / 2;
  const grad = gctx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0, coreColor);
  grad.addColorStop(0.18, color);
  grad.addColorStop(0.46, "transparent");
  grad.addColorStop(1, "transparent");
  gctx.fillStyle = grad;
  gctx.fillRect(0, 0, size, size);
  return sprite;
}

function resolvePalette(element) {
  const styles = window.getComputedStyle(element);
  const gold = styles.getPropertyValue("--wl-gold").trim();
  const paper = styles.getPropertyValue("--wl-paper").trim();
  const cool = styles.getPropertyValue("--wl-cool").trim();
  if (!gold || !paper || !cool) return null;
  return [gold, paper, cool];
}

export function mountWrappedLoadingCanvas(canvas) {
  if (!canvas || typeof window === "undefined") return undefined;
  if (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "")) {
    return undefined;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return undefined;

  const palette = resolvePalette(canvas);
  if (!palette) return undefined;

  const sprites = palette.map((color) => makeStarSprite(color, palette[1]));
  if (sprites.some((item) => !item)) return undefined;

  const particles = createSeeds();
  const reduced = typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let width = 360;
  let height = 300;
  let dpr = 1;

  const resize = () => {
    const rect = canvas.getBoundingClientRect();
    width = Math.max(220, Math.round(rect.width || 360));
    height = Math.max(180, Math.round(rect.height || 300));
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };

  resize();

  const drawFrame = (sec) => {
    ctx.clearRect(0, 0, width, height);
    const cx = width * 0.5;
    const cy = height * 0.5;
    const scale = Math.min(width, height) * 0.44;
    const fov = 3.2;

    const rotY = sec * 0.22;
    const rotX = 0.58 + Math.sin(sec * 0.28) * 0.08;
    const rotZ = -0.22 + Math.cos(sec * 0.2) * 0.06;

    const cyY = Math.cos(rotY);
    const syY = Math.sin(rotY);
    const cxX = Math.cos(rotX);
    const sxX = Math.sin(rotX);
    const czZ = Math.cos(rotZ);
    const szZ = Math.sin(rotZ);

    const breathe = 1 + Math.sin(sec * 0.85) * 0.025;

    const project = (x, y, z) => {
      const x1 = x * cyY - z * syY;
      const z1 = x * syY + z * cyY;
      const y2 = y * cxX - z1 * sxX;
      const z2 = y * sxX + z1 * cxX;
      const x3 = x1 * czZ - y2 * szZ;
      const y3 = x1 * szZ + y2 * czZ;
      const persp = fov / (fov + z2 + 1.45);
      return {
        sx: cx + x3 * scale * persp,
        sy: cy + y3 * scale * persp,
        z: z2,
        persp,
      };
    };

    ctx.save();
    ctx.globalCompositeOperation = "lighter";

    for (let strand = 0; strand < 2; strand += 1) {
      const tilt = strand === 0 ? 0.34 : -0.34;
      const ct = Math.cos(tilt);
      const st = Math.sin(tilt);
      ctx.beginPath();
      const steps = 96;
      for (let step = 0; step <= steps; step += 1) {
        const u = (step / steps) * TAU;
        const wave = Math.sin(u * 2 + sec * (strand === 0 ? 0.6 : -0.5)) * 0.08;
        const r = (0.94 + wave) * breathe;
        const bx = r * Math.cos(u);
        const bz = r * Math.sin(u);
        const by = Math.sin(u * 2 + strand * Math.PI) * 0.14;
        const ry = by * ct - bz * st;
        const rz = by * st + bz * ct;
        const pt = project(bx, ry, rz);
        if (step === 0) ctx.moveTo(pt.sx, pt.sy);
        else ctx.lineTo(pt.sx, pt.sy);
      }
      ctx.strokeStyle = strand === 0 ? palette[0] : palette[2];
      ctx.globalAlpha = 0.09;
      ctx.lineWidth = 0.75;
      ctx.stroke();
    }

    for (let i = 0; i < particles.length; i += 1) {
      const p = particles[i];
      let x;
      let y;
      let z;

      if (p.kind === 0) {
        const u = p.u + sec * p.speed;
        const tilt = p.strand === 0 ? 0.34 : -0.34;
        const ct = Math.cos(tilt);
        const st = Math.sin(tilt);
        const wave = Math.sin(u * 2 + sec * (p.strand === 0 ? 0.6 : -0.5)) * 0.08;
        const r = (0.94 + wave + p.band * 0.24) * breathe;
        const bx = r * Math.cos(u);
        const bz = r * Math.sin(u);
        const by = Math.sin(u * 2 + p.strand * Math.PI) * 0.14 + p.lift * 0.16;
        x = bx;
        y = by * ct - bz * st;
        z = by * st + bz * ct;
      } else {
        const th = p.theta + sec * p.speed;
        const r = p.radius * (0.98 + Math.sin(sec * 0.55 + p.phase) * 0.03);
        x = r * Math.sin(p.phi) * Math.cos(th);
        y = r * Math.cos(p.phi) * 0.68;
        z = r * Math.sin(p.phi) * Math.sin(th);
      }

      const pt = project(x, y, z);
      const depthNorm = Math.max(0, Math.min(1, (1.35 - pt.z) / 2.5));
      const twinkle = 0.7 + 0.3 * Math.sin(sec * 2.1 + p.phase);
      const baseAlpha = p.kind === 0
        ? (p.spark ? 0.45 + depthNorm * 0.55 : 0.14 + depthNorm * 0.68)
        : 0.06 + depthNorm * 0.32;
      const alpha = Math.min(0.96, baseAlpha * twinkle);
      const radius = p.size * pt.persp * (p.spark ? 3.2 : 2.35);

      ctx.globalAlpha = alpha;
      ctx.drawImage(sprites[p.tint], pt.sx - radius, pt.sy - radius, radius * 2, radius * 2);
    }

    ctx.restore();
  };

  if (reduced) {
    drawFrame(1.4);
    return undefined;
  }

  let rafId = 0;
  let start = 0;

  const tick = (now) => {
    if (!start) start = now;
    if (!document.hidden) {
      drawFrame((now - start) / 1000);
    }
    rafId = window.requestAnimationFrame(tick);
  };

  rafId = window.requestAnimationFrame(tick);

  const onResize = () => resize();
  window.addEventListener("resize", onResize);

  return () => {
    window.cancelAnimationFrame(rafId);
    window.removeEventListener("resize", onResize);
  };
}
