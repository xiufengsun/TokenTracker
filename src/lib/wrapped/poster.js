// Both offline prints use the same paper, masthead, metrics and signature.
function posterSheet({ data, lang, handle, bolt }, award) {
  const canvas = document.createElement("canvas");
  canvas.width = 1200;
  canvas.height = 1500;
  const ctx = canvas.getContext("2d");
  const eastAsian = /^(zh|ja|ko)/.test(lang);
  const ivory = "#f5f2e9";
  const gold = "#e4c394";
  const soft = "#b3bbc6";
  const localSerif = { ja: '"Hiragino Mincho ProN", "Yu Mincho"', ko: '"AppleMyungjo", Batang',
    "zh-TW": '"Songti TC", "PMingLiU"' }[lang] || '"Songti SC", SimSun';
  const serif = `Baskerville, "Times New Roman", ${localSerif}, serif`;
  const mono = '"SF Mono", Menlo, Consolas, monospace';
  const sans = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
  const left = 72, right = canvas.width - left;
  // Fit a longer translation uniformly, keeping the glyph proportions intact.
  function fit(text, width, size, family) {
    ctx.font = `${size}px ${family}`;
    const measured = ctx.measureText(text).width;
    if (measured > width) ctx.font = `${Math.floor(size * width / measured)}px ${family}`;
  }

  ctx.fillStyle = "#06080c";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  const centerY = award ? 510 : 741;
  const halo = ctx.createRadialGradient(600, centerY, 0, 600, centerY, 540);
  halo.addColorStop(0, award ? "rgba(236,183,97,.3)" : "rgba(140,190,229,.16)");
  halo.addColorStop(0.66, "rgba(91,145,202,.06)");
  halo.addColorStop(1, "rgba(91,145,202,0)");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Only read the local mark's geometry. No image or font requests during export.
  const svg = new DOMParser().parseFromString(bolt, "image/svg+xml").documentElement;
  const box = svg.viewBox.baseVal;
  ctx.save();
  ctx.fillStyle = ivory;
  ctx.translate(left - 2, 59);
  ctx.scale(42 / box.height, 42 / box.height);
  ctx.translate(-box.x, -box.y);
  ctx.fill(new Path2D(svg.querySelector("path").getAttribute("d")));
  ctx.restore();
  ctx.fillStyle = ivory;
  ctx.font = `600 32px ${sans}`;
  ctx.fillText("TokenTracker", left + 48, 91);
  ctx.textAlign = "right";
  ctx.fillStyle = gold;
  ctx.font = `26px ${eastAsian ? sans : mono}`;
  ctx.letterSpacing = "2px";
  const edition = tr(award ? "award.edition" : data.scope==="shared" ? "guest.title" : "award.year").toLocaleUpperCase(lang);
  ctx.fillText(`${data.year}  /  ${edition}`, right, 89, 700);

  function finish(stats) {
    ctx.textAlign = "left";
    stats.forEach(([x, label, value], i) => {
      const width = (stats[i + 1] ? stats[i + 1][0] - 30 : right) - x;
      ctx.letterSpacing = "0px";
      ctx.fillStyle = ivory;
      fit(value, width, 76, serif);
      ctx.fillText(value, x, 1287, width);
      ctx.fillStyle = soft;
      ctx.letterSpacing = eastAsian ? "1px" : "0px";
      fit(label, width, 24, sans);
      ctx.fillText(label, x, 1338, width);
    });

    ctx.fillStyle = "#313a44";
    ctx.fillRect(left, 1387, right - left, 1);
    ctx.letterSpacing = "0px";
    const name = Array.from((handle || "").trim().replace(/^@/, ""));
    const board = data.community;
    if (board?.rank) {
      const rank = tr("award.rank").toLocaleUpperCase(lang) + "   #" + pretty(board.rank);
      ctx.fillStyle = gold;
      ctx.font = `600 28px ${sans}`;
      ctx.fillText(rank, left, 1431, 370);
      ctx.font = `21px ${sans}`;
      ctx.fillStyle = soft;
      const date = new Date(board.to + "T00:00:00Z").toLocaleDateString(lang, {
        year:"numeric", month:"short", day:"numeric", timeZone:"UTC",
      });
      ctx.fillText(date, left, 1466, 370);
    }
    if (name.length) {
      const before = name.length;
      const maxWidth = board?.rank ? 280 : 600;
      ctx.font = `23px ${mono}`;
      ctx.fillStyle = gold;
      while (name.length && ctx.measureText("@" + name.join("") + "…").width > maxWidth) name.pop();
      ctx.fillText("@" + name.join("") + (name.length < before ? "…" : ""), board?.rank ? left+392 : left, 1449);
    }
    const signatureX = name.length || board?.rank ? right : 600;
    ctx.textAlign = name.length || board?.rank ? "right" : "center";
    ctx.fillStyle = ivory;
    ctx.font = `24px ${mono}`;
    ctx.fillText("www.tokentracker.cc", signatureX, 1431);
    ctx.fillStyle = soft;
    fit(tr("award.brand"), 345, 21, sans);
    ctx.fillText(tr("award.brand"), signatureX, 1466, 345);
    // Chrome defers PNG encoding on a still page. Keep frame callbacks active
    // only during encoding, without moving the artwork in reduced-motion mode.
    let frame;
    function tick() { frame = requestAnimationFrame(tick); }
    tick();
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG export failed")), "image/png");
    }).finally(() => cancelAnimationFrame(frame));
  }
  return { ctx, eastAsian, centerY, ivory, gold, soft, serif, mono, sans, left, right, fit, finish };
}

