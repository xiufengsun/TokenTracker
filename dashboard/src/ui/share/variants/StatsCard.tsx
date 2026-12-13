import React from "react";
import { copy } from "../../../lib/copy";
import { formatCompactNumber } from "../../../lib/format";
import { formatCost, formatTokens, orbitPeriod, type ShareCardData } from "../build-share-card-data";
import { STATS_BACKGROUND, VARIANT_SIZES } from "../share-card-constants";
import type { ShareStats } from "../share-stats";
import { DISPLAY, MONO, PosterCanvas, type PosterPainter } from "./PosterCanvas";

const { width, height } = VARIANT_SIZES.stats;
const start = 64;
const end = width - start;
const span = end - start;
const compact = (value: number) => formatCompactNumber(value, { decimals: 2 });

function metrics(p: PosterPainter, labels: string[], values: string[], y: number) {
  const { text, ice } = p;
  const alignments = ["left", "center", "right"] as const;
  const centers = [start, width / 2, end];
  values.forEach((value, i) => {
    const align = alignments[i];
    text(labels[i], centers[i], y, 294, 31, { align, weight: 500, color: ice });
    text(value, centers[i], y + 67, 294, 56, { align, weight: 650 });
  });
}

function drawTrend(p: PosterPainter, { trend, grain }: ShareCardData["stats"]) {
  const { ctx, text, ink, ice, amber } = p;
  const titles = {
    hourly: copy("share.card.stats.hourly"),
    daily: copy("share.card.stats.daily"),
    monthly: copy("share.card.stats.monthly"),
    recent: copy("share.card.stats.recent"),
  };
  text(titles[grain], start, 638, 452, 40);
  const peak = trend.reduce((best, point) => Math.max(best, point.tokens), 0);
  if (!peak) {
    text(copy("share.card.stats.no_trend"), width / 2, 810, span, 34, { align: "center", color: ice });
    return;
  }
  const index = trend.findIndex((point) => point.tokens === peak);
  const peakLabel = [copy("share.card.stats.peak"), trend[index].label, "·", compact(peak)].join("  ");
  text(peakLabel, end, 638, 470, 34, { align: "right", color: amber });

  const top = 706, bottom = 905;
  const step = span / trend.length;
  const bar = Math.min(80, step * 0.65);
  ctx.fillStyle = ink("grid");
  for (let i = 0; i <= 3; i++) {
    ctx.fillRect(start, top + i * (bottom - top) / 3, span, 1.5);
  }
  const ticks = Math.min(trend.length, grain === "monthly" ? 4 : 5);
  for (let i = 0; i < ticks; i++) {
    const pos = Math.round(i * (trend.length - 1) / Math.max(ticks - 1, 1));
    const x = Math.min(end - 56, Math.max(start + 56, start + (pos + 0.5) * step));
    text(trend[pos].label, x, 950, 147, 28, { align: "center", family: MONO, color: ice, weight: 500 });
  }
  trend.forEach(({ tokens }, i) => {
    const h = tokens > 0 ? Math.max(3, tokens / peak * (bottom - top)) : 0;
    if (!h) return;
    const gradient = ctx.createLinearGradient(0, bottom - h, 0, bottom);
    gradient.addColorStop(0, ink(i === index ? "sun" : "sky"));
    gradient.addColorStop(1, ink(i === index ? "flame" : "ocean"));
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.roundRect(start + step * (i + 0.5) - bar / 2, bottom - h, bar, h, [8, 8, 2, 2]);
    ctx.fill();
  });
}

function modelLabel(model: ShareStats["models"][number]) {
  return model.remainder ? copy("share.card.stats.others") : model.name;
}

