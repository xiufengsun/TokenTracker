import React from "react";
import { copy } from "../../../lib/copy";
import { formatCompactNumber } from "../../../lib/format";
import { formatCost, formatTokens, leadingModel, orbitPeriod, type ShareCardData } from "../build-share-card-data";
import {
  ORBIT_BACKGROUND,
  SHARE_CARD_HEIGHT as H,
  SHARE_CARD_WIDTH as W,
} from "../share-card-constants";
import { DISPLAY, MONO, PosterCanvas, type PosterPainter } from "./PosterCanvas";

const PAD = 64;

function paint({ ctx, art, ink, text, amber, white, ice }: PosterPainter, data: ShareCardData) {
  ctx.drawImage(art.sky, 0, 0, W, H);
  const shade = ctx.createLinearGradient(0, 929, 0, H);
  shade.addColorStop(0, ink("shadow"));
  shade.addColorStop(0.47, ink("shade"));
  shade.addColorStop(1, ink("night"));
  ctx.fillStyle = shade;
  ctx.fillRect(0, 929, W, H - 929);

  ctx.drawImage(art.bolt, PAD - 2, 56, 43, 46);
  text(copy("shared.app_name"), PAD + 53, 80, 340, 35, { weight: 650, tracking: -1.1 });
  text(orbitPeriod(data), W - PAD, 80, 540, 29, { align: "right", family: MONO, color: ice, weight: 500 });

  const metal = ctx.createLinearGradient(0, 170, 0, 361);
  metal.addColorStop(0, ink("highlight"));
  metal.addColorStop(0.55, ink("metal"));
  metal.addColorStop(1, ink("blue"));
  text(formatCompactNumber(data.totalTokens, { decimals: 2 }), W / 2, 257, W - 2 * PAD, 234,
    { align: "center", family: DISPLAY, weight: 400, color: metal });
  ctx.drawImage(art.unit, 180, 391, 720, 40);

  function stat(label: string, value: string, x: number, width: number, align: CanvasTextAlign, color = white) {
    text(label, x, 1105, width, 28, { align, color: ice, weight: 500 });
    text(value, x, 1168, width, 46, { align, color, min: 0.66 });
  }

  const top = leadingModel(data);
  if (top) {
    stat(copy("share.card.orbit.model"), top.name, PAD, 410, "left");
    stat(copy("share.card.orbit.share"), Number(top.percent) + "%", 606, 212, "center", amber);
  } else {
    stat(copy("share.card.orbit.total"), formatTokens(data.totalTokens), PAD, 568, "left");
  }
  const cost = data.costLabel || formatCost(data.totalCost, { currency: data.currency, rate: data.exchangeRate });
  stat(copy("share.card.orbit.cost"), cost, W - PAD, 276, "right");

  ctx.fillStyle = ink("rule");
  ctx.fillRect(PAD, 1224, W - 2 * PAD, 1.5);
  text(data.handle, PAD, 1281, 552, 36, { min: 0.8 });
  const domain = new URL(copy("share.meta.og_url")).hostname.replace(/^www\./, "");
  text(domain, W - PAD, 1281, 377, 32, { align: "right", family: MONO, color: ice, weight: 500 });
}

export function OrbitCard({ data }: { data: ShareCardData }) {
  const model = leadingModel(data);
  const description = [
    data.handle, orbitPeriod(data), copy("share.card.orbit.total"), formatTokens(data.totalTokens),
    model && model.name + " " + Number(model.percent) + "%", data.costLabel,
  ].filter(Boolean).join(" · ");
  return <PosterCanvas variant="orbit" background={ORBIT_BACKGROUND} data={data} description={description} paint={paint} />;
}
