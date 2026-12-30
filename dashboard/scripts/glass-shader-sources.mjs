// Integration points for the pinned kit. Reuse its GLSL strings for parallel
// warm-up and observe context loss directly on its detached canvas.
// Never intercept document.createElement or WebGL calls on unrelated charts.
export function glassShaderSources() {
  return {
    name: "tokentracker-glass-renderers",
    enforce: "pre",
    transform(source, id) {
      if (!/\/vendor\/components\/liquid-glass\/engine\.ts$/.test(id)) return null;
      const canvas = "const glCanvas = document.createElement('canvas')";
      if (!source.includes(canvas)) this.error("Update the Liquid Glass canvas observer for " + id);
      const watched = source.replace(canvas, canvas + '\n  observeGlassCanvas(glCanvas, "surface")');
      return {
        code: watched + '\nimport { observeGlassCanvas } from "@/ui/foundation/glass-health.js";\nexport { VERTEX, FRAGMENT };\n',
        map: null,
      };
    },
  };
}