function drawModels(p: PosterPainter, { models, parts }: ShareStats) {
  const { ctx, text, ink, ice, amber } = p;
  const colors = [amber, ink("sky"), ink("mint")];
  text(copy("share.card.stats.ranking"), start, 1044, 572, 40);
  if (models.length) {
    text(copy("share.card.orbit.total"), 818, 1044, 200, 28, { align: "right", color: ice, weight: 500 });
    text(copy("share.card.stats.share"), end, 1044, 164, 28, { align: "right", color: ice, weight: 500 });
  } else {
    text(copy("share.card.stats.no_models"), start, 1140, span, 33, { color: ice, weight: 500 });
  }
  models.forEach((model, i) => {
    const dense = models.length === 4;
    const y = dense ? 1108 + i * 85 : 1132 + i * (models.length === 2 ? 180 : 110);
    const percent = Number(model.percent);
    const color = model.remainder ? ice : colors[i];
    if (model.remainder) text("···", start, y, 65, 40, { color, tracking: 3 });
    else text("0" + (i + 1), start, y, 65, 34, { family: DISPLAY, color, weight: 400 });
    text(modelLabel(model), 155, y, 458, 39, { min: 0.78, color: model.remainder ? ice : p.white });
    text(compact(model.tokens), 818, y, 180, 40, { align: "right" });
    text(percent + "%", end, y, 164, 38, { align: "right", color });
    ctx.fillStyle = ink("track");
    ctx.fillRect(155, y + 35, end - 155, 8);
    ctx.fillStyle = color;
    ctx.fillRect(155, y + 35, (end - 155) * percent / 100, 8);
  });
  if (models.length <= 1 && parts.some((v) => v > 0)) {
    metrics(p, [copy("share.card.stats.input"), copy("share.card.stats.output"), copy("share.card.stats.cache")],
      parts.map(compact), 1278);
  }
}

function paint(p: PosterPainter, data: ShareCardData) {
  const { ctx, art, text, ink, ice, amber } = p;
  ctx.fillStyle = ink("base");
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(art.sky, 0, 0, width, 540);
  const fade = ctx.createLinearGradient(0, 303, 0, 540);
  fade.addColorStop(0, ink("clear"));
  fade.addColorStop(0.62, ink("dim"));
  fade.addColorStop(1, ink("base"));
  ctx.fillStyle = fade;
  ctx.fillRect(0, 303, width, 237);

  ctx.fillStyle = amber;
  ctx.save();
  ctx.transform(1, 0, -0.38, 1, start + 12, 54);
  for (let i = 0; i < 3; i++) ctx.fillRect(i * 15, 0, 9, 31);
  ctx.restore();
  text(data.handle, 134, 70, 462, 40, { min: 0.75 });
  text(orbitPeriod(data), end, 70, 405, 28, { align: "right", color: ice, family: MONO, weight: 500 });

  const glow = ctx.createLinearGradient(0, 163, 0, 294);
  glow.addColorStop(0, ink("highlight"));
  glow.addColorStop(1, ink("blue"));
  text(compact(data.totalTokens), 334, 224, 552, 152, { align: "center", color: glow, family: DISPLAY, weight: 400 });
  ctx.drawImage(art.unit, 84, 315, 500, 28);

  const { conversations, modelCount, hasUnspecifiedModels } = data.stats;
  const count = modelCount ? String(modelCount) + (hasUnspecifiedModels ? "+" : "") : "—";
  const cost = data.costLabel || formatCost(data.totalCost, { currency: data.currency, rate: data.exchangeRate });
  metrics(p, [copy("share.card.stats.sessions"), copy("share.card.stats.models"), copy("share.card.orbit.cost")],
    [conversations == null ? "—" : formatTokens(conversations), count, cost], 441);

  ctx.fillStyle = ink("rule");
  for (const y of [576, 995, 1444]) ctx.fillRect(start, y, span, 1.5);
  drawTrend(p, data.stats);
  drawModels(p, data.stats);
  ctx.drawImage(art.bolt, start - 2, 1479, 42, 45);
  text(copy("shared.app_name"), start + 53, 1502, 426, 35, { tracking: -1.1 });
  const domain = new URL(copy("share.meta.og_url")).hostname.replace(/^www\./, "");
  text(domain, end, 1502, 394, 32, { align: "right", color: ice, family: MONO, weight: 500 });
}

export function StatsCard({ data }: { data: ShareCardData }) {
  const description = [
    data.handle, orbitPeriod(data), copy("share.card.orbit.total"), formatTokens(data.totalTokens),
    data.stats.conversations != null && copy("share.card.stats.sessions") + " " + formatTokens(data.stats.conversations),
    ...data.stats.models.map((m) => `${modelLabel(m)} ${compact(m.tokens)} ${m.percent}%`), data.costLabel,
  ].filter(Boolean).join(" · ");
  return <PosterCanvas variant="stats" background={STATS_BACKGROUND} data={data} description={description} paint={paint} />;
}
