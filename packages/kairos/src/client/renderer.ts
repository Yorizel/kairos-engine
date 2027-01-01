// kairos/client/renderer — WebGPU-first Three.js r188 & ThreeRT native renderer: economic T480 defaults (antialias:false + FXAA, maxPixelRatio:1.5,
// Bloom 0.25x, single composable pipeline scene -> bloom -> compose -> renderOutput -> fxaa -> Zero-WebView Skia/Canvas2D HUD overlay),
// ThreeRT runtime detection + optional passes (batching / hybrid HWRT / adaptive tessellation), generic Camera + ArrayCamera sub-viewports,
// kr.warm(scene, camera) on real post target, DRS with VSync plateau probing (auto-yields to ThreeRT temporal scaler) & FixedLoop.

import { Predicate } from "effect";
import {
  ACESFilmicToneMapping,
  ArrayCamera,
  CanvasTexture,
  Node,
  PerspectiveCamera,
  RenderPipeline,
  SRGBColorSpace,
  Vector4,
  WebGPURenderer,
  type Camera,
  type Scene,
  type Texture,
  type ToneMapping,
} from "three/webgpu";
import { mix, pass, renderOutput, rtt, screenUV, texture, vec4 } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { fxaa } from "three/addons/tsl/display/FXAANode.js";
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
} from "./_frame.ts";
import type { HudCanvasLike, HudSurface } from "./hud.ts";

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

export type RendererBackend = "webgpu" | "webgl2";

export interface BloomOptions {
  readonly strength?: number;
  readonly radius?: number;
  readonly threshold?: number;
  readonly resolutionScale?: number;
  /** Number of separable blur mip levels (`1..5`, default `2` = 6 total GPU passes instead of 12 for ThinkPad T480 CPU/GPU budget!). */
  readonly bloomPasses?: number;
}

export interface ThreeRTPassHandle {
  prepare?(scene: Scene, camera: Camera): Promise<void> | void;
  dispose?(): void;
}

export interface ThreeRTHybridStats {
  readonly active?: boolean;
  readonly bounce?: boolean;
  readonly rasterReason?: string | null;
  readonly renderWidth?: number;
  readonly renderHeight?: number;
  readonly outputWidth?: number;
  readonly outputHeight?: number;
  readonly triangles?: number;
  readonly instances?: number;
  readonly upscaler?: string;
  readonly denoiser?: string;
  readonly [key: string]: unknown;
}

export interface ThreeRTState {
  /** True when running inside the native ThreeRT runtime (`globalThis.ThreeRT` present). */
  readonly isNativeRuntime: boolean;
  /** True when ThreeRT's Hardware Ray Tracing pass is currently switched on. */
  readonly rayTracingEnabled: boolean;
  /** Returns the latest Hybrid RT pass statistics when active, or `null` on pure raster / browser WebGPU. */
  hybridStats(): ThreeRTHybridStats | null;
}

export interface KairosRendererOptions {
  readonly container?: HTMLElement;
  readonly canvas?: HTMLCanvasElement;
  readonly device?: GPUDevice;
  readonly width?: number;
  readonly height?: number;
  readonly antialias?: boolean;
  readonly fxaa?: boolean;
  readonly maxPixelRatio?: number;
  readonly shadows?: boolean;
  readonly toneMapping?: ToneMapping;
  readonly exposure?: number;
  readonly bloom?: boolean | BloomOptions;
  readonly compose?: (frame: Node<"vec4">) => Node;
  /** Optional Zero-WebView Skia/Canvas2D HUD surface composited post-tonemap directly inside the WebGPU RenderPipeline! */
  readonly hud?: HudSurface;
  /** Optional ThreeRT acceleration pass installers (e.g. `enableBatching`, `enableHybridRayTracing`, `enableAdaptiveTessellation`). */
  readonly passes?: ReadonlyArray<(renderer: WebGPURenderer) => ThreeRTPassHandle | void>;
  readonly drs?: boolean | DrsOptions;
  /** Optional monotonic clock in ms for deterministic DRS sampling (defaults to `performance.now`). */
  readonly now?: () => number;
  readonly onDeviceLost?: (reason: string) => void;
}

