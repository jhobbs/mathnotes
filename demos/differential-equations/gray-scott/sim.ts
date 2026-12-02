// WebGL2 Gray–Scott solver.
//
// One explicit Euler step per fragment-shader pass over a float texture (u in R, v in G), ping-ponged
// between two textures; many passes per animation frame. Pixel units (h = 1, dt = 1) with the 9-point
// isotropic Laplacian (edges 0.2, corners 0.05, centre −1) and Du = 0.5, Dv = 1: stable for explicit
// Euler, and round patterns stay round instead of lining up with the grid.

import type { MapRange } from './presets';

const VERT = `#version 300 es
out vec2 uv;
void main() {                       // one triangle covering the viewport
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = p;
  gl_Position = vec4(2.0 * p - 1.0, 0.0, 1.0);
}`;

const HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
`;

// Bilinear sampling by hand: float textures are not guaranteed to be filterable.
const SAMPLE = `
vec2 sampleState(sampler2D s, vec2 t) {
  ivec2 size = textureSize(s, 0);
  vec2 x = t * vec2(size) - 0.5;
  ivec2 i = ivec2(floor(x));
  vec2 f = x - floor(x);
  ivec2 m = size - 1;
  vec2 a = texelFetch(s, clamp(i, ivec2(0), m), 0).rg;
  vec2 b = texelFetch(s, clamp(i + ivec2(1, 0), ivec2(0), m), 0).rg;
  vec2 c = texelFetch(s, clamp(i + ivec2(0, 1), ivec2(0), m), 0).rg;
  vec2 d = texelFetch(s, clamp(i + ivec2(1, 1), ivec2(0), m), 0).rg;
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}
`;

const STEP = HEADER + `
uniform sampler2D state;
uniform vec2 FK;
uniform int mapMode;          // 1: F and k vary over the grid (parameter map)
uniform vec4 mapRange;        // F0, F1 (bottom -> top), k0, k1 (left -> right)
uniform int periodic;
uniform vec3 brush;           // x, y in grid cells, radius (<= 0: off)
uniform int brushMode;        // +1 add activator, -1 erase
uniform int advance;          // 0: apply the brush only (paused), 1: also take an Euler step
out vec4 outv;

ivec2 P, S;
vec2 at(int dx, int dy) {
  ivec2 q = P + ivec2(dx, dy);
  q = (periodic == 1) ? (q + S) % S : clamp(q, ivec2(0), S - 1);
  return texelFetch(state, q, 0).rg;
}

