// kairos/client/hud — Zero-WebView Skia / Canvas2D HUD surface: dirty-tracked 2D canvas, declarative interactive regions,
// pointer interception before 3D InputRouter, DPI scaling, and identical execution on ThreeRT native (Skia+HarfBuzz) & Browser WebGPU.

import { Predicate } from "effect";

export interface HudRegion {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly actionId: string;
  readonly value?: number;
}

export interface HudPaintContext {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  /** Registers an interactive bounding rectangle in CSS/logical pixels for pointer picking (later regions win on overlap). */
  region(spec: HudRegion): void;
}

export interface HudCanvasLike {
  width: number;
  height: number;
  getContext(contextId: "2d"): CanvasRenderingContext2D | null;
}

export interface HudSurfaceOptions {
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  /** Optional externally created 2D canvas (useful for headless tests; defaults to `document.createElement("canvas")`). */
  readonly canvas?: HudCanvasLike;
}

export interface HudPointerTarget {
  addEventListener(type: string, listener: (ev: Event) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (ev: Event) => void, options?: boolean | AddEventListenerOptions): void;
  getBoundingClientRect?(): { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
}

export interface HudSurface {
  readonly canvas: HudCanvasLike;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  /** Monotonic revision incremented on every `paint()` or `clear()` (lets `createKairosRenderer` upload GPU texture only when dirty!). */
  readonly version: number;
  readonly regions: ReadonlyArray<HudRegion>;
  /** Clears and repaints the 2D HUD via Skia/Canvas2D, rebuilding interactive regions in the same pass. */
  paint(draw: (ctx: CanvasRenderingContext2D, view: HudPaintContext) => void): void;
  clear(): void;
  resize(width: number, height: number, dpr?: number): void;
  /** Picks the top-most (last-registered) interactive region containing logical/CSS coordinates `(x, y)`. */
  pick(x: number, y: number): HudRegion | undefined;
  /** Binds capture-phase `pointerdown` interception so clicking a HUD control fires `onSelect` and stops propagation to 3D `InputRouter`. */
  attachPointer(target: HudPointerTarget, onSelect: (region: HudRegion, ev: Event) => void): () => void;
  dispose(): void;
}

function clampDim(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.floor(raw));
}

function clampDpr(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return 1;
  return Math.min(4, raw);
}

function createDefaultCanvas(pw: number, ph: number): HudCanvasLike {
  if (typeof globalThis.document === "undefined") {
    throw new RangeError("createHudSurface requires options.canvas when document is unavailable");
  }
  const el = globalThis.document.createElement("canvas");
  el.width = pw;
  el.height = ph;
  return el;
}

function readPointerCoords(ev: Event, target: HudPointerTarget, fallbackW: number, fallbackH: number): { readonly x: number; readonly y: number } | undefined {
  if (!Predicate.isObject(ev) || typeof ev.clientX !== "number" || typeof ev.clientY !== "number") return undefined;
  if (typeof target.getBoundingClientRect === "function") {
    const rect = target.getBoundingClientRect();
    const scaleX = rect.width > 0 ? fallbackW / rect.width : 1;
    const scaleY = rect.height > 0 ? fallbackH / rect.height : 1;
    return { x: (ev.clientX - rect.left) * scaleX, y: (ev.clientY - rect.top) * scaleY };
  }
  return { x: ev.clientX, y: ev.clientY };
}

export function createHudSurface(options: HudSurfaceOptions = {}): HudSurface {
  const initW = clampDim(options.width, globalThis.innerWidth || 1280);
  const initH = clampDim(options.height, globalThis.innerHeight || 720);
  const initDpr = clampDpr(options.dpr ?? (globalThis.devicePixelRatio || 1));

  const state: {
    width: number;
    height: number;
    dpr: number;
    version: number;
    regions: HudRegion[];
    disposed: boolean;
  } = {
    width: initW,
    height: initH,
    dpr: initDpr,
    version: 0,
    regions: [],
    disposed: false,
  };

  const pw = Math.max(1, Math.round(initW * initDpr));
  const ph = Math.max(1, Math.round(initH * initDpr));
  const canvas = options.canvas ?? createDefaultCanvas(pw, ph);
  canvas.width = pw;
  canvas.height = ph;
  const ctx = canvas.getContext("2d");

  const paintCtx: HudPaintContext = {
    get width(): number { return state.width; },
    get height(): number { return state.height; },
    get dpr(): number { return state.dpr; },
    region(spec: HudRegion): void {
      const { x, y, w, h } = spec;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return;
      state.regions.push(spec);
    },
  };

  function pick(x: number, y: number): HudRegion | undefined {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    for (let i = state.regions.length - 1; i >= 0; i -= 1) {
      const r = state.regions[i];
      if (r !== undefined && x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) return r;
    }
    return undefined;
  }

  return {
    canvas,
    get width(): number { return state.width; },
    get height(): number { return state.height; },
    get dpr(): number { return state.dpr; },
    get version(): number { return state.version; },
    get regions(): ReadonlyArray<HudRegion> { return state.regions; },
    paint(draw: (ctx2d: CanvasRenderingContext2D, view: HudPaintContext) => void): void {
      if (state.disposed) return;
      state.regions = [];
      if (ctx !== null) {
        ctx.save();
        ctx.setTransform(state.dpr, 0, 0, state.dpr, 0, 0);
        ctx.clearRect(0, 0, state.width, state.height);
        draw(ctx, paintCtx);
        ctx.restore();
      }
      state.version += 1;
    },
    clear(): void {
      if (state.disposed) return;
      state.regions = [];
      if (ctx !== null) {
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.restore();
      }
      state.version += 1;
    },
    resize(width: number, height: number, dpr?: number): void {
      if (state.disposed) return;
      const nextW = clampDim(width, state.width);
      const nextH = clampDim(height, state.height);
      const nextDpr = dpr === undefined ? state.dpr : clampDpr(dpr);
      const nextPw = Math.max(1, Math.round(nextW * nextDpr));
      const nextPh = Math.max(1, Math.round(nextH * nextDpr));
      if (nextW === state.width && nextH === state.height && nextDpr === state.dpr && canvas.width === nextPw && canvas.height === nextPh) {
        return;
      }
      state.width = nextW;
      state.height = nextH;
      state.dpr = nextDpr;
      canvas.width = nextPw;
      canvas.height = nextPh;
      state.regions = [];
      state.version += 1;
    },
    pick,
    attachPointer(target: HudPointerTarget, onSelect: (region: HudRegion, ev: Event) => void): () => void {
      const onPointerDown = (ev: Event): void => {
        if (state.disposed || state.regions.length === 0) return;
        const pt = readPointerCoords(ev, target, state.width, state.height);
        if (pt === undefined) return;
        const region = pick(pt.x, pt.y);
        if (region === undefined) return;
        if (typeof ev.preventDefault === "function") ev.preventDefault();
        if (typeof ev.stopImmediatePropagation === "function") ev.stopImmediatePropagation();
        onSelect(region, ev);
      };
      target.addEventListener("pointerdown", onPointerDown, true);
      return () => {
        target.removeEventListener("pointerdown", onPointerDown, true);
      };
    },
    dispose(): void {
      state.disposed = true;
      state.regions = [];
    },
  };
}