async function makePoster({ data, lang, handle, bolt, paint }) {
  const { ctx, centerY, ivory, gold, soft, serif, mono, left, finish } =
    posterSheet({ data, lang, handle, bolt }, false);
  const { tokens, conversations, active_days, sources, models } = data.totals;
  ctx.textAlign = "left";
  ctx.fillStyle = ivory;
  ctx.letterSpacing = "0px";
  const unitFont = `italic 60px ${serif}`;
  ctx.font = unitFont;
  const unit = tr("award.unit");
  const unitWidth = ctx.measureText(unit).width;
  ctx.letterSpacing = "-6px";
  ctx.font = `168px ${serif}`;
  const total = compact(tokens);
  const width = Math.min(780, ctx.measureText(total).width);
  const start = (ctx.canvas.width - width - 26 - unitWidth) / 2;
  ctx.fillText(total, start, 257, width);
  ctx.font = unitFont;
  ctx.letterSpacing = "0px";
  ctx.fillText(unit, start + width + 26, 253);

  // Match the opening dial: one mark per day, December at twelve o'clock.
  ctx.save();
  ctx.translate(600, centerY);
  paint(ctx, -351, -384, 748);
  const peak = Math.max(1, ...data.monthly);
  const maximum = Math.max(1, ...data.daily);
  const months = new Intl.DateTimeFormat(lang, { month: "short", timeZone:"UTC" });
  ctx.textAlign = "center";
  let day = 0;
  data.monthly.forEach((amount, i) => {
    const angle = (i + 1) * Math.PI / 6;
    const count = new Date(Date.UTC(data.year, i + 1, 0)).getUTCDate();
    const color = amount === peak ? gold : "#9dc9f1";
    ctx.save();
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.arc(0, 0, 346, -Math.PI / 2 - .25, -Math.PI / 2 + .25);
    ctx.strokeStyle = color;
    ctx.globalAlpha = .48;
    ctx.stroke();
    ctx.fillStyle = color;
    for (let j = 0; j < count; j++) {
      const strength = Math.sqrt(data.daily[day++] / maximum);
      ctx.save();
      ctx.rotate(((j + .5) / count - .5) * Math.PI / 6);
      ctx.globalAlpha = strength ? 0.5 + 0.5 * strength : 0.18;
      ctx.fillRect(-1, -354, 2, -3 - 37 * strength);
      ctx.restore();
    }
    ctx.restore();
    const x = Math.sin(angle) * 472;
    const y = -Math.cos(angle) * 432;
    ctx.font = `20px ${mono}`;
    ctx.fillStyle = amount === peak ? gold : soft;
    ctx.fillText(months.format(new Date(Date.UTC(data.year,i,1))).toLocaleUpperCase(lang), x, y - 6, 120);
    ctx.font = `24px ${mono}`;
    ctx.fillStyle = amount === peak ? gold : ivory;
    ctx.fillText(compact(amount), x, y + 24);
  });
  ctx.restore();

  return finish([
    [left, tr("award.chats"), pretty(conversations)],
    [390, tr("award.active"), pretty(active_days)],
    [603, tr("award.streak"), pretty(data.longest_streak.days)],
    [828, tr("award.tools"), pretty(sources)],
    [998, tr("award.models"), pretty(models)],
  ]);
}

// Keep the figures below the inscription distinct from the achievement itself.
function awardStats(data) {
  const { tokens, conversations, active_days, models, sources } = data.totals;
  const id = data.persona.id;
  return [
    id !== "token_titan" && [tr("award.total"), compact(tokens)],
    [tr("award.chats"), pretty(conversations)],
    !["frontier_explorer", "flow_crafter"].includes(id) && [tr("award.active"), pretty(active_days)],
    id !== "relentless_builder" && [tr("award.streak"), pretty(data.longest_streak.days)],
    id !== "frontier_explorer" && [tr("award.models"), pretty(models)],
    [tr("award.tools"), pretty(sources)],
  ].filter(Boolean);
}

async function makeAwardPoster({ data, lang, handle, bolt, paint, title, subtitle, reason }) {
  const { ctx, eastAsian, centerY, ivory, gold, soft, serif, mono, sans, left, right, fit, finish } =
    posterSheet({ data, lang, handle, bolt }, true);
  const span = right - left;
  ctx.save();
  paint(ctx, 180, centerY - 420, 840);
  ctx.restore();

  ctx.textAlign = "center";
  ctx.font = `24px ${mono}`;
  ctx.letterSpacing = "6px";
  ctx.fillStyle = gold;
  const inscription = subtitle.toLocaleUpperCase(lang);
  const offset = ctx.measureText(inscription).width / 2 + 35;
  ctx.fillText(inscription, 603, 944, span - 280);
  ctx.fillRect(600 - offset - 94, 935, 94, 1);
  ctx.fillRect(600 + offset, 935, 94, 1);

  ctx.fillStyle = ivory;
  ctx.letterSpacing = eastAsian ? "8px" : "-2px";
  fit(title, span, 132, serif);
  ctx.fillText(title, eastAsian ? 604 : 599, 1080, span);
  ctx.fillStyle = soft;
  ctx.letterSpacing = eastAsian ? "1px" : "0px";
  fit(reason, span, 33, sans);
  ctx.fillText(reason, 600, 1160, span);
  const stats = awardStats(data);
  return finish([left, 383, 692, 910].map((x, i) => [x, ...stats[i]]));
}