export interface KairosRenderer {
  readonly renderer: WebGPURenderer;
  readonly backend: RendererBackend;
  readonly canvas: HTMLCanvasElement;
  readonly drsScale: number;
  readonly threeRT: ThreeRTState;
  render(scene: Scene, camera: Camera): void;
  /** Pre-compiles scene shaders against the real active post-process pass target and prepares attached ThreeRT passes. */
  warm(scene: Scene, camera: Camera): Promise<void>;
  resize(width: number, height: number, camera?: Camera): void;
  dispose(): Promise<void>;
}

function detectBackend(renderer: WebGPURenderer): RendererBackend {
  const backend: unknown = renderer.backend;
  if (Predicate.isObject(backend) && backend.isWebGPUBackend === true) return "webgpu";
  return "webgl2";
}

function isHybridStatsObject(value: unknown): value is ThreeRTHybridStats {
  return Predicate.isObject(value);
}

/** Detects whether the current host is the native ThreeRT runtime (`globalThis.ThreeRT`). */
export function isThreeRTRuntime(): boolean {
  const root: unknown = globalThis;
  return Predicate.isObject(root) && Predicate.isObject(root.ThreeRT);
}

export function readThreeRTState(renderer: WebGPURenderer): ThreeRTState {
  const host: unknown = renderer;
  const readRtEnabled = (): boolean =>
    Predicate.isObject(host) && host.rayTracingEnabled === true;
  const readStats = (): ThreeRTHybridStats | null => {
    if (!Predicate.isObject(host)) return null;
    if (typeof host.getHybridStats === "function") {
      const stats: unknown = host.getHybridStats();
      return isHybridStatsObject(stats) ? stats : null;
    }
    return isHybridStatsObject(host.hybridStats) ? host.hybridStats : null;
  };
  return {
    isNativeRuntime: isThreeRTRuntime(),
    get rayTracingEnabled(): boolean { return readRtEnabled(); },
    hybridStats: readStats,
  };
}

interface ResolvedBloom {
  readonly strength: number;
  readonly radius: number;
  readonly threshold: number;
  readonly resolutionScale: number;
  readonly bloomPasses: number;
}

const DEFAULT_BLOOM_PASSES = 2;
const BLOOM_MIP_FACTORS: ReadonlyArray<number> = [1.0, 0.8, 0.6, 0.4, 0.2];

function clampBloomPasses(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) return DEFAULT_BLOOM_PASSES;
  return Math.max(1, Math.min(5, Math.floor(raw)));
}

export function resolveBloomConfig(bloomOpt: boolean | BloomOptions | undefined): ResolvedBloom | undefined {
  if (bloomOpt === undefined || bloomOpt === false) return undefined;
  if (bloomOpt === true) {
    return { strength: 0.45, radius: 0.35, threshold: 0.85, resolutionScale: 0.25, bloomPasses: DEFAULT_BLOOM_PASSES };
  }
  return {
    strength: bloomOpt.strength ?? 0.45,
    radius: bloomOpt.radius ?? 0.35,
    threshold: bloomOpt.threshold ?? 0.85,
    resolutionScale: Math.max(0.125, Math.min(1, bloomOpt.resolutionScale ?? 0.25)),
    bloomPasses: clampBloomPasses(bloomOpt.bloomPasses),
  };
}

/** Configures Three.js BloomNode mip count (cuts default 12 passes down to 2*mips+2 passes while zeroing unused mip tints cleanly). */
export function configureBloomMips(bloomPass: ReturnType<typeof bloom>, mips: number): void {
  const clamped = clampBloomPasses(mips);
  Object.assign(bloomPass, { _nMips: clamped });
  const activeSum = BLOOM_MIP_FACTORS.slice(0, clamped).reduce((a, b) => a + b, 0);
  const gain = clamped < 5 ? Math.min(1.45, 3.0 / Math.max(0.5, activeSum)) : 1;
  for (let i = 0; i < bloomPass.bloomTintColors.length; i += 1) {
    const tint = bloomPass.bloomTintColors[i];
    if (tint === undefined) continue;
    if (i < clamped) tint.set(gain, gain, gain);
    else tint.set(0, 0, 0);
  }
}

