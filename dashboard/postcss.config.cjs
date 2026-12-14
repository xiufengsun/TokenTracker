const postcss = require("postcss");
const classic = postcss([require("tailwindcss-classic")()]);
const glass = postcss([require("@tailwindcss/postcss")()]);

// Keep the existing dashboard's preflight and utilities (including older
// WKWebViews). Only the unmodified Liquid Glass components target Tailwind 4.
module.exports = {
  plugins: [
    {
      postcssPlugin: "tokentracker-tailwind",
      async Once(root, { result }) {
        const file = result.opts.from;
        if (!file?.endsWith("styles.css") && !file?.endsWith("glass-utilities.css")) return;
        const compiler = file.endsWith("glass-utilities.css") ? glass : classic;
        const output = await compiler.process(root, result.opts);
        result.messages.push(...output.messages);
        if (compiler !== glass) return;

        // Both Tailwind versions supply transform utilities and internal
        // variable names. A v4 translate plus v3 transform doubles offsets
        // on unrelated content (including the landing page counter).
        const host = ":is([data-glass-host],[data-glass-popup],.tt-glass-switch,.tt-glass-checkbox,.tt-glass-select,.tt-glass-actions)";
        const onlyKit = ":where(" + host + "," + host + " *)";
        root.walkAtRules("layer", (layer) => {
          if (layer.params !== "tt-kit") return;
          layer.walkRules((rule) => {
            if (rule.selector.startsWith(".")) rule.selector = onlyKit + rule.selector;
          });
        });
        // @property registrations are document-wide even inside a layer.
        const namespace = (css) => css.replaceAll("--tw-", "--tt-kit-");
        root.walkDecls((decl) => {
          decl.prop = namespace(decl.prop);
          decl.value = namespace(decl.value);
        });
        root.walkAtRules("property", (rule) => { rule.params = namespace(rule.params); });

        // The kit's dark variants must beat the app's unlayered Tailwind 3
        // utilities and preflight border colour, as they would with one
        // Tailwind. Otherwise a kit input keeps `bg-white/70` in dark mode.
        // Unlayered, their (0,1,0) selector still loses to the app's own
        // `dark:` classes passed through `className`.
        // Production builds minify the selector (no space after the comma),
        // and hover variants sit inside `@media (hover: hover)`.
        const darkVariant = /:where\(\.dark,\s*\.dark \*\)/;
        root.walkAtRules("layer", (layer) => {
          if (layer.params !== "tt-kit") return;
          const dark = [];
          layer.walkRules((rule) => { if (darkVariant.test(rule.selector)) dark.push(rule); });
          for (const rule of dark) {
            // Keep any @media / @supports wrapper between the rule and the layer.
            let moved = rule.clone();
            for (let parent = rule.parent; parent !== layer; parent = parent.parent) {
              moved = parent.clone({ nodes: [] }).append(moved);
            }
            root.append(moved);
            let parent = rule.parent;
            rule.remove();
            while (parent !== layer && !parent.nodes.length) {
              const next = parent.parent;
              parent.remove();
              parent = next;
            }
          }
        });
      },
    },
    require("autoprefixer")(),
  ],
};
