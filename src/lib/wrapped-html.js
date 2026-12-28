"use strict";

const { formatCompact } = require("./wrapped-core");
const { normalizeWrappedLocale, wrappedLocales } = require("./wrapped-locale");
const messages = {
  ...require("./wrapped/i18n/film.json"),
  ...require("./wrapped/i18n/panels.json"),
  ...Object.fromEntries(Object.entries(require("./wrapped/i18n/awards.json"))
    .filter(([key]) => !/^award\.(?:reason|rule)\./.test(key))),
};
const languageNames = {
  en: "English", "zh-CN": "简体中文", "zh-TW": "繁體中文",
  ja: "日本語", ko: "한국어", de: "Deutsch", fr: "Français",
};
const { getWrappedBrands, brandNotice } = require("./wrapped-brands");
const { readFilmAssets, inlineEmblem } = require("./wrapped-assets");

// These files are shipped inside src/ on every platform. Inline them only
// at export, so browser JS, shaders and CSS can be edited without re-escaping.
const { styles, script } = readFilmAssets();

function serializeForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// Construct a share projection, never serialize account or leaderboard responses.
// A platform string may be a user-supplied hostname on an old client.
function socialData(w) {
  const count = value => Number.isSafeInteger(value) && value > 0 ? value : null;
  const source = value => typeof value === "string" && /^[a-z0-9][\w-]{0,63}$/i.test(value);
  const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
  const board = w.community;
  const tools = (board?.tools || []).filter(t => source(t.source) && count(t.tokens) && count(t.users))
    .slice(0, 3).map(({ source, tokens, users }) => ({ source, tokens, users }));
  if (w.scope === "shared") {
    // The guest edition can show the community's tools, never personal standings.
    const community = tools.length && date(board.to) ? { period: "total", to: board.to, tools } : null;
    return { scope: "shared", devices: [], account_sources: [], community };
  }
  const platforms = {
    darwin: "macOS", macintel: "macOS", macarm64: "macOS", osx: "macOS", mac: "macOS", macos: "macOS", ios: "iOS",
    win32: "Windows", win: "Windows", windows: "Windows", linux: "Linux",
    android: "Android", wsl: "WSL", freebsd: "FreeBSD",
  };
  const devices = (w.devices || []).filter(d => count(d.tokens)).map(d => {
    const key = String(d.platform || "").toLowerCase();
    return { platform: Object.hasOwn(platforms, key) ? platforms[key] : "Device", tokens: d.tokens };
  });
  const account_sources = (w.account_sources || [])
    .filter(d => ["cursor", "trae-cn", "capy"].includes(d.source) && count(d.tokens))
    .map(({ source, tokens }) => ({ source, tokens }));
  let community = null;
  if (board?.period === "total" && date(board.to)) {
    const rank = count(board.rank) && board.rank <= count(board.total_entries) ? board.rank : null;
    if (rank || tools.length) {
      community = {
        period: "total", from: date(board.from), to: date(board.to),
        total_entries: count(board.total_entries), rank, my_tokens: rank ? count(board.my_tokens) : null,
        peers: (board.peers || []).filter(p => count(p.rank) && count(p.total_tokens) && p.rank !== rank)
          .slice(0, 3).map(({ rank, total_tokens }) => ({ rank, total_tokens })),
        tools,
      };
    }
  }
  return { scope: w.scope === "account" ? "account" : "local", devices, account_sources, community,
    from: date(w.from), to: date(w.to) };
}

