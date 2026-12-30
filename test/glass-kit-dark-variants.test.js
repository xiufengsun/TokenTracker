const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const dashboard = path.join(__dirname, "..", "dashboard");
const source = path.join(dashboard, "src/ui/foundation/glass-utilities.css");
const DARK = /:where\(\.dark,\s*\.dark \*\)/;

// The `@layer tt-kit` block, with nested at-rules, and everything after it.
function splitKitLayer(css) {
  const start = css.search(/@layer tt-kit\s*\{/);
  assert.ok(start >= 0, "the kit utilities are layered");
  let depth = 0;
  for (let i = css.indexOf("{", start); i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return [css.slice(start, i + 1), css.slice(i + 1)];
  }
  throw new Error("unterminated tt-kit layer");
}

async function compile(env) {
  const previous = process.env.NODE_ENV;
  const cwd = process.cwd();
  process.env.NODE_ENV = env;
  process.chdir(dashboard);
  try {
    for (const id of Object.keys(require.cache)) {
      if (id.includes(`${path.sep}@tailwindcss${path.sep}`) || id.endsWith("postcss.config.cjs")) delete require.cache[id];
    }
    const postcss = require(path.join(dashboard, "node_modules/postcss"));
    const { plugins } = require(path.join(dashboard, "postcss.config.cjs"));
    const result = await postcss(plugins).process(fs.readFileSync(source, "utf8"), { from: source });
    return result.css;
  } finally {
    process.chdir(cwd);
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  }
}

// Tailwind 4 minifies its output when NODE_ENV is production (every
// `vite build`), so check both spellings of the dark variant.
for (const env of ["development", "production"]) {
  test(`kit dark variants are unlayered so they beat the app's Tailwind 3 (${env})`, { skip: !fs.existsSync(path.join(dashboard, "node_modules/postcss")) && "dashboard dependencies are not installed" }, async () => {
    const [layer, rest] = splitKitLayer(await compile(env));
    assert.doesNotMatch(layer, DARK, "a layered dark: rule loses to an unlayered light utility");
    assert.match(rest, /\.dark\\:bg-neutral-700:where\(\.dark,\s*\.dark \*\)/, "the tab highlight's dark fill is emitted");
    assert.match(rest, /@media\s*\(hover:\s*hover\)\s*\{[^}]*dark\\:hover\\:text-white/, "hover variants keep their media query");
  });
}
