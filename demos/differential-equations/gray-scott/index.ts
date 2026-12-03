// Gray–Scott reaction–diffusion on the GPU (WebGL2): classic presets, painting, and a live (F, k)
// parameter map in which every cell runs its own parameters.

import {
  createButton,
  createControlPanel,
  createControlRow,
  createInfoDisplay,
  createSelect,
  getCssColors,
  isDarkMode,
} from '@framework';
import type { DemoConfig, DemoInstance, DemoMetadata, InfoDisplay } from '@framework';
import { GrayScottGL, type ProbeStats, type StepParams } from './sim';
import { MAP_RANGE, PRESETS, mulberry32, niceStep, randomState, saddleNodeK } from './presets';
import { lutBytes, type CmapName } from './colormaps';

export const metadata: DemoMetadata = {
  title: 'Gray–Scott Reaction–Diffusion',
  category: 'Differential Equations',
  description:
    'GPU simulation of the Gray–Scott reaction–diffusion system: classic patterns from random seeds, ' +
    'and a parameter map where every point runs its own feed and kill rates.',
  instructions:
    'Drag on the picture to add activator (right-drag erases). In the parameter map, F rises upward and k ' +
    'rises to the right; the curve is k = √F/2 − F, and clicking a point starts a run with that (F, k). ' +
    'The F and k sliders change the running pattern\'s feed and kill rates live. ' +
    'Share copies a link that reopens the current run; Full screen fills the screen (Esc to leave).',
};

const TARGET_CELLS = 300_000;   // grid resolution follows the canvas: about this many cells
const ASPECT = 0.6;
const MAX_HEIGHT_FRACTION = 0.7;
const JITTER = 0.015;           // random runs nudge a preset's F and k by up to ±1.5%
const MAX_STEPS = 64;
const AUTO_CYCLE_MS = 90_000;   // random runs move on to a new one after this long
const MAX_RESEEDS = 3;          // a chosen preset or picked point that keeps dying out gets this many retries

type Pattern = 'random' | 'map' | 'picked' | number;     // number: index into PRESETS
type Colour = 'auto' | CmapName;

class GrayScottDemo {
  private container: HTMLElement;
  private config?: DemoConfig;
  private root!: HTMLElement;
  private stage!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private sim?: GrayScottGL;
  private info?: InfoDisplay;
  private patternSelect?: HTMLSelectElement;
  private playButton?: HTMLButtonElement;

  private rand = mulberry32((Math.random() * 2 ** 32) >>> 0);
  private pattern: Pattern = 'random';
  private run = { name: '', F: 0.0545, k: 0.062 };
  private runPreset = -1;          // the preset a random run came from (for its shared link)
  private runSeed = 0;             // seed of this run's random initial state
  private linkSeed: number | null = null;   // gs-seed from the page's link, used for the first run only
  private shareButton?: HTMLButtonElement;
  private fullButton?: HTMLButtonElement;
  private sliders?: Record<'F' | 'k', { input: HTMLInputElement; label: HTMLElement }>;
  private onFullscreen = (): void => {
    if (this.fullButton) this.fullButton.textContent = this.isFullscreen() ? 'Exit full screen' : 'Full screen';
    this.layout();
  };
  private colour: Colour = 'auto';
  private dark: boolean;

  private playing = true;
  private suspended = false;       // off screen, or paused by the page
  private steps = 4;               // Euler steps per animation frame (adapted to the display rate)
  private interval = 1000 / 60;    // typical frame interval, from on-time frames
  private onTime = 0;
  private lastT = 0;
  private frame = 0;
  private scale = 0.45;            // colour scale for u (follows the pattern)
  private raf = 0;
  private runStarted = 0;          // performance.now() at the start of the run, moved on while paused
  private deaths = 0;              // reseeds after dying out, for a chosen preset or picked point
  private gaveUp = false;
  private lastSeq = 0;

  private pointer = { fx: 0, fy: 0, inside: false };
  private brushMode = 0;           // +1 painting, -1 erasing, 0 off

