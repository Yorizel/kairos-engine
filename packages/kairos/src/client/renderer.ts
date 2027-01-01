// kairos/client/renderer — WebGPU-first Three.js r188 renderer (`makeRenderer`): economic defaults (antialias:false + FXAA, maxPixelRatio:1.5,
// Bloom 0.25x, single composable pipeline scene -> bloom -> compose -> renderOutput -> fxaa -> HUD overlay),
// generic acceleration `passes` hook, optional `autoResize`, generic Camera + ArrayCamera sub-viewports, warm() & ResolutionScaler.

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
  attachAutoResize,
  createDrsDriver,
  makeResolutionScaler,
  mountCanvas,
  resolveCanvasSize,
  type ResolutionScaler,
  type ResolutionScalerOptions,
} from "./_frame.ts";
import type { HudCanvasLike, HudSurface } from "./hud.ts";

export type RendererBackend = "webgpu" | "webgl2";

export interface BloomOptions {
  readonly strength?: number;
  readonly radius?: number;
  readonly threshold?: number;
  readonly resolutionScale?: number;
  /** Number of separable blur mip levels (`1..5`, default `2` = 6 total GPU passes instead of 12). */
  readonly bloomPasses?: number;
}

export interface RenderPassHandle {
  prepare?(scene: Scene, camera: Camera): Promise<void> | void;
  dispose?(): void;
}

export interface RendererOptions {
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
  /** Optional Canvas2D HUD surface composited post-tonemap directly inside the WebGPU RenderPipeline. */
  readonly hud?: HudSurface;
  /** Optional runtime render-pass hooks installed on the underlying WebGPURenderer. */
  readonly passes?: ReadonlyArray<(renderer: WebGPURenderer) => RenderPassHandle | void>;
  /** Automatically resizes renderer (and HUD) when container/window dimensions change (default `false`). */
  readonly autoResize?: boolean;
  readonly drs?: boolean | ResolutionScalerOptions;
  /** Optional monotonic clock in ms for deterministic DRS sampling (defaults to `performance.now`). */
  readonly now?: () => number;
  readonly onDeviceLost?: (reason: string) => void;
}

export interface ThreeRenderer {
  readonly renderer: WebGPURenderer;
  readonly backend: RendererBackend;
  readonly canvas: HTMLCanvasElement;
  readonly drsScale: number;
  render(scene: Scene, camera: Camera): void;
  /** Pre-compiles scene shaders against the real active post-process pass target and prepares attached passes. */
  warm(scene: Scene, camera: Camera): Promise<void>;
  resize(width: number, height: number, camera?: Camera): void;
  dispose(): Promise<void>;
}

