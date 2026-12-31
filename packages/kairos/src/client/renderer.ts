// kairos/client/renderer — WebGPU-first Three.js r188 renderer: economic T480 defaults (antialias:false + FXAA, maxPixelRatio:1.5,
// Bloom 0.25x, single composable pipeline scene -> bloom -> compose(Node<"vec4">) -> fxaa, configurable toneMapping, generic Camera + ArrayCamera sub-viewports,
// kr.warm(scene, camera) on real post target, DRS with VSync plateau probing & injectable clock, off by default on external Dawn device) & FixedLoop.

import { Predicate } from "effect";
import {
  ACESFilmicToneMapping,
  ArrayCamera,
  Node,
  PerspectiveCamera,
  RenderPipeline,
  Vector4,
  WebGPURenderer,
  type Camera,
  type Scene,
  type ToneMapping,
} from "three/webgpu";
import { pass, renderOutput, rtt } from "three/tsl";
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
  render(scene: Scene, camera: Camera): void;
  /** Pre-compiles scene shaders against the real active post-process pass target (prevents first-frame hitches!). */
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
  readonly useFxaa: boolean;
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
  const rendered: unknown = spec.useFxaa ? renderOutput(withCompose) : undefined;
  const fxaaRtt = rendered instanceof Node ? rtt(rendered) : undefined;
  const finalOut = fxaaRtt instanceof Node ? fxaa(fxaaRtt) : withCompose;
  const pipeline = new RenderPipeline(renderer, finalOut);
  pipeline.outputColorTransform = !spec.useFxaa;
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

function resolve3dDrs(drsOpt: boolean | DrsOptions | undefined, externalDevice: boolean): DrsController | undefined {
  const enabled = drsOpt === undefined ? !externalDevice : drsOpt !== false;
  return enabled ? createDrsController(Predicate.isObject(drsOpt) ? drsOpt : {}) : undefined;
}

export async function createKairosRenderer(options: KairosRendererOptions): Promise<KairosRenderer> {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("createKairosRenderer requires options.container or options.canvas");
  }
  if (typeof globalThis.document === "undefined" && options.device === undefined) {
    throw new RangeError('createKairosRenderer in headless Bun/Dawn requires options.device (pass `device` from `kairos shot` / `openDawnHost`)');
  }
  const useMsaa = options.antialias === true;
  const useFxaa = options.fxaa ?? !useMsaa;
  const baseDpr = Math.min(globalThis.devicePixelRatio || 1, options.maxPixelRatio ?? 1.5);
  const renderer = new WebGPURenderer({
    antialias: useMsaa,
    ...(options.canvas === undefined ? {} : { canvas: options.canvas }),
    ...(options.device === undefined ? {} : { device: options.device }),
  });
  renderer.setPixelRatio(baseDpr);
  renderer.shadowMap.enabled = options.shadows !== false;
  renderer.toneMapping = options.toneMapping ?? ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 1.0;

  const { w: initW, h: initH } = resolveInitialSize(options);
  const sizeRef = { w: initW, h: initH };
  renderer.setSize(initW, initH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  mountCanvas3d(options.container, canvas);
  attachDeviceLost(renderer, options.onDeviceLost);

  const bloomCfg = resolveBloomConfig(options.bloom);
  const postSpec: PostPipelineSpec = { bloomCfg, compose: options.compose, useFxaa };
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined || useFxaa;
  const drsDriver = createDrsDriver(resolve3dDrs(options.drs, options.device !== undefined), options.now, (scale) => { renderer.setPixelRatio(baseDpr * scale); });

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

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    render(scene: Scene, camera: Camera): void {
      drsDriver.tick();
      // Sync ArrayCamera sub-viewports AFTER drsDriver.tick() so DRS pixelRatio changes take effect immediately!
      syncArrayCameraViewports(camera, sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale, needsPipeline);
      if (needsPipeline) {
        getOrBuildPipeline(scene, camera).pipeline.render();
        return;
      }
      renderer.render(scene, camera);
    },
    async warm(scene: Scene, camera: Camera): Promise<void> {
      syncArrayCameraViewports(camera, sizeRef.w, sizeRef.h, baseDpr * drsDriver.scale, needsPipeline);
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
      if (options.container !== undefined) canvas.remove();
      await renderer.dispose();
    },
  };
}