interface PipelineHandle {
  readonly pipeline: RenderPipeline;
  compileAsync(): Promise<void>;
  dispose(): void;
}

interface PostPipelineSpec {
  readonly bloomCfg: ResolvedBloom | undefined;
  readonly compose: ((frame: Node<"vec4">) => Node) | undefined;
  readonly hudTex: Texture | undefined;
  readonly useFxaa: boolean;
}

function createHudTexture(canvas: HudCanvasLike): Texture | undefined {
  if (typeof HTMLCanvasElement !== "undefined" && canvas instanceof HTMLCanvasElement) {
    const tex = new CanvasTexture(canvas);
    tex.colorSpace = SRGBColorSpace;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  }
  if (typeof OffscreenCanvas !== "undefined" && canvas instanceof OffscreenCanvas) {
    const tex = new CanvasTexture(canvas);
    tex.colorSpace = SRGBColorSpace;
    tex.flipY = false;
    tex.needsUpdate = true;
    return tex;
  }
  return undefined;
}

function buildPostPipeline(renderer: WebGPURenderer, scene: Scene, camera: Camera, spec: PostPipelineSpec): PipelineHandle {
  const scenePass = pass(scene, camera);
  const sceneColor = scenePass.getTextureNode("output");
  const bloomPass = spec.bloomCfg === undefined ? undefined : bloom(sceneColor, spec.bloomCfg.strength, spec.bloomCfg.radius, spec.bloomCfg.threshold);
  if (bloomPass !== undefined && spec.bloomCfg !== undefined) {
    bloomPass.setResolutionScale(spec.bloomCfg.resolutionScale);
    configureBloomMips(bloomPass, spec.bloomCfg.bloomPasses);
  }
  const withBloom = bloomPass === undefined ? sceneColor : bloomPass.add(sceneColor);
  const withCompose = spec.compose === undefined ? withBloom : spec.compose(withBloom);
  const needsManualOutput = spec.useFxaa || spec.hudTex !== undefined;
  const rendered = needsManualOutput ? renderOutput(withCompose) : undefined;
  const withHud: unknown = rendered !== undefined && spec.hudTex !== undefined
    ? (() => {
        const hudSample = texture(spec.hudTex, screenUV);
        return vec4(mix(rendered.rgb, hudSample.rgb, hudSample.a), 1);
      })()
    : rendered;
  const fxaaRtt = spec.useFxaa && withHud instanceof Node ? rtt(withHud) : undefined;
  const finalOut = fxaaRtt instanceof Node ? fxaa(fxaaRtt) : (withHud instanceof Node ? withHud : withCompose);
  const pipeline = new RenderPipeline(renderer, finalOut);
  pipeline.outputColorTransform = !needsManualOutput;
  return {
    pipeline,
    async compileAsync(): Promise<void> {
      const sp: unknown = scenePass;
      if (Predicate.isObject(sp) && typeof sp.compileAsync === "function") {
        await sp.compileAsync(renderer);
        return;
      }
      if (typeof renderer.compileAsync === "function") await renderer.compileAsync(scene, camera);
    },
    dispose(): void {
      pipeline.dispose();
      fxaaRtt?.dispose();
      bloomPass?.dispose();
      scenePass.dispose();
    },
  };
}

function resolveInitialSize(options: KairosRendererOptions): { readonly w: number; readonly h: number } {
  const cw = options.container?.clientWidth ?? 0;
  const ch = options.container?.clientHeight ?? 0;
  const w = Math.max(1, options.width ?? (cw > 0 ? cw : (globalThis.innerWidth || 1280)));
  const h = Math.max(1, options.height ?? (ch > 0 ? ch : (globalThis.innerHeight || 720)));
  return { w, h };
}

function attachDeviceLost(renderer: WebGPURenderer, onDeviceLost: ((reason: string) => void) | undefined): void {
  if (onDeviceLost === undefined) return;
  const prevDeviceLost = renderer.onDeviceLost;
  renderer.onDeviceLost = (info: Parameters<typeof prevDeviceLost>[0]): void => {
    prevDeviceLost.call(renderer, info);
    onDeviceLost(info.reason ?? info.message);
  };
}

