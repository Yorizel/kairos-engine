// kairos/client-2d/renderer — Official PixiJS v8 WebGPU-first 2D renderer (fallback WebGL, T480 budget, pixelArt mode, DRS with injectable clock, FixedLoop).
// Zero Three.js imports: 2D-only projects load 0 bytes of Three.js.

import { Predicate } from "effect";
import { autoDetectRenderer, DOMAdapter, TextureStyle, WebWorkerAdapter, type Container, type Renderer } from "pixi.js";
import {
  createDrsController,
  createDrsDriver,
  createFixedLoop,
  type DrsController,
  type DrsOptions,
  type FixedLoop,
  type FixedLoopOptions,
  type FrameScheduler,
  type RenderLoop,
} from "../client/_frame.ts";

export {
  createDrsController,
  createFixedLoop,
  type DrsController,
  type DrsOptions,
  type FixedLoop,
  type FixedLoopOptions,
  type FrameScheduler,
  type RenderLoop,
};

export type Renderer2dBackend = "webgpu" | "webgl";

export interface Kairos2dRendererOptions {
  readonly container?: HTMLElement;
  readonly canvas?: HTMLCanvasElement;
  /** Optional pre-created WebGPU adapter/device (e.g. headless Dawn). */
  readonly gpu?: { readonly adapter: GPUAdapter; readonly device: GPUDevice };
  readonly width?: number;
  readonly height?: number;
  readonly maxPixelRatio?: number;
  readonly background?: number;
  readonly antialias?: boolean;
  /** Crisp pixel-art mode: nearest-neighbour default scaleMode, roundPixels=true, DRS off unless explicitly set. */
  readonly pixelArt?: boolean;
  readonly drs?: boolean | DrsOptions;
  /** Optional monotonic clock in ms for deterministic DRS sampling (defaults to `performance.now`). */
  readonly now?: () => number;
}

export interface Kairos2dRenderer {
  readonly renderer: Renderer;
  readonly backend: Renderer2dBackend;
  readonly canvas: HTMLCanvasElement;
  readonly drsScale: number;
  render(root: Container): void;
  resize(width: number, height: number): void;
  dispose(): void;
}

function resolveSize2d(options: Kairos2dRendererOptions): { readonly w: number; readonly h: number } {
  const cw = options.container?.clientWidth ?? 0;
  const ch = options.container?.clientHeight ?? 0;
  const w = Math.max(1, options.width ?? (cw > 0 ? cw : (globalThis.innerWidth || 1280)));
  const h = Math.max(1, options.height ?? (ch > 0 ? ch : (globalThis.innerHeight || 720)));
  return { w, h };
}

function detect2dBackend(renderer: Renderer): Renderer2dBackend {
  return renderer.name === "webgpu" ? "webgpu" : "webgl";
}

function installHeadlessAdapter(canvas: HTMLCanvasElement): void {
  DOMAdapter.set({
    ...WebWorkerAdapter,
    createCanvas: () => canvas,
    getBaseUrl: () => "",
    getFontFaceSet: () => null,
    getNavigator: () => ({ userAgent: "kairos-dawn", gpu: globalThis.navigator.gpu }),
  });
}

function resolve2dDrs(drsOpt: boolean | DrsOptions | undefined, pixelArt: boolean, externalGpu: boolean): DrsController | undefined {
  const enabled = drsOpt === undefined ? (!pixelArt && !externalGpu) : drsOpt !== false;
  return enabled ? createDrsController(Predicate.isObject(drsOpt) ? drsOpt : {}) : undefined;
}

function mountCanvas2d(container: HTMLElement | undefined, canvas: HTMLCanvasElement): void {
  if (container === undefined) return;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  container.append(canvas);
}

export async function createKairos2dRenderer(options: Kairos2dRendererOptions): Promise<Kairos2dRenderer> {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("createKairos2dRenderer requires options.container or options.canvas");
  }
  const pixelArt = options.pixelArt === true;
  const prevScaleMode = TextureStyle.defaultOptions.scaleMode;
  if (pixelArt) TextureStyle.defaultOptions.scaleMode = "nearest";

  const isHeadlessDawn = options.gpu !== undefined && typeof globalThis.document === "undefined";
  if (isHeadlessDawn && options.canvas !== undefined) installHeadlessAdapter(options.canvas);

  const baseDpr = Math.min(globalThis.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5);
  const { w, h } = resolveSize2d(options);
  const renderer = await autoDetectRenderer({
    preference: ["webgpu", "webgl"],
    width: w,
    height: h,
    resolution: baseDpr,
    autoDensity: !isHeadlessDawn,
    antialias: options.antialias ?? !pixelArt,
    roundPixels: pixelArt,
    backgroundColor: options.background ?? 0x0b0d12,
    ...(isHeadlessDawn ? { skipExtensionImports: true } : {}),
    ...(options.canvas === undefined ? {} : { canvas: options.canvas }),
    ...(options.gpu === undefined ? {} : { webgpu: { gpu: options.gpu } }),
  });

  const canvas = renderer.canvas;
  mountCanvas2d(options.container, canvas);

  const sizeRef = { w, h };
  const drsDriver = createDrsDriver(resolve2dDrs(options.drs, pixelArt, options.gpu !== undefined), options.now, (scale) => {
    renderer.resize(sizeRef.w, sizeRef.h, baseDpr * scale);
  });

  return {
    renderer,
    backend: detect2dBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    render(root: Container): void {
      drsDriver.tick();
      renderer.render(root);
    },
    resize(width: number, height: number): void {
      if (!Number.isFinite(width) || !Number.isFinite(height)) {
        throw new RangeError(`Invalid 2D renderer size: ${String(width)}x${String(height)}`);
      }
      sizeRef.w = Math.max(1, Math.floor(width));
      sizeRef.h = Math.max(1, Math.floor(height));
      renderer.resize(sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale);
    },
    dispose(): void {
      if (pixelArt && prevScaleMode !== undefined) TextureStyle.defaultOptions.scaleMode = prevScaleMode;
      if (options.container !== undefined) canvas.remove();
      renderer.destroy();
    },
  };
}