function detectBackend(renderer: WebGPURenderer): RendererBackend {
  const backend: unknown = renderer.backend;
  if (Predicate.isObject(backend) && backend.isWebGPUBackend === true) return "webgpu";
  return "webgl2";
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

function resolveBloomConfig(bloomOpt: boolean | BloomOptions | undefined): ResolvedBloom | undefined {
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

function configureBloomMips(bloomPass: ReturnType<typeof bloom>, mips: number): void {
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

function attachDeviceLost(renderer: WebGPURenderer, onDeviceLost: ((reason: string) => void) | undefined): void {
  if (onDeviceLost === undefined) return;
  const prevDeviceLost = renderer.onDeviceLost;
  renderer.onDeviceLost = (info: Parameters<typeof prevDeviceLost>[0]): void => {
    prevDeviceLost.call(renderer, info);
    onDeviceLost(info.reason ?? info.message);
  };
}

interface NormViewport { readonly x: number; readonly y: number; readonly w: number; readonly h: number }

const isNormViewport = (v: unknown): v is NormViewport =>
  Predicate.isObject(v) && typeof v.x === "number" && typeof v.y === "number" && typeof v.w === "number" && typeof v.h === "number";

function syncArrayCameraViewports(camera: Camera, width: number, height: number, dpr: number, inPostPipeline: boolean): void {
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

function resolve3dDrs(drsOpt: boolean | ResolutionScalerOptions | undefined, externalDevice: boolean): ResolutionScaler | undefined {
  const enabled = drsOpt === undefined ? !externalDevice : drsOpt !== false;
  return enabled ? makeResolutionScaler(Predicate.isObject(drsOpt) ? drsOpt : {}) : undefined;
}

function installPasses(
  renderer: WebGPURenderer,
  installers: ReadonlyArray<(renderer: WebGPURenderer) => RenderPassHandle | void> | undefined,
): ReadonlyArray<RenderPassHandle> {
  if (installers === undefined || installers.length === 0) return [];
  const installed: RenderPassHandle[] = [];
  try {
    for (const install of installers) {
      const handle = install(renderer);
      if (handle !== undefined) installed.push(handle);
    }
    return installed;
  } catch (err: unknown) {
    for (let i = installed.length - 1; i >= 0; i -= 1) installed[i]?.dispose?.();
    throw err;
  }
}

function validateRendererOptions(options: RendererOptions): { readonly useMsaa: boolean; readonly useFxaa: boolean; readonly baseDpr: number } {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("makeRenderer requires options.container or options.canvas");
  }
  if (typeof globalThis.document === "undefined" && options.device === undefined) {
    throw new RangeError('makeRenderer in headless Bun/Dawn requires options.device (pass `device` from `kairos shot`)');
  }
  const useMsaa = options.antialias === true;
  const useFxaa = options.fxaa ?? !useMsaa;
  const baseDpr = Math.min(globalThis.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5);
  return { useMsaa, useFxaa, baseDpr };
}

function buildWebGpuRenderer(options: RendererOptions, useMsaa: boolean, baseDpr: number): WebGPURenderer {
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

export async function makeRenderer(options: RendererOptions): Promise<ThreeRenderer> {
  const { useMsaa, useFxaa, baseDpr } = validateRendererOptions(options);
  const renderer = buildWebGpuRenderer(options, useMsaa, baseDpr);

  const initSize = resolveCanvasSize(options);
  let curW = initSize.w;
  let curH = initSize.h;
  renderer.setSize(curW, curH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  mountCanvas(options.container, canvas);
  attachDeviceLost(renderer, options.onDeviceLost);

  const installedPasses = installPasses(renderer, options.passes);
  const hud = options.hud;
  hud?.resize(curW, curH, baseDpr);
  const hudTex = hud === undefined ? undefined : createHudTexture(hud.canvas);
  let hudVersion = hud?.version ?? -1;

  const bloomCfg = resolveBloomConfig(options.bloom);
  const postSpec: PostPipelineSpec = { bloomCfg, compose: options.compose, hudTex, useFxaa };
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined || hudTex !== undefined || useFxaa;
  const drsDriver = createDrsDriver(
    resolve3dDrs(options.drs, options.device !== undefined),
    options.now,
    (scale) => { renderer.setPixelRatio(baseDpr * scale); },
  );

  let pipelineHandle: PipelineHandle | undefined;
  let pipelineScene: Scene | undefined;
  let pipelineCamera: Camera | undefined;
  let lastCamera: Camera | undefined;

  function disposePipeline(): void {
    pipelineHandle?.dispose();
    pipelineHandle = undefined;
    pipelineScene = undefined;
    pipelineCamera = undefined;
  }

  function getOrBuildPipeline(scene: Scene, camera: Camera): PipelineHandle {
    if (pipelineHandle !== undefined && pipelineScene === scene && pipelineCamera === camera) return pipelineHandle;
    disposePipeline();
    pipelineHandle = buildPostPipeline(renderer, scene, camera, postSpec);
    pipelineScene = scene;
    pipelineCamera = camera;
    return pipelineHandle;
  }

  function syncHudTexture(): void {
    if (hud === undefined || hudTex === undefined || hud.version === hudVersion) return;
    hudVersion = hud.version;
    hudTex.needsUpdate = true;
  }

  function resize(width: number, height: number, camera?: Camera): void {
    if (!Number.isFinite(width) || !Number.isFinite(height)) throw new RangeError(`Invalid renderer size: ${String(width)}x${String(height)}`);
    curW = Math.max(1, Math.floor(width));
    curH = Math.max(1, Math.floor(height));
    renderer.setSize(curW, curH, false);
    hud?.resize(curW, curH, baseDpr);
    const cam = camera ?? lastCamera;
    if (cam !== undefined) {
      syncArrayCameraViewports(cam, curW, curH, baseDpr * drsDriver.scale, needsPipeline);
      if (cam instanceof PerspectiveCamera) {
        cam.aspect = curW / curH;
        cam.updateProjectionMatrix();
      }
    }
  }

  const stopAutoResize = options.autoResize === true ? attachAutoResize(options.container, (w, h) => { resize(w, h); }) : () => {};

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    render(scene: Scene, camera: Camera): void {
      lastCamera = camera;
      drsDriver.tick();
      syncHudTexture();
      syncArrayCameraViewports(camera, curW, curH, baseDpr * drsDriver.scale, needsPipeline);
      if (needsPipeline) {
        getOrBuildPipeline(scene, camera).pipeline.render();
        return;
      }
      renderer.render(scene, camera);
    },
    async warm(scene: Scene, camera: Camera): Promise<void> {
      lastCamera = camera;
      syncHudTexture();
      syncArrayCameraViewports(camera, curW, curH, baseDpr * drsDriver.scale, needsPipeline);
      await Promise.all(installedPasses.map((passHandle) => Promise.resolve(passHandle.prepare?.(scene, camera))));
      if (needsPipeline) {
        await getOrBuildPipeline(scene, camera).compileAsync();
        return;
      }
      if (typeof renderer.compileAsync === "function") await renderer.compileAsync(scene, camera);
    },
    resize,
    async dispose(): Promise<void> {
      stopAutoResize();
      disposePipeline();
      hudTex?.dispose();
      for (let i = installedPasses.length - 1; i >= 0; i -= 1) installedPasses[i]?.dispose?.();
      if (options.container !== undefined) canvas.remove();
      await renderer.dispose();
    },
  };
}