function mountCanvas3d(container: HTMLElement | undefined, canvas: HTMLCanvasElement): void {
  if (container === undefined) return;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  container.append(canvas);
}

interface NormViewport { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

const isNormViewport = (v: unknown): v is NormViewport =>
  Predicate.isObject(v) && typeof v.x === "number" && typeof v.y === "number" && typeof v.w === "number" && typeof v.h === "number";

/** Synchronizes ArrayCamera sub-viewports from `sub.userData.normViewport` (physical pixels inside post pipeline, logical pixels on direct canvas). */
export function syncArrayCameraViewports(camera: Camera, width: number, height: number, dpr: number, inPostPipeline: boolean): void {
  if (!(camera instanceof ArrayCamera)) return;
  const mult = inPostPipeline ? dpr : 1;
  const pw = width * mult;
  const ph = height * mult;
  for (const sub of camera.cameras) {
    const nv: unknown = sub.userData.normViewport;
    if (!isNormViewport(nv)) continue;
    sub.viewport ??= new Vector4();
    sub.viewport.set(Math.floor(nv.x * pw), Math.floor(nv.y * ph), Math.max(1, Math.floor(nv.w * pw)), Math.max(1, Math.floor(nv.h * ph)));
    if (sub instanceof PerspectiveCamera) {
      sub.aspect = (nv.w * width) / Math.max(1, nv.h * height);
      sub.updateProjectionMatrix();
    }
  }
}

export function resolve3dDrs(drsOpt: boolean | DrsOptions | undefined, externalDevice: boolean, nativeRtActive = false): DrsController | undefined {
  const enabled = drsOpt === undefined ? (!externalDevice && !nativeRtActive) : drsOpt !== false;
  return enabled ? createDrsController(Predicate.isObject(drsOpt) ? drsOpt : {}) : undefined;
}

function installThreeRTPasses(
  renderer: WebGPURenderer,
  installers: ReadonlyArray<(renderer: WebGPURenderer) => ThreeRTPassHandle | void> | undefined,
): ReadonlyArray<ThreeRTPassHandle> {
  if (installers === undefined || installers.length === 0) return [];
  const installed: ThreeRTPassHandle[] = [];
  for (const install of installers) {
    const handle = install(renderer);
    if (handle !== undefined) installed.push(handle);
  }
  return installed;
}

function validateRendererOptions(options: KairosRendererOptions): { readonly useMsaa: boolean; readonly useFxaa: boolean; readonly baseDpr: number } {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("createKairosRenderer requires options.container or options.canvas");
  }
  if (typeof globalThis.document === "undefined" && options.device === undefined) {
    throw new RangeError('createKairosRenderer in headless Bun/Dawn requires options.device (pass `device` from `kairos shot` / `openDawnHost`)');
  }
  const useMsaa = options.antialias === true;
  const useFxaa = options.fxaa ?? !useMsaa;
  const baseDpr = Math.min(globalThis.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5);
  return { useMsaa, useFxaa, baseDpr };
}

function buildWebGpuRenderer(options: KairosRendererOptions, useMsaa: boolean, baseDpr: number): WebGPURenderer {
  const renderer = new WebGPURenderer({
    antialias: useMsaa,
    ...(options.canvas === undefined ? {} : { canvas: options.canvas }),
    ...(options.device === undefined ? {} : { device: options.device }),
  });
  renderer.setPixelRatio(baseDpr);
  renderer.shadowMap.enabled = options.shadows !== false;
  renderer.toneMapping = options.toneMapping ?? ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 1.0;
  return renderer;
}

