// kairos/client-2d/renderer — Official PixiJS v8 WebGPU-first 2D renderer (`makeRenderer`, 0 bytes of Three.js!).

import { Predicate } from "effect";
import { autoDetectRenderer, DOMAdapter, TextureStyle, WebWorkerAdapter, type Container, type Renderer } from "pixi.js";
import {
  attachAutoResize,
  createDrsDriver,
  makeResolutionScaler,
  mountCanvas,
  resolveCanvasSize,
  type ResolutionScaler,
  type ResolutionScalerOptions,
} from "../client/_frame.ts";

export type Renderer2dBackend = "webgpu" | "webgl";

export interface PixiRendererOptions {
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
  readonly autoResize?: boolean;
  readonly drs?: boolean | ResolutionScalerOptions;
  /** Optional monotonic clock in ms for deterministic DRS sampling (defaults to `performance.now`). */
  readonly now?: () => number;
}

export interface PixiRenderer {
  readonly renderer: Renderer;
  readonly backend: Renderer2dBackend;
  readonly canvas: HTMLCanvasElement;
  readonly drsScale: number;
  render(root: Container): void;
  resize(width: number, height: number): void;
  dispose(): void;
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

function resolve2dDrs(drsOpt: boolean | ResolutionScalerOptions | undefined, pixelArt: boolean, externalGpu: boolean): ResolutionScaler | undefined {
  const enabled = drsOpt === undefined ? (!pixelArt && !externalGpu) : drsOpt !== false;
  return enabled ? makeResolutionScaler(Predicate.isObject(drsOpt) ? drsOpt : {}) : undefined;
}

export async function makeRenderer(options: PixiRendererOptions): Promise<PixiRenderer> {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("makeRenderer requires options.container or options.canvas");
  }
  const pixelArt = options.pixelArt === true;
  const prevScaleMode = TextureStyle.defaultOptions.scaleMode;
  if (pixelArt) TextureStyle.defaultOptions.scaleMode = "nearest";

  const isHeadlessDawn = options.gpu !== undefined && typeof globalThis.document === "undefined";
  if (isHeadlessDawn && options.canvas !== undefined) installHeadlessAdapter(options.canvas);

  const baseDpr = Math.min(globalThis.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5);
  const initSize = resolveCanvasSize(options);
  let curW = initSize.w;
  let curH = initSize.h;

  const renderer = await autoDetectRenderer({
    preference: ["webgpu", "webgl"],
    width: curW,
    height: curH,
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
  mountCanvas(options.container, canvas);

  const drsDriver = createDrsDriver(resolve2dDrs(options.drs, pixelArt, options.gpu !== undefined), options.now, (scale) => {
    renderer.resize(curW, curH, baseDpr * scale);
  });

  function resize(width: number, height: number): void {
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw new RangeError(`Invalid 2D renderer size: ${String(width)}x${String(height)}`);
    }
    curW = Math.max(1, Math.floor(width));
    curH = Math.max(1, Math.floor(height));
    renderer.resize(curW, curH, baseDpr * drsDriver.scale);
  }

  const stopAutoResize = options.autoResize === true ? attachAutoResize(options.container, (w, h) => { resize(w, h); }) : () => {};

  return {
    renderer,
    backend: detect2dBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    render(root: Container): void {
      drsDriver.tick();
      renderer.render(root);
    },
    resize,
    dispose(): void {
      stopAutoResize();
      if (pixelArt && prevScaleMode !== undefined) TextureStyle.defaultOptions.scaleMode = prevScaleMode;
      if (options.container !== undefined) canvas.remove();
      renderer.destroy();
    },
  };
}