// The downloadable file needs neither the raw queue nor the full API result.
// In particular, drop account/profile suffixes, other years and per-day costs.
function filmData(w, resolveEmblem) {
  const year = Number.isInteger(w.year) ? w.year : new Date().getUTCFullYear();
  const start = Date.UTC(year, 0, 1);
  const daily = Array((Date.UTC(year + 1, 0, 1) - start) / 86400000).fill(0);
  for (const { day, tokens } of w.daily || []) {
    const idx = (Date.parse(day) - start) / 86400000;
    if (Number.isInteger(idx) && idx >= 0 && idx < daily.length) daily[idx] = tokens;
  }
  const totals = {};
  for (const key of [
    "tokens", "conversations", "active_days", "sources", "models", "output_tokens",
    "reasoning_output_tokens", "cache_hit_ratio", "cache_saved_usd", "estimated_cost_usd",
  ]) {
    if (w.scope === "shared" && key.endsWith("_usd")) continue;
    totals[key] = w.totals?.[key] ?? (key.endsWith("_usd") ? null : 0);
  }

  const values = (entries, n) => Array.from({ length: n }, (_, i) => entries?.[i]?.tokens || 0);
  const tz = w.scope === "shared" ? undefined : w.tz_offset_minutes || 0;
  return {
    year, totals, daily, ...socialData(w),
    asOf: new Date(Date.now() + (tz || 0) * 60000).toISOString().slice(0, 10),
    monthly: values(w.monthly, 12),
    weekday: values(w.weekday, 7),
    hourly: w.hourly?.length === 24 ? values(w.hourly, 24) : [],
    peakHour: w.peak_hour?.hour ?? null,
    tz,
    longest_streak: {
      days: w.longest_streak?.days || 0,
      from: w.longest_streak?.from || null,
      to: w.longest_streak?.to || null,
    },
    persona: {
      id: w.persona?.id,
      en: w.persona?.title_en,
      zh: w.persona?.title_zh,
      reasonEn: w.persona?.subtitle_en,
      reasonZh: w.persona?.subtitle_zh,
      reasons: w.persona?.reasons,
      order: w.persona?.order,
      tint: w.persona?.accent,
      emblem: resolveEmblem(w.persona?.id),
    },
    flows: (w.flows || []).map(({ source, model, tokens }) => ({
      source: source?.split("@")[0] || null,
      model: model?.split("/").pop() || null,
      tokens,
    })),
  };
}

