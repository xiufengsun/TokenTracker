import { build } from "esbuild";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const lib = fileURLToPath(new URL("../../src/lib/", import.meta.url));
const browserEntry = fileURLToPath(new URL("./wrapped-browser.mjs", import.meta.url));
const bundleId = "virtual:wrapped-bundle";

// Keep the CommonJS implementation shared with the CLI without bundling the
// queue reader, pricing tables or Node's filesystem into the dashboard.
export function wrappedRuntimePlugin() {
  return {
    name: "tokentracker-wrapped-runtime",
    resolveId(id) {
      if (id === "virtual:wrapped-runtime") return browserEntry;
      if (id === bundleId) return "\0" + bundleId;
      return null;
    },
    async load(id) {
      if (id !== "\0" + bundleId) return null;
      const { readFilmAssets } = require(path.join(lib, "wrapped-assets.js"));
      const { listAnnualCatalog } = require(path.join(lib, "wrapped-awards.js"));
      const assets = readFilmAssets((file) => this.addWatchFile(file));
      const result = await build({
        absWorkingDir: lib,
        stdin: {
          contents: `
            export { aggregateAccountWrapped } from "./wrapped-account.js";
            export { renderWrappedHtml } from "./wrapped-html.js";
          `,
          resolveDir: lib,
        },
        format: "esm",
        platform: "browser",
        target: "es2020",
        bundle: true,
        write: false,
        metafile: true,
        plugins: [{
          name: "wrapped-static-assets",
          setup(builder) {
            builder.onLoad({ filter: /wrapped-assets\.js$/ }, () => ({
              contents: `module.exports.readFilmAssets = () => (${JSON.stringify(assets)});`,
            }));
          },
        }],
      });
      for (const name of Object.keys(result.metafile.inputs)) {
        if (name !== "<stdin>") this.addWatchFile(path.join(lib, name));
      }
      this.addWatchFile(path.join(lib, "wrapped-awards.js"));
      this.addWatchFile(path.join(lib, "wrapped/emblems.json"));
      return result.outputFiles[0].text + `\nexport const annualCatalog = ${JSON.stringify(listAnnualCatalog())};`;
    },
  };
}
