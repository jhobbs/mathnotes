// Gray–Scott parameter presets, the parameter-map range, and random initial states.
//
//   u_t = Du ∇²u + u²v − (F + k) u      u: activator (drawn)
//   v_t = Dv ∇²v − u²v + F (1 − v)      v: substrate

export interface Preset {
  name: string;
  slug: string;   // stable name for links (?gs=coral)
  F: number;
  k: number;
  seeding?: Seeding;
}

// 'spots': round seeds (most presets). 'broken-fronts': seeds whose waves can only spread one way, so
// their free ends curl into spirals; round seeds in an excitable regime like Waves only send out closed
// rings, which annihilate when they meet, and the run dies out.
export type Seeding = 'spots' | 'broken-fronts';

// Widely used presets (Pearson 1993, Munafo's xmorphia, and common real-time demos).
export const PRESETS: Preset[] = [
  { name: 'Coral', slug: 'coral', F: 0.0545, k: 0.062 },
  { name: 'Mitosis (spots)', slug: 'mitosis', F: 0.0367, k: 0.0649 },
  { name: 'Solitons', slug: 'solitons', F: 0.030, k: 0.062 },
  { name: 'Mazes', slug: 'mazes', F: 0.029, k: 0.057 },
  { name: 'Worms', slug: 'worms', F: 0.078, k: 0.061 },
  { name: 'Holes', slug: 'holes', F: 0.039, k: 0.058 },
  { name: 'Chaos', slug: 'chaos', F: 0.026, k: 0.051 },
  { name: 'Chaos and holes', slug: 'chaos-and-holes', F: 0.034, k: 0.056 },
  { name: 'Moving spots', slug: 'moving-spots', F: 0.014, k: 0.054 },
  { name: 'Spots and loops', slug: 'spots-and-loops', F: 0.018, k: 0.051 },
  { name: 'Waves', slug: 'waves', F: 0.014, k: 0.045, seeding: 'broken-fronts' },
  { name: 'U-skate world', slug: 'u-skate', F: 0.062, k: 0.06093 },
  { name: 'Pulsating solitons', slug: 'pulsating-solitons', F: 0.025, k: 0.060 },
];

// Parameter map: F rises bottom → top, k rises left → right.
export interface MapRange {
  F0: number;
  F1: number;
  k0: number;
  k1: number;
}
export const MAP_RANGE: MapRange = { F0: 0.0, F1: 0.09, k0: 0.03, k1: 0.07 };

// k at which the uniform state u = 0, v = 1 gains a second equilibrium: (F + k)² = F / 4.
export function saddleNodeK(F: number): number {
  return Math.sqrt(Math.max(F, 0)) / 2 - F;
}

// Grid-line spacing: the largest 1, 2 or 5 × 10ⁿ that still gives at least four lines over the span.
export function niceStep(span: number): number {
  const e = Math.pow(10, Math.floor(Math.log10(span / 4)));
  return [5, 2, 1].map((m) => m * e).find((s) => s <= span / 4) ?? e;
}

// Small deterministic PRNG so a run can be reproduced from its seed.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * u = 0, v = 1 everywhere with ±1% noise, plus random seeds (u = 0.5, v = 0.25).
 * `comps` is 2 (RG texture) or 4 (RGBA fallback); u goes in the first channel, v in the second.
 * `density` scales the number of seeds (the parameter map seeds densely so every region gets a start).
 */
export function randomState(
  w: number, h: number, rand: () => number, density: number, comps: number, seeding: Seeding = 'spots',
): Float32Array {
  const data = new Float32Array(w * h * comps);
  for (let i = 0; i < w * h; i++) {
    data[i * comps] = 0.01 * rand();
    data[i * comps + 1] = 1 - 0.01 * rand();
    if (comps === 4) data[i * comps + 3] = 1;
  }
  if (seeding === 'broken-fronts') brokenFronts(data, w, h, comps, rand, density);
  else spots(data, w, h, comps, rand, density);
  return data;
}

/** Round seed discs. */
function spots(data: Float32Array, w: number, h: number, comps: number, rand: () => number, density: number): void {
  const n = Math.max(3, Math.round(density * (0.5 + 1.5 * rand()) * (w * h) / (120 * 120)));
  for (let s = 0; s < n; s++) {
    const r = 3 + 6 * rand();
    const cx = rand() * w;
    const cy = rand() * h;
    for (let y = Math.max(0, Math.floor(cy - r)); y < Math.min(h, Math.ceil(cy + r + 1)); y++) {
      for (let x = Math.max(0, Math.floor(cx - r)); x < Math.min(w, Math.ceil(cx + r + 1)); x++) {
        if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) {
          const i = (y * w + x) * comps;
          data[i] = 0.5;
          data[i + 1] = 0.25;
        }
      }
    }
  }
}

/**
 * Line segments of activator with depleted substrate (u = 0, v = 0.15) along one side: each segment's wave
 * can only travel away from the depleted side, and its two free ends curl into a pair of spirals.
 */
function brokenFronts(
  data: Float32Array, w: number, h: number, comps: number, rand: () => number, density: number,
): void {
  const n = Math.max(3, Math.round(density * (0.75 + 0.5 * rand()) * 6 * (w * h) / (512 * 320)));
  for (let s = 0; s < n; s++) {
    const len = 40 + 100 * rand();
    const cx = rand() * w;
    const cy = rand() * h;
    const th = rand() * Math.PI;
    const dx = Math.cos(th), dy = Math.sin(th);     // along the segment
    const nx = -dy, ny = dx;                         // across it; the depleted strip is on the + side
    const reach = len / 2 + 15;
    for (let y = Math.max(0, Math.floor(cy - reach)); y < Math.min(h, Math.ceil(cy + reach)); y++) {
      for (let x = Math.max(0, Math.floor(cx - reach)); x < Math.min(w, Math.ceil(cx + reach)); x++) {
        const px = x - cx, py = y - cy;
        if (Math.abs(px * dx + py * dy) >= len / 2) continue;
        const across = px * nx + py * ny;
        const i = (y * w + x) * comps;
        if (Math.abs(across) < 2.5) {
          data[i] = 0.5;
          data[i + 1] = 0.25;
        } else if (across > 2.5 && across < 14) {
          data[i] = 0;
          data[i + 1] = 0.15;
        }
      }
    }
  }
}