  private resizeObserver?: ResizeObserver;
  private visibilityObserver?: IntersectionObserver;
  private colorQuery?: MediaQueryList;
  private onColorScheme = (): void => {
    this.dark = isDarkMode(this.config);
    this.applyColormap();
  };

  constructor(container: HTMLElement, config?: DemoConfig) {
    this.container = container;
    this.config = config;
    this.dark = isDarkMode(config);
  }

  init(): DemoInstance {
    this.root = document.createElement('div');
    this.root.className = 'gray-scott';
    this.stage = document.createElement('div');
    this.stage.className = 'gray-scott-stage';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'gray-scott-canvas';
    this.stage.appendChild(this.canvas);
    this.root.appendChild(this.stage);
    this.container.appendChild(this.root);

    const sim = GrayScottGL.create(this.canvas);
    if (typeof sim === 'string') {
      const msg = document.createElement('p');
      msg.className = 'gray-scott-message';
      msg.textContent = sim;
      this.stage.replaceChildren(msg);
      return this.instance();
    }
    this.sim = sim;

    this.readLink();
    this.buildControls();
    this.applyColormap();
    this.layout();                   // allocates the grid and starts the first run

    document.addEventListener('fullscreenchange', this.onFullscreen);
    this.resizeObserver = new ResizeObserver(() => this.layout());
    this.resizeObserver.observe(this.stage);
    this.visibilityObserver = new IntersectionObserver((entries) => {
      this.suspended = !entries.some((e) => e.isIntersecting);
    });
    this.visibilityObserver.observe(this.canvas);
    if (this.config?.darkMode === undefined && window.matchMedia) {
      this.colorQuery = window.matchMedia('(prefers-color-scheme: dark)');
      this.colorQuery.addEventListener('change', this.onColorScheme);
    }
    this.attachPointer();
    this.raf = requestAnimationFrame(this.tick);
    return this.instance();
  }

  private instance(): DemoInstance {
    return {
      cleanup: () => this.cleanup(),
      resize: () => this.layout(),
      pause: () => { this.suspended = true; },
      resume: () => { this.suspended = false; },
    };
  }

  // ---- controls -------------------------------------------------------------------------------

  private buildControls(): void {
    const panel = createControlPanel(this.root);
    const patternOptions: Array<{ value: string; label: string }> = [
      { value: 'random', label: 'Random preset' },
      ...PRESETS.map((p, i) => ({ value: String(i), label: p.name })),
      { value: 'map', label: 'Parameter map' },
    ];
    const patternControl = createSelect('Pattern', patternOptions, 'random', (value) => {
      this.pattern = value === 'random' || value === 'map' ? value : Number(value);
      this.newRun();
    });
    this.patternSelect = patternControl.querySelector('select') ?? undefined;
    this.showPattern();

    const colourControl = createSelect<Colour>(
      'Colours',
      [
        { value: 'auto', label: 'Match theme' },
        { value: 'magma', label: 'Magma' },
        { value: 'viridis', label: 'Viridis' },
        { value: 'inferno', label: 'Inferno' },
        { value: 'ink', label: 'Ink on paper' },
      ],
      this.colour,
      (value) => {
        this.colour = value;
        this.applyColormap();
      },
    );

    const newButton = createButton('New', panel, () => this.newRun());
    this.playButton = createButton('Pause', panel, () => {
      this.playing = !this.playing;
      if (this.playButton) this.playButton.textContent = this.playing ? 'Pause' : 'Play';
    });
    this.shareButton = createButton('Share', panel, () => this.share());
    const row: HTMLElement[] = [patternControl, colourControl, newButton, this.playButton, this.shareButton];
    if (document.fullscreenEnabled && typeof this.root.requestFullscreen === 'function') {
      this.fullButton = createButton('Full screen', panel, () => this.toggleFullscreen());
      row.push(this.fullButton);
    }
    panel.appendChild(createControlRow(row, { wrap: true }));

    // F and k act on the running pattern: no reseed, so you see how it responds
    const sliderF = this.makeSlider('F', 0, 0.1);
    const sliderK = this.makeSlider('k', 0.03, 0.075);
    this.sliders = { F: sliderF, k: sliderK };
    panel.appendChild(createControlRow([sliderF.row, sliderK.row], { wrap: true }));

    this.info = createInfoDisplay('Parameters', '');
    panel.appendChild(createControlRow([this.info.element], { wrap: true }));

    const instructions = document.createElement('div');
    instructions.className = 'demo-instructions';
    instructions.textContent = String(metadata.instructions ?? '');
    this.root.appendChild(instructions);
  }