export async function createKairosRenderer(options: KairosRendererOptions): Promise<KairosRenderer> {
  const { useMsaa, useFxaa, baseDpr } = validateRendererOptions(options);
  const renderer = buildWebGpuRenderer(options, useMsaa, baseDpr);

  const { w: initW, h: initH } = resolveInitialSize(options);
  const sizeRef = { w: initW, h: initH };
  renderer.setSize(initW, initH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  mountCanvas3d(options.container, canvas);
  attachDeviceLost(renderer, options.onDeviceLost);

  const threeRT = readThreeRTState(renderer);
  const installedPasses = installThreeRTPasses(renderer, options.passes);

  const hud = options.hud;
  hud?.resize(initW, initH, baseDpr);
  const hudTex = hud === undefined ? undefined : createHudTexture(hud.canvas);
  const hudSync = { version: hud?.version ?? -1 };

  const bloomCfg = resolveBloomConfig(options.bloom);
  const postSpec: PostPipelineSpec = { bloomCfg, compose: options.compose, hudTex, useFxaa };
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined || hudTex !== undefined || useFxaa;
  const drsDriver = createDrsDriver(
    resolve3dDrs(options.drs, options.device !== undefined, threeRT.rayTracingEnabled),
    options.now,
    (scale) => { renderer.setPixelRatio(baseDpr * scale); },
  );

  const pipelineState: { handle: PipelineHandle | undefined; scene: Scene | undefined; camera: Camera | undefined } = {
    handle: undefined,
    scene: undefined,
    camera: undefined,
  };

  function disposePipeline(): void {
    pipelineState.handle?.dispose();
    pipelineState.handle = undefined;
    pipelineState.scene = undefined;
    pipelineState.camera = undefined;
  }

  function getOrBuildPipeline(scene: Scene, camera: Camera): PipelineHandle {
    if (pipelineState.handle !== undefined && pipelineState.scene === scene && pipelineState.camera === camera) {
      return pipelineState.handle;
    }
    disposePipeline();
    const handle = buildPostPipeline(renderer, scene, camera, postSpec);
    pipelineState.handle = handle;
    pipelineState.scene = scene;
    pipelineState.camera = camera;
    return handle;
  }

  function syncHudTexture(): void {
    if (hud === undefined || hudTex === undefined || hud.version === hudSync.version) return;
    hudSync.version = hud.version;
    hudTex.needsUpdate = true;
  }

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    threeRT,
    render(scene: Scene, camera: Camera): void {
      drsDriver.tick();
      syncHudTexture();
      // Sync ArrayCamera sub-viewports AFTER drsDriver.tick() so DRS pixelRatio changes take effect immediately!
      syncArrayCameraViewports(camera, sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale, needsPipeline);
      if (needsPipeline) {
        getOrBuildPipeline(scene, camera).pipeline.render();
        return;
      }
      renderer.render(scene, camera);
    },
    async warm(scene: Scene, camera: Camera): Promise<void> {
      syncHudTexture();
      syncArrayCameraViewports(camera, sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale, needsPipeline);
      await Promise.all(installedPasses.map((passHandle) => Promise.resolve(passHandle.prepare?.(scene, camera))));
      if (needsPipeline) {
        await getOrBuildPipeline(scene, camera).compileAsync();
        return;
      }
      if (typeof renderer.compileAsync === "function") await renderer.compileAsync(scene, camera);
    },
    resize(width: number, height: number, camera?: Camera): void {
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw new RangeError(`Invalid renderer size: ${String(width)}x${String(height)}`);
      sizeRef.w = Math.max(1, Math.floor(width));
      sizeRef.h = Math.max(1, Math.floor(height));
      renderer.setSize(sizeRef.w, sizeRef.h, false);
      hud?.resize(sizeRef.w, sizeRef.h, baseDpr);
      if (camera !== undefined) {
        syncArrayCameraViewports(camera, sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale, needsPipeline);
        if (camera instanceof PerspectiveCamera) {
          camera.aspect = sizeRef.w / sizeRef.h;
          camera.updateProjectionMatrix();
        }
      }
    },
    async dispose(): Promise<void> {
      disposePipeline();
      hudTex?.dispose();
      for (let i = installedPasses.length - 1; i >= 0; i -= 1) {
        installedPasses[i]?.dispose?.();
      }
      if (options.container !== undefined) canvas.remove();
      await renderer.dispose();
    },
  };
}
