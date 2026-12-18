// Shared by every scene, both prints and the text exported to the clipboard.
let lang = window.__TOKENTRACKER_WRAPPED__.lang;
function tr(key, params) {
  const template = messages[key][locales.indexOf(lang)];
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name]));
}

const isEastAsian = () => /^(zh|ja|ko)/.test(lang);
const pretty = n => n.toLocaleString(lang);
const percentage = (ratio, digits = 1) => ratio.toLocaleString(lang, {
  style: "percent", maximumFractionDigits: digits, minimumFractionDigits: digits,
});
const usd = n => n == null ? tr("unit.unpriced") : n.toLocaleString(lang, {
  style: "currency", currency: "USD", currencyDisplay: "narrowSymbol",
  minimumFractionDigits: 0, maximumFractionDigits: n >= 1000 ? 0 : 2,
});

// Preserve the dashboard's K/M/B/T scale across locales, including the
// year-to-year comparison on printed cards. Localize the decimal separator.
function compact(n) {
  const magnitude = Math.min(4, Math.floor(Math.log10(Math.max(1,Math.abs(n))) / 3));
  const value = n / 1000 ** magnitude;
  if (magnitude < 4 && Math.abs(value) >= 999.995) return compact(Math.sign(n)*1000**(magnitude+1));
  return value.toLocaleString(lang,{maximumFractionDigits:2}) + ["","K","M","B","T"][magnitude];
}
const monthLabel = (index, style = "short") =>
  new Date(Date.UTC(2024,index,1)).toLocaleDateString(lang,{month:style,timeZone:"UTC"});
function weekdayLabel(i, style="long") {
  const label = new Date(Date.UTC(2023,0,i+1)).toLocaleDateString(lang,{weekday:style,timeZone:"UTC"});
  return style==="long" ? label[0].toLocaleUpperCase(lang)+label.slice(1) : label;
}
function countLabel(n, unit) {
  if (["en","fr","de"].includes(lang) && new Intl.PluralRules(lang).select(n)==="one") {
    const word = {
      en: { tool:"tool", model:"model", device:"device", user:"user", conversation:"conversation", day:"day", "active day":"active day" },
      fr: { tool:"outil", model:"modèle", device:"appareil", user:"personne", conversation:"conversation", day:"jour", "active day":"jour actif" },
      de: { tool:"Tool", model:"Modell", device:"Gerät", user:"Nutzer", conversation:"Gespräch", day:"Tag", "active day":"aktiver Tag" },
    };
    return pretty(n) + " " + word[lang][unit];
  }
  return tr("unit."+unit,{ n:pretty(n) });
}
