import * as surface from "@/components/liquid-glass/engine";
import * as controls from "@/components/liquid-glass/controls/glass/runtime";

// The kit checks LINK_STATUS synchronously on first mount. On a cold Windows
// driver that can block the whole UI for seconds. Let the driver compile the
// exact same programs in parallel while the original controls stay usable.
// Program cache reuse is an optimization, never a prerequisite for rendering.
export async function warmGlassShaders(isCurrent) {
  if (!window.WebGL2RenderingContext) return;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const gl = canvas.getContext("webgl2", { antialias: false, depth: false, stencil: false });
  if (!gl) return;
  const programs = [];
  try {
    const parallel = gl.getExtension("KHR_parallel_shader_compile");
    if (!parallel) return;
    for (const [sources, attributes] of [[surface, []], [controls, ["aPos", "aUv"]]]) {
      const program = gl.createProgram();
      if (!program) return;
      programs.push(program);
      for (const [type, source] of [[gl.VERTEX_SHADER, sources.VERTEX], [gl.FRAGMENT_SHADER, sources.FRAGMENT]]) {
        const shader = gl.createShader(type);
        if (!shader) return;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
        gl.deleteShader(shader);
      }
      attributes.forEach((name, index) => gl.bindAttribLocation(program, index, name));
      gl.linkProgram(program);
    }
    gl.flush();
    const deadline = performance.now() + 30_000;
    while (isCurrent() && !gl.isContextLost() && performance.now() < deadline &&
      programs.some(program => !gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR))) {
      await new Promise(resolve => window.setTimeout(resolve, 32));
    }
  } finally {
    for (const program of programs) gl.deleteProgram(program);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
  }
}
