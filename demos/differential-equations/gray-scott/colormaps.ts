// Colour maps for u, as 256-entry RGBA lookup tables (uploaded as a 256×1 texture).
// Stops are samples of matplotlib's perceptually uniform maps; 'ink' is a dark pattern on white.

export type CmapName = 'magma' | 'viridis' | 'inferno' | 'ink';

const STOPS: Record<CmapName, string[]> = {
  magma: ['#000004', '#1c1044', '#4f127b', '#812581', '#b5367a', '#e55064', '#fb8761', '#fec287', '#fcfdbf'],
  viridis: ['#440154', '#472c7a', '#3b518b', '#2c718e', '#21908d', '#27ad81', '#5cc863', '#aadc32', '#fde725'],
  inferno: ['#000004', '#1f0c48', '#550f6d', '#88226a', '#ba3655', '#e35933', '#f98c0a', '#f9c932', '#fcffa4'],
  ink: ['#ffffff', '#c9c9c9', '#5a5a5a', '#1a1a1a'],
};

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function lutBytes(name: CmapName): Uint8Array {
  const stops = STOPS[name].map(hexToRgb);
  const out = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (stops.length - 1);
    const j = Math.min(stops.length - 2, Math.floor(x));
    const t = x - j;
    for (let c = 0; c < 3; c++) {
      out[i * 4 + c] = Math.round(stops[j][c] + (stops[j + 1][c] - stops[j][c]) * t);
    }
    out[i * 4 + 3] = 255;
  }
  return out;
}