  private applyColormap(): void {
    if (!this.sim) return;
    this.sim.setColormap(lutBytes(this.cmapName()));
  }

  private cmapName(): CmapName {
    if (this.colour !== 'auto') return this.colour;
    return this.dark ? 'magma' : 'ink';
  }

  private overlayColor(): [number, number, number] {
    if (this.cmapName() !== 'ink') return [0.95, 0.95, 0.95];
    const m = getCssColors(this.dark).accent.match(/\d+/g) ?? ['50', '100', '200'];
    return [Number(m[0]) / 255, Number(m[1]) / 255, Number(m[2]) / 255];
  }

  // ---- runs -----------------------------------------------------------------------------------

  /** cause: 'user' (a click or a new choice), 'auto' (random mode moving on), 'died' (reseeding after dying out). */
  private newRun(cause: 'user' | 'auto' | 'died' = 'user'): void {
    const sim = this.sim;
    if (!sim || !sim.width) return;
    if (cause !== 'died') {
      this.deaths = 0;
      this.gaveUp = false;
    }
    this.runStarted = performance.now();
    if (this.pattern === 'random') {
      this.runPreset = Math.floor(this.rand() * PRESETS.length);
      const p = PRESETS[this.runPreset];
      this.run = {
        name: p.name,
        F: p.F * (1 + JITTER * (2 * this.rand() - 1)),
        k: p.k * (1 + JITTER * (2 * this.rand() - 1)),
      };
    } else if (typeof this.pattern === 'number') {
      this.runPreset = this.pattern;
      const p = PRESETS[this.pattern];
      this.run = { name: p.name, F: p.F, k: p.k };
    } else if (this.pattern === 'map') {
      this.runPreset = -1;
    }                                          // 'picked': keeps the preset a link named, or -1 for map picks
    this.runSeed = this.linkSeed ?? ((this.rand() * 2 ** 32) >>> 0);
    this.linkSeed = null;
    const density = this.pattern === 'map' ? 4 : 1;
    const seeding = this.pattern !== 'map' && this.runPreset >= 0 ? PRESETS[this.runPreset].seeding : undefined;
    sim.upload(randomState(sim.width, sim.height, mulberry32(this.runSeed), density, sim.comps, seeding));
    this.updateInfo();
  }

  /** In the parameter map, a click starts an ordinary run with the (F, k) under the pointer. */
  private runPickedPoint(): void {
    const { F, k } = this.mapPoint(this.pointer.fx, this.pointer.fy);
    this.pattern = 'picked';
    this.runPreset = -1;
    this.run = { name: 'Picked on the map', F, k };
    this.showPattern();
    this.newRun();
  }

  /** Points the pattern menu at the current choice; custom (F, k) runs get a 'Custom (F, k)' entry. */
  private showPattern(): void {
    const select = this.patternSelect;
    if (!select) return;
    if (this.pattern === 'picked' && !select.querySelector('option[value="picked"]')) {
      const opt = document.createElement('option');
      opt.value = 'picked';
      opt.textContent = 'Custom (F, k)';
      select.appendChild(opt);
    }
    select.value = String(this.pattern);
  }

  // ---- links ----------------------------------------------------------------------------------
  //   ?gs=coral            a preset by slug, or gs=map / gs=random
  //   ?gs-F=…&gs-k=…       exact parameters (with gs=<slug> naming the preset they came from)
  //   ?gs-seed=…           the random initial state of the first run (same canvas size -> same start)
  //   ?gs-colours=viridis  colour map
  // The gs prefix keeps clear of other demos' parameters on the same page.

