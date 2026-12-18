import { annualCatalog, renderWrappedHtml as render } from "virtual:wrapped-bundle";

export { annualCatalog, aggregateAccountWrapped } from "virtual:wrapped-bundle";

// Reuse AnnualCoin's emitted WebP URLs. Only the chosen relief is read while
// assembling the file. The exported film never needs the dashboard again.
const artwork = import.meta.glob("../../src/lib/wrapped/artwork/*.webp", {
  eager: true,
  import: "default",
  query: "?no-inline",
});

async function loadEmblem(id) {
  const emblem = annualCatalog.find((item) => item.id === id)?.emblem;
  if (!emblem?.path?.endsWith(".webp")) return emblem;
  const { path, ...bounds } = emblem;
  const url = artwork[`../../src/lib/wrapped/artwork/${path}`];
  if (!url) throw new Error("Missing Wrapped artwork");
  const response = await fetch(url, { credentials: "omit" });
  if (!response.ok) throw new Error(`Unable to load Wrapped artwork (HTTP ${response.status})`);
  const blob = await response.blob();
  const src = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { ...bounds, src };
}

export async function renderWrappedHtml(summary, options) {
  const emblem = await loadEmblem(summary?.persona?.id);
  return render(summary, options, () => emblem);
}