function renderWrappedHtml(wrapped, opts = {}, resolveEmblem = inlineEmblem) {
  const data = filmData(wrapped || {}, resolveEmblem);
  const lang = normalizeWrappedLocale(opts.lang);
  const handle = data.scope !== "shared" && typeof opts.handle === "string" ? opts.handle.trim().slice(0, 48) : "";
  const brands = getWrappedBrands(data);
  const title = `TokenTracker Wrapped ${data.year} · ${formatCompact(data.totals.tokens)} tokens`;
  return `<!DOCTYPE html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>${title}</title>
<meta property="og:title" content="${title}">
<!-- ${brandNotice} -->
<style>${styles}</style>
</head>
<body>
<div id="exhibit">
  <header>
    <div class="wordmark">
      <button id="app-back" hidden><svg viewBox="0 0 24 24"><path d="M20 12H4m7-7-7 7 7 7"/></svg></button>
      <button id="brand" aria-haspopup="dialog"><span class="bolt">${brands.bolt}</span><span class="brand-name">TokenTracker</span></button>
      <span class="edition">Wrapped</span><select hidden id="years"></select>
    </div>
    <div class="tools">
      <button id="btn-audio"><svg viewBox="0 0 24 24"><path d="M3 10v4"/><path d="M7.5 6v12"/><path d="M12 3v18"/><path d="M16.5 7v10"/><path d="M21 10v4"/></svg></button>
      <button id="touch-auto" type="button"></button>
      <label class="language">
        <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></svg>
        <span aria-hidden="true"></span>
        <select id="btn-lang">${wrappedLocales.map(code =>
          `<option value="${code}" lang="${code}">${languageNames[code]}</option>`
        ).join("")}</select>
      </label>
      <button id="btn-quick-link" hidden aria-haspopup="dialog" aria-controls="link-dialog">
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M9 15l6-6m-4-3 2-2a5 5 0 0 1 7 7l-3 3m-4 4-2 2a5 5 0 0 1-7-7l3-3"/></svg><span></span>
      </button>
      <button id="btn-share" aria-expanded="false" aria-controls="menu">
        <svg viewBox="0 0 24 24"><path d="M12 15V3m-5 5 5-5 5 5M5 12H3v9h18v-9h-2"/></svg><span></span>
      </button>
      <div id="menu" hidden>
        <button id="btn-public-link" hidden aria-haspopup="dialog" aria-controls="link-dialog"></button>
        <button id="btn-sign-in-to-share" hidden></button>
        <button id="btn-png"></button>
        <button id="btn-award"></button>
        <button id="btn-html"></button>
        <button id="btn-copy"></button>
        <button id="btn-cmd"></button>
        <button id="app-awards" hidden></button>
        <button id="btn-about" aria-haspopup="dialog"></button>
        <p id="privacy"></p>
      </div>
    </div>
  </header>
  <main>
    <figure id="art">
      <canvas id="sculpture" aria-hidden="true"></canvas>
      <div id="dial"></div>
      <div id="calendar"></div>
      <div id="medal"></div>
      <figcaption></figcaption>
    </figure>
    <article id="stage" aria-live="polite"></article>
  </main>
  <footer>
    <button id="swipe-hint" type="button">
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m5 15 7-6 7 6"/></svg>
    </button>
    <button id="btn-auto"></button>
    <div id="index"></div>
    <nav id="rail"></nav>
    <div id="arrows">
      <button id="btn-prev"><svg viewBox="0 0 24 24"><path d="M20 12H4m7-7-7 7 7 7"/></svg></button>
      <button id="btn-next"><svg viewBox="0 0 24 24"><path d="M4 12h16m-7-7 7 7-7 7"/></svg></button>
    </div>
  </footer>
</div>
<dialog id="link-dialog" aria-labelledby="link-title" aria-describedby="link-notice">
  <button id="link-close" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
  <div class="about-sign"><span class="bolt">${brands.bolt}</span>TokenTracker<small>${data.year}</small></div>
  <h2 id="link-title"></h2>
  <p id="link-notice"></p>
  <div class="link-field">
    <input id="link-url" type="url" dir="ltr" readonly hidden />
    <a id="link-preview" hidden target="_blank" rel="noopener noreferrer"></a>
  </div>
  <p id="link-status" role="status"></p>
  <div class="link-actions">
    <button id="link-create" hidden></button>
    <button id="link-copy" hidden></button>
    <button id="link-update" hidden></button>
    <button id="link-revoke" hidden></button>
    <button id="link-confirm" hidden></button>
    <button id="link-cancel" hidden></button>
    <button id="link-retry" hidden></button>
  </div>
</dialog>
<dialog id="about" aria-labelledby="about-title">
  <button id="about-close" type="button"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
  <div class="about-sign"><span class="bolt">${brands.bolt}</span>TokenTracker<small>MIT</small></div>
  <h2 id="about-title"></h2>
  <div class="horizon" aria-hidden="true">
    <svg viewBox="0 0 310 26">
      <path d="M0 13h310" stroke="currentColor" opacity=".26"/>
      ${Array.from({length:21}, (_, i) => {
        const h = i%10===0 ? 10 : i%5===0 ? 6 : 3;
        return `<path stroke="currentColor" opacity="${i%10===0 ? 1 : .48}" d="M${i*15.5} ${13-h}v${h*2}"/>`;
      }).join("")}
      <circle class="horizon-spark" r="2.3" cy="13" fill="currentColor"/>
    </svg>
    <div class="horizon-labels"><span>${data.year}</span><span>${data.year+10}</span><span>${data.year+20}</span></div>
  </div>
  <p id="about-privacy"></p>
  <p id="about-keep"></p>
  <div class="about-links"></div>
</dialog>
<div id="toast" role="status"></div>
<script>
window.__TOKENTRACKER_WRAPPED__ = ${serializeForScript({ data, lang, handle, brands, startAtAward: !!opts.startAtAward })};
</script>
<script>
(function() {
"use strict";
const locales = ${serializeForScript(wrappedLocales)};
const messages = ${serializeForScript(messages)};
${script}
})();
</script>
</body>
</html>`;
}

module.exports = { renderWrappedHtml, serializeForScript };