  private readLink(): void {
    const q = new URLSearchParams(window.location.search);
    const gs = q.get('gs');
    const preset = PRESETS.findIndex((p) => p.slug === gs);
    if (gs === 'map' || gs === 'random') this.pattern = gs;
    else if (preset >= 0) this.pattern = preset;
    const F = Number(q.get('gs-F'));
    const k = Number(q.get('gs-k'));
    if (q.has('gs-F') && q.has('gs-k') && F >= 0 && F <= 0.12 && k >= 0 && k <= 0.1) {
      this.pattern = 'picked';
      this.runPreset = preset;                 // keeps that preset's seeding (Waves' spirals)
      const p = preset >= 0 ? PRESETS[preset] : null;
      const adjusted = p !== null && (Math.abs(p.F - F) > 1e-6 || Math.abs(p.k - k) > 1e-6);
      this.run = { name: p ? (adjusted ? `${p.name} (adjusted)` : p.name) : 'From a link', F, k };
    }
    const seed = q.get('gs-seed');
    if (seed !== null && /^\d{1,10}$/.test(seed)) this.linkSeed = Number(seed) >>> 0;
    const colours = q.get('gs-colours');
    if (colours === 'magma' || colours === 'viridis' || colours === 'inferno' || colours === 'ink') {
      this.colour = colours;
    }
  }

  /** A link to the current page that reopens what is on screen. */
  private shareLink(): string {
    const url = new URL(window.location.href);
    for (const key of [...url.searchParams.keys()]) {
      if (key === 'gs' || key.startsWith('gs-')) url.searchParams.delete(key);
    }
    if (this.pattern === 'map') {
      url.searchParams.set('gs', 'map');
    } else if (typeof this.pattern === 'number') {
      url.searchParams.set('gs', PRESETS[this.pattern].slug);
    } else {
      if (this.runPreset >= 0) url.searchParams.set('gs', PRESETS[this.runPreset].slug);
      url.searchParams.set('gs-F', this.run.F.toFixed(5));
      url.searchParams.set('gs-k', this.run.k.toFixed(5));
    }
    url.searchParams.set('gs-seed', String(this.runSeed));
    if (this.colour !== 'auto') url.searchParams.set('gs-colours', this.colour);
    return url.toString();
  }

  private share(): void {
    const link = this.shareLink();
    const flash = (text: string): void => {
      if (!this.shareButton) return;
      this.shareButton.textContent = text;
      setTimeout(() => { if (this.shareButton) this.shareButton.textContent = 'Share'; }, 1500);
    };
    // The clipboard needs a secure context; elsewhere the link goes into the address bar.
    const toAddressBar = (): void => {
      window.history.replaceState(window.history.state, '', link);
      flash('Link in address bar');
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(link).then(() => flash('Copied!'), toAddressBar);
    } else {
      toAddressBar();
    }
  }

  private mapPoint(fx: number, fy: number): { F: number; k: number } {
    return {
      F: MAP_RANGE.F0 + fy * (MAP_RANGE.F1 - MAP_RANGE.F0),
      k: MAP_RANGE.k0 + fx * (MAP_RANGE.k1 - MAP_RANGE.k0),
    };
  }

  private makeSlider(param: 'F' | 'k', min: number, max: number): { row: HTMLElement; input: HTMLInputElement; label: HTMLElement } {
    const row = document.createElement('div');
    row.className = 'demo-slider-container';
    const label = document.createElement('div');
    label.className = 'label';
    const input = document.createElement('input');
    input.type = 'range';
    input.className = 'slider';
    input.min = String(min);
    input.max = String(max);
    input.step = '0.0001';
    input.addEventListener('input', () => this.adjust(param, Number(input.value)));
    row.append(label, input);
    return { row, input, label };
  }

