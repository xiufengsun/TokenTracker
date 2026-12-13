import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { warmGlassShaders } from "./warmGlassShaders.js";

describe("parallel glass warm-up", () => {
  let gl;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("WebGL2RenderingContext", class {});
    gl = {
      VERTEX_SHADER: 1, FRAGMENT_SHADER: 2,
      getExtension: (name) => name === "KHR_parallel_shader_compile" ? { COMPLETION_STATUS_KHR: 99 } : null,
      createProgram: vi.fn(() => ({})), createShader: () => ({}),
      shaderSource: vi.fn(), compileShader: vi.fn(), attachShader: vi.fn(),
      deleteShader: vi.fn(), bindAttribLocation: vi.fn(), linkProgram: vi.fn(), flush: vi.fn(),
      isContextLost: () => false, deleteProgram: vi.fn(), getProgramParameter: vi.fn(() => false),
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(gl);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("submits both real shader pairs, yields and polls only the nonblocking status", async () => {
    const pending = warmGlassShaders(() => true);
    expect(gl.linkProgram).toHaveBeenCalledTimes(2);
    expect(gl.shaderSource).toHaveBeenCalledTimes(4);
    for (const [, source] of gl.shaderSource.mock.calls) expect(source).toMatch(/^#version 300 es/);
    expect(gl.deleteProgram).not.toHaveBeenCalled();
    gl.getProgramParameter.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(40);
    await pending;
    for (const [, mode] of gl.getProgramParameter.mock.calls) expect(mode).toBe(99);
    expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
    expect(gl.deleteShader).toHaveBeenCalledTimes(4);
  });

  it("stops polling when glass is switched off", async () => {
    let active = true;
    const pending = warmGlassShaders(() => active);
    active = false;
    await vi.advanceTimersByTimeAsync(40);
    await pending;
    expect(gl.deleteProgram).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not compile an extra program without the parallel extension", async () => {
    gl.getExtension = () => null;
    await warmGlassShaders(() => true);
    expect(gl.createProgram).not.toHaveBeenCalled();
  });
});
