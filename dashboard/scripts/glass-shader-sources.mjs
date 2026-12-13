// Integration points for the pinned kit. Reuse its GLSL strings for parallel
// warm-up and observe context loss directly on the two detached canvases.
// Never intercept document.createElement or WebGL calls on unrelated charts.
export function glassShaderSources() {
  return {
    name: "tokentracker-glass-renderers",
    enforce: "pre",
    transform(source, id) {
      const match = /\/vendor\/components\/liquid-glass\/(engine|controls\/glass\/runtime)\.ts$/.exec(id);
      if (!match) return null;
      const renderer = match[1] === "engine" ? "surface" : "controls";
      const canvas = "const glCanvas = document.createElement('canvas')";
      if (!source.includes(canvas)) this.error("Update the Liquid Glass canvas observer for " + id);
      const watched = source.replace(canvas, canvas + '\n  observeGlassCanvas(glCanvas, "' + renderer + '")');
      return {
        code: watched + '\nimport { observeGlassCanvas } from "@/ui/foundation/glass-health.js";\nexport { VERTEX, FRAGMENT };\n',
        map: null,
      };
    },
  };
}