  /** A slider moved: change F or k of the running pattern in place (no reseed). */
  private adjust(param: 'F' | 'k', value: number): void {
    if (this.pattern === 'map') return;
    const base = this.runPreset >= 0 ? PRESETS[this.runPreset].name : 'Custom';
    this.run = { ...this.run, [param]: value, name: base === 'Custom' ? base : `${base} (adjusted)` };
    if (this.pattern !== 'picked') {
      this.pattern = 'picked';
      this.showPattern();
    }
    this.deaths = 0;                  // new parameters get fresh retries if the pattern dies out
    this.gaveUp = false;
    this.runStarted = performance.now();
    this.updateInfo();
  }

  /** Sliders follow the run; in the parameter map they are disabled (the map sets F and k per point). */
  private syncSliders(): void {
    if (!this.sliders) return;
    const map = this.pattern === 'map';
    for (const param of ['F', 'k'] as const) {
      const { input, label } = this.sliders[param];
      input.disabled = map;
      if (!map) input.value = String(this.run[param]);
      const name = param === 'F' ? 'F (feed rate)' : 'k (kill rate)';
      label.textContent = map ? `${name}: set by the map` : `${name} = ${this.run[param].toFixed(4)}`;
    }
  }

  private updateInfo(): void {
    if (!this.info) return;
    this.syncSliders();
    if (this.pattern !== 'map') {
      const off = this.run.k - saddleNodeK(this.run.F);
      let text = `${this.run.name}: F = ${this.run.F.toFixed(4)}, k = ${this.run.k.toFixed(4)}`
        + ` (${off >= 0 ? '+' : ''}${off.toFixed(4)} from the curve k = √F/2 − F)`;
      if (this.gaveUp) text += ' · the pattern dies out at these parameters (press New to try again)';
      else if (this.deaths) text += ` · died out, reseeded (${this.deaths} of ${MAX_RESEEDS})`;
      this.info.update(text);
      return;
    }
    const r = MAP_RANGE;
    let text = `F ${r.F0}–${r.F1} upward, k ${r.k0}–${r.k1} rightward`;
    if (this.pointer.inside) {
      const { F, k } = this.mapPoint(this.pointer.fx, this.pointer.fy);
      const off = k - saddleNodeK(F);
      text += ` · pointer F = ${F.toFixed(4)}, k = ${k.toFixed(4)} (${off >= 0 ? '+' : ''}${off.toFixed(4)} from the curve) · click to run it`;
    }
    this.info.update(text);
  }

  // ---- layout and input -----------------------------------------------------------------------

  private isFullscreen(): boolean {
    return document.fullscreenElement === this.root;
  }

  private toggleFullscreen(): void {
    if (this.isFullscreen()) void document.exitFullscreen();
    else this.root.requestFullscreen().catch(() => undefined);
  }

  private layout(): void {
    const sim = this.sim;
    if (!sim) return;
    const full = this.isFullscreen();                // full screen: the canvas fills the stage, whatever its shape
    const cssW = full ? this.stage.clientWidth : this.config?.width ?? this.stage.clientWidth;
    if (!cssW) return;
    const cssH = full
      ? this.stage.clientHeight
      : this.config?.height ?? Math.round(Math.min(cssW * ASPECT, window.innerHeight * MAX_HEIGHT_FRACTION));
    if (!cssH) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(cssW * dpr);
    const h = Math.round(cssH * dpr);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    const cellsPerCss = Math.max(1, Math.sqrt((cssW * cssH) / TARGET_CELLS));
    const fresh = sim.width === 0;
    sim.resize(Math.max(16, Math.round(cssW / cellsPerCss)), Math.max(16, Math.round(cssH / cellsPerCss)));
    if (fresh) this.newRun();
  }

