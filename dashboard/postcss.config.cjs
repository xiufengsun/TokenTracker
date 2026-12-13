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
      },
    },
    require("autoprefixer")(),
  ],
};