void main() {
  S = textureSize(state, 0);
  P = ivec2(gl_FragCoord.xy);
  vec2 c = at(0, 0);
  vec2 lap = 0.2 * (at(1, 0) + at(-1, 0) + at(0, 1) + at(0, -1))
           + 0.05 * (at(1, 1) + at(-1, 1) + at(1, -1) + at(-1, -1)) - c;
  vec2 fk = (mapMode == 1)
      ? vec2(mix(mapRange.x, mapRange.y, gl_FragCoord.y / float(S.y)),
             mix(mapRange.z, mapRange.w, gl_FragCoord.x / float(S.x)))
      : FK;
  float u = c.r, v = c.g, uuv = u * u * v;
  float un = u, vn = v;
  if (advance == 1) {
    un = u + 0.5 * lap.r + uuv - (fk.x + fk.y) * u;
    vn = v + 1.0 * lap.g - uuv + fk.x * (1.0 - v);
  }
  if (brush.z > 0.0 && distance(gl_FragCoord.xy, brush.xy) < brush.z) {
    if (brushMode > 0) { un = 0.5; vn = 0.25; } else { un = 0.0; vn = 1.0; }
  }
  outv = vec4(clamp(vec2(un, vn), 0.0, 1.0), 0.0, 1.0);
}`;

const SHOW = HEADER + SAMPLE + `
uniform sampler2D state;
uniform sampler2D lut;
uniform float scale;
uniform int overlay;          // 1: parameter-map grid lines and the saddle-node curve
uniform vec4 mapRange;
uniform vec2 gridStep;
uniform vec3 overlayColor;
in vec2 uv;
out vec4 colour;
void main() {
  float u = sampleState(state, uv).r;
  vec3 c = texture(lut, vec2(clamp(u / scale, 0.0, 1.0), 0.5)).rgb;
  if (overlay == 1) {
    vec2 fk = vec2(mix(mapRange.x, mapRange.y, uv.y), mix(mapRange.z, mapRange.w, uv.x));
    vec2 g = abs(fract(fk / gridStep + 0.5) - 0.5) * gridStep / max(fwidth(fk), vec2(1e-12));
    c = mix(c, overlayColor, 0.3 * (1.0 - smoothstep(0.0, 0.8, min(g.x, g.y))));
    float d = abs(fk.y - (0.5 * sqrt(max(fk.x, 0.0)) - fk.x)) / max(fwidth(fk.y), 1e-12);
    c = mix(c, overlayColor, 0.9 * (1.0 - smoothstep(0.5, 1.5, d)));
  }
  colour = vec4(c, 1.0);
}`;

// u, downsampled into an 8-bit texture for the automatic colour scale (8 bits is plenty for that).
const PROBE = HEADER + SAMPLE + `
uniform sampler2D state;
in vec2 uv;
out vec4 colour;
void main() { colour = vec4(clamp(sampleState(state, uv).r, 0.0, 1.0), 0.0, 0.0, 1.0); }`;

// Carries the pattern over to a grid of a different size.
const RESAMPLE = HEADER + SAMPLE + `
uniform sampler2D old;
in vec2 uv;
out vec4 outv;
void main() { outv = vec4(sampleState(old, uv), 0.0, 1.0); }`;

interface FloatFormat {
  internal: number;
  format: number;
  comps: number;
}

export interface StepParams {
  F: number;
  k: number;
  map: MapRange | null;
  periodic: boolean;
  brush: [number, number, number];
  brushMode: number;
  advance: boolean;     // false: apply the brush without advancing time (painting while paused)
}

export interface ProbeStats {
  max: number;    // largest u in the coarse sample
  std: number;    // spread of u (≈ 0 when the field has gone uniform)
  seq: number;    // increases with every completed sample
}

export interface DrawParams {
  scale: number;
  map: MapRange | null;
  gridStep: [number, number];
  overlayColor: [number, number, number];
}

type Uniforms = Record<string, WebGLUniformLocation | null>;

const PROBE_W = 64;
const PROBE_H = 40;

export class GrayScottGL {
  readonly gl: WebGL2RenderingContext;
  readonly comps: number;
  width = 0;
  height = 0;

  private fmt: FloatFormat;
  private vao: WebGLVertexArrayObject;
  private progs: Record<'step' | 'show' | 'probe' | 'resample', { prog: WebGLProgram; u: Uniforms }>;
  private tex: WebGLTexture[] = [];
  private fbo: WebGLFramebuffer[] = [];
  private lut: WebGLTexture;
  private probeTex: WebGLTexture;
  private probeFbo: WebGLFramebuffer;
  private probeBuf = new Uint8Array(PROBE_W * PROBE_H * 4);
  private probePbo: WebGLBuffer;
  private probeSync: WebGLSync | null = null;
  private lastProbe: ProbeStats | null = null;
  private probeSeq = 0;

  /** Returns the solver, or a message saying why this browser can't run it. */
  static create(canvas: HTMLCanvasElement): GrayScottGL | string {
    const gl = canvas.getContext('webgl2', { antialias: false, depth: false, preserveDrawingBuffer: false });
    if (!gl) return 'This demo needs WebGL2, which this browser does not provide.';
    const fmt = pickFloatFormat(gl);
    if (!fmt) return 'This demo needs floating-point render targets, which this GPU or browser does not provide.';
    return new GrayScottGL(gl, fmt);
  }

  private constructor(gl: WebGL2RenderingContext, fmt: FloatFormat) {
    this.gl = gl;
    this.fmt = fmt;
    this.comps = fmt.comps;
    this.vao = gl.createVertexArray()!;
    const names: Record<'step' | 'show' | 'probe' | 'resample', [string, string[]]> = {
      step: [STEP, ['state', 'FK', 'mapMode', 'mapRange', 'periodic', 'brush', 'brushMode', 'advance']],
      show: [SHOW, ['state', 'lut', 'scale', 'overlay', 'mapRange', 'gridStep', 'overlayColor']],
      probe: [PROBE, ['state']],
      resample: [RESAMPLE, ['old']],
    };
    this.progs = {} as typeof this.progs;
    for (const key of Object.keys(names) as Array<keyof typeof names>) {
      const [src, uniforms] = names[key];
      const prog = link(gl, VERT, src);
      const u: Uniforms = {};
      for (const n of uniforms) u[n] = gl.getUniformLocation(prog, n);
      this.progs[key] = { prog, u };
    }
    this.lut = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    setParams(gl, gl.LINEAR);
    this.probeTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.probeTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, PROBE_W, PROBE_H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    setParams(gl, gl.NEAREST);
    this.probeFbo = gl.createFramebuffer()!;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.probeTex, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.probePbo = gl.createBuffer()!;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.probePbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, this.probeBuf.byteLength, gl.STREAM_READ);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  }

  /** (Re)allocates the grid; an existing pattern is resampled onto the new grid. */
  resize(w: number, h: number): void {
    if (w === this.width && h === this.height) return;
    const gl = this.gl;
    const tex: WebGLTexture[] = [];
    const fbo: WebGLFramebuffer[] = [];
    for (let i = 0; i < 2; i++) {
      const t = gl.createTexture()!;
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texImage2D(gl.TEXTURE_2D, 0, this.fmt.internal, w, h, 0, this.fmt.format, gl.FLOAT, null);
      setParams(gl, gl.NEAREST);
      const f = gl.createFramebuffer()!;
      gl.bindFramebuffer(gl.FRAMEBUFFER, f);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
      tex.push(t);
      fbo.push(f);
    }
    if (this.tex.length) {
      const { prog, u } = this.progs.resample;
      gl.useProgram(prog);
      gl.bindVertexArray(this.vao);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo[0]);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
      gl.uniform1i(u.old, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.releaseGrid();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.tex = tex;
    this.fbo = fbo;
    this.width = w;
    this.height = h;
  }

  /** Replaces the state; data holds `comps` floats per cell, u first, v second. */
  upload(data: Float32Array): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, this.width, this.height, this.fmt.format, gl.FLOAT, data);
  }

  setColormap(rgba: Uint8Array): void {
    const gl = this.gl;
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
  }

  step(n: number, p: StepParams): void {
    const gl = this.gl;
    const { prog, u } = this.progs.step;
    gl.useProgram(prog);
    gl.bindVertexArray(this.vao);
    gl.viewport(0, 0, this.width, this.height);
    gl.uniform2f(u.FK, p.F, p.k);
    gl.uniform1i(u.mapMode, p.map ? 1 : 0);
    const m = p.map ?? { F0: 0, F1: 0, k0: 0, k1: 0 };
    gl.uniform4f(u.mapRange, m.F0, m.F1, m.k0, m.k1);
    gl.uniform1i(u.periodic, p.periodic ? 1 : 0);
    gl.uniform3f(u.brush, p.brush[0], p.brush[1], p.brush[2]);
    gl.uniform1i(u.brushMode, p.brushMode);
    gl.uniform1i(u.advance, p.advance ? 1 : 0);
    gl.uniform1i(u.state, 0);
    gl.activeTexture(gl.TEXTURE0);
    for (let i = 0; i < n; i++) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo[1]);
      gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      this.tex.reverse();
      this.fbo.reverse();
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  draw(canvasW: number, canvasH: number, p: DrawParams): void {
    const gl = this.gl;
    const { prog, u } = this.progs.show;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvasW, canvasH);
    gl.useProgram(prog);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.lut);
    gl.uniform1i(u.state, 0);
    gl.uniform1i(u.lut, 1);
    gl.uniform1f(u.scale, p.scale);
    gl.uniform1i(u.overlay, p.map ? 1 : 0);
    const m = p.map ?? { F0: 0, F1: 1, k0: 0, k1: 1 };
    gl.uniform4f(u.mapRange, m.F0, m.F1, m.k0, m.k1);
    gl.uniform2f(u.gridStep, p.gridStep[0], p.gridStep[1]);
    gl.uniform3f(u.overlayColor, p.overlayColor[0], p.overlayColor[1], p.overlayColor[2]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Statistics of u on a coarse sample of the grid (colour scale, and spotting a run that died out),
   * or null before the first result. The read-back is asynchronous (pixel-pack buffer + fence), so the
   * GPU never stalls waiting for it: each call collects a finished sample if there is one and starts the next.
   */
  probe(): ProbeStats | null {
    const gl = this.gl;
    if (this.probeSync) {
      const status = gl.getSyncParameter(this.probeSync, gl.SYNC_STATUS);
      if (status !== gl.SIGNALED) return this.lastProbe;
      gl.deleteSync(this.probeSync);
      this.probeSync = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.probePbo);
      gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, this.probeBuf);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      let max = 0;
      let sum = 0;
      let sumSq = 0;
      const n = this.probeBuf.length / 4;
      for (let i = 0; i < this.probeBuf.length; i += 4) {
        const x = this.probeBuf[i] / 255;
        max = Math.max(max, x);
        sum += x;
        sumSq += x * x;
      }
      const mean = sum / n;
      this.lastProbe = { max, std: Math.sqrt(Math.max(0, sumSq / n - mean * mean)), seq: ++this.probeSeq };
    }
    const { prog, u } = this.progs.probe;
    gl.useProgram(prog);
    gl.bindVertexArray(this.vao);
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.probeFbo);
    gl.viewport(0, 0, PROBE_W, PROBE_H);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.tex[0]);
    gl.uniform1i(u.state, 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, this.probePbo);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, this.probeBuf.byteLength, gl.STREAM_READ);
    gl.readPixels(0, 0, PROBE_W, PROBE_H, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    this.probeSync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    return this.lastProbe;
  }

  dispose(): void {
    const gl = this.gl;
    this.releaseGrid();
    for (const { prog } of Object.values(this.progs)) gl.deleteProgram(prog);
    gl.deleteTexture(this.lut);
    gl.deleteTexture(this.probeTex);
    gl.deleteFramebuffer(this.probeFbo);
    gl.deleteBuffer(this.probePbo);
    if (this.probeSync) gl.deleteSync(this.probeSync);
    gl.deleteVertexArray(this.vao);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }

  private releaseGrid(): void {
    for (const t of this.tex) this.gl.deleteTexture(t);
    for (const f of this.fbo) this.gl.deleteFramebuffer(f);
    this.tex = [];
    this.fbo = [];
  }
}

function setParams(gl: WebGL2RenderingContext, filter: number): void {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
}

/** RG32F where float rendering is supported, else RGBA16F (half float is enough for Gray–Scott at dt = 1). */
function pickFloatFormat(gl: WebGL2RenderingContext): FloatFormat | null {
  const hasFloat = !!gl.getExtension('EXT_color_buffer_float');
  const hasHalf = !!gl.getExtension('EXT_color_buffer_half_float');
  const candidates: FloatFormat[] = [];
  if (hasFloat) candidates.push({ internal: gl.RG32F, format: gl.RG, comps: 2 });
  if (hasFloat || hasHalf) candidates.push({ internal: gl.RGBA16F, format: gl.RGBA, comps: 4 });
  for (const c of candidates) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, c.internal, 4, 4, 0, c.format, gl.FLOAT, null);
    const f = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(f);
    gl.deleteTexture(t);
    if (ok) return c;
  }
  return null;
}

function link(gl: WebGL2RenderingContext, vsrc: string, fsrc: string): WebGLProgram {
  const compile = (type: number, src: string): WebGLShader => {
    const s = gl.createShader(type)!;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
      throw new Error('Gray–Scott shader failed to compile: ' + gl.getShaderInfoLog(s));
    }
    return s;
  };
  const prog = gl.createProgram()!;
  gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsrc));
  gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsrc));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    throw new Error('Gray–Scott shader failed to link: ' + gl.getProgramInfoLog(prog));
  }
  return prog;
}