  private attachPointer(): void {
    const c = this.canvas;
    const locate = (e: PointerEvent): void => {
      const rect = c.getBoundingClientRect();
      this.pointer.fx = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      this.pointer.fy = Math.min(1, Math.max(0, 1 - (e.clientY - rect.top) / rect.height));
      this.pointer.inside = true;
    };
    c.addEventListener('pointerdown', (e) => {
      locate(e);
      if (this.pattern === 'map') {
        this.runPickedPoint();
        return;
      }
      this.brushMode = e.button === 2 ? -1 : 1;
      c.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    c.addEventListener('pointermove', (e) => {
      locate(e);
      if (this.pattern === 'map') this.updateInfo();
    });
    const stop = (): void => { this.brushMode = 0; };
    c.addEventListener('pointerup', stop);
    c.addEventListener('pointercancel', stop);
    c.addEventListener('pointerleave', () => {
      this.pointer.inside = false;
      if (this.pattern === 'map') this.updateInfo();
    });
    c.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // ---- animation ------------------------------------------------------------------------------

  private tick = (t: number): void => {
    this.raf = requestAnimationFrame(this.tick);
    const sim = this.sim;
    if (!sim || !sim.width) return;

    // Steps per frame follow the display: back off when a frame runs long, creep up while frames are on time.
    const dt = this.lastT ? t - this.lastT : this.interval;
    this.lastT = t;
    if (dt > 250 || !this.playing || this.suspended) this.runStarted += dt;   // paused time doesn't count
    if (dt < 250) {
      if (dt > 1.6 * this.interval) {
        this.steps = Math.max(1, Math.floor(this.steps * 0.8));
        this.onTime = 0;
      } else {
        this.interval += 0.05 * (dt - this.interval);
        if (++this.onTime >= 30 && this.steps < MAX_STEPS) {
          this.steps += 1;
          this.onTime = 0;
        }
      }
    }

    const map = this.pattern === 'map' ? MAP_RANGE : null;
    const params: StepParams = {
      F: this.run.F,
      k: this.run.k,
      map,
      periodic: map === null,                     // the map's edges have different (F, k): no wrap-around
      brush: [0, 0, 0],
      brushMode: this.brushMode || 1,
      advance: true,
    };
    if (this.brushMode) {
      params.brush = [this.pointer.fx * sim.width, this.pointer.fy * sim.height, Math.max(3, sim.width / 90)];
    }
    if (this.playing && !this.suspended) {
      sim.step(this.steps, params);
    } else if (this.brushMode) {
      sim.step(1, { ...params, advance: false });   // paused: paint without moving time on
    }

    if (++this.frame % 20 === 0) {
      const stats = sim.probe();
      if (stats && stats.seq !== this.lastSeq) {
        this.lastSeq = stats.seq;
        this.scale += 0.5 * (Math.max(0.08, 1.05 * stats.max) - this.scale);
        this.checkAlive(stats);
      }
    }
    sim.draw(this.canvas.width, this.canvas.height, {
      scale: this.scale,
      map,
      gridStep: [niceStep(MAP_RANGE.F1 - MAP_RANGE.F0), niceStep(MAP_RANGE.k1 - MAP_RANGE.k0)],
      overlayColor: this.overlayColor(),
    });
  };

  /** Like the desktop version: restart a run that died out (u gone) or went uniform (no pattern left). */
  private checkAlive(stats: ProbeStats): void {
    if (this.pattern === 'map' || !this.playing || this.suspended || this.gaveUp) return;
    const age = performance.now() - this.runStarted;
    if (age < 1500) return;                       // a sample still in flight may predate the reseed
    const dead = stats.max < 0.02 || (age > 8000 && stats.std < 1 / 255);
    if (this.pattern === 'random') {
      if (dead || age > AUTO_CYCLE_MS) this.newRun('auto');
    } else if (dead) {
      if (this.deaths < MAX_RESEEDS) {
        this.deaths += 1;
        this.newRun('died');
      } else {
        this.gaveUp = true;
        this.updateInfo();
      }
    }
  }

  private cleanup(): void {
    cancelAnimationFrame(this.raf);
    this.resizeObserver?.disconnect();
    this.visibilityObserver?.disconnect();
    this.colorQuery?.removeEventListener('change', this.onColorScheme);
    document.removeEventListener('fullscreenchange', this.onFullscreen);
    if (this.isFullscreen()) void document.exitFullscreen();
    this.sim?.dispose();
    this.root?.remove();
  }
}

export default function initGrayScottDemo(container: HTMLElement, config?: DemoConfig): DemoInstance {
  return new GrayScottDemo(container, config).init();
}
