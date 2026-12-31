// kairos/client/renderer — WebGPU-first Three.js r188 renderer: economic T480 defaults (antialias:false + FXAA, maxPixelRatio:1.5,
// Bloom 0.25x, single composable pipeline scene -> bloom -> compose(Node<"vec4">) -> fxaa, DRS with VSync plateau probing & injectable clock) & FixedLoop.

import { Predicate } from "effect";
import { ACESFilmicToneMapping, Node, RenderPipeline, WebGPURenderer, type PerspectiveCamera, type Scene } from "three/webgpu";
import { pass, renderOutput, rtt } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { fxaa } from "three/addons/tsl/display/FXAANode.js";
import {
  createDrsController,
  createDrsDriver,
  createFixedLoop,
  type DrsController,
  type DrsDriver,
  type DrsOptions,
  type FixedLoop,
  type FixedLoopOptions,
  type FrameScheduler,
  type RenderLoop,
} from "./_frame.ts";

export {
  createDrsController,
  createDrsDriver,
  createFixedLoop,
  type DrsController,
  type DrsDriver,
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
  render(scene: Scene, camera: PerspectiveCamera): void;
  resize(width: number, height: number, camera?: PerspectiveCamera): void;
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
}

function resolveBloomConfig(bloomOpt: boolean | BloomOptions | undefined): ResolvedBloom | undefined {
  if (bloomOpt === undefined || bloomOpt === false) return undefined;
  if (bloomOpt === true) return { strength: 0.45, radius: 0.35, threshold: 0.85, resolutionScale: 0.25 };
  return {
    strength: bloomOpt.strength ?? 0.45,
    radius: bloomOpt.radius ?? 0.35,
    threshold: bloomOpt.threshold ?? 0.85,
    resolutionScale: Math.max(0.125, Math.min(1, bloomOpt.resolutionScale ?? 0.25)),
  };
}

interface PipelineHandle {
  readonly pipeline: RenderPipeline;
  dispose(): void;
}

interface PostPipelineSpec {
  readonly bloomCfg: ResolvedBloom | undefined;
  readonly compose: ((frame: Node<"vec4">) => Node) | undefined;
  readonly useFxaa: boolean;
}

function buildPostPipeline(renderer: WebGPURenderer, scene: Scene, camera: PerspectiveCamera, spec: PostPipelineSpec): PipelineHandle {
  const scenePass = pass(scene, camera);
  const sceneColor = scenePass.getTextureNode("output");
  const bloomPass = spec.bloomCfg === undefined ? undefined : bloom(sceneColor, spec.bloomCfg.strength, spec.bloomCfg.radius, spec.bloomCfg.threshold);
  if (bloomPass !== undefined && spec.bloomCfg !== undefined) bloomPass.setResolutionScale(spec.bloomCfg.resolutionScale);
  const withBloom = bloomPass === undefined ? sceneColor : bloomPass.add(sceneColor);
  const withCompose = spec.compose === undefined ? withBloom : spec.compose(withBloom);
  // FXAA requires tone-mapped sRGB input: run renderOutput -> rtt -> fxaa, set outputColorTransform = false, and dispose RTT cleanly!
  const rendered: unknown = spec.useFxaa ? renderOutput(withCompose) : undefined;
  const fxaaRtt = rendered instanceof Node ? rtt(rendered) : undefined;
  const finalOut = fxaaRtt instanceof Node ? fxaa(fxaaRtt) : withCompose;
  const pipeline = new RenderPipeline(renderer, finalOut);
  pipeline.outputColorTransform = !spec.useFxaa;
  return {
    pipeline,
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
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 1.0;

  const { w: initW, h: initH } = resolveInitialSize(options);
  renderer.setSize(initW, initH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  mountCanvas3d(options.container, canvas);
  attachDeviceLost(renderer, options.onDeviceLost);

  const bloomCfg = resolveBloomConfig(options.bloom);
  const postSpec: PostPipelineSpec = { bloomCfg, compose: options.compose, useFxaa };
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined || useFxaa;
  const drs = options.drs === false ? undefined : createDrsController(Predicate.isObject(options.drs) ? options.drs : {});
  const drsDriver = createDrsDriver(drs, options.now, (scale) => { renderer.setPixelRatio(baseDpr * scale); });

  const pipelineState: { handle: PipelineHandle | undefined; scene: Scene | undefined; camera: PerspectiveCamera | undefined } = {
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

  function getOrBuildPipeline(scene: Scene, camera: PerspectiveCamera): RenderPipeline {
    if (pipelineState.handle !== undefined && pipelineState.scene === scene && pipelineState.camera === camera) {
      return pipelineState.handle.pipeline;
    }
    disposePipeline();
    const handle = buildPostPipeline(renderer, scene, camera, postSpec);
    pipelineState.handle = handle;
    pipelineState.scene = scene;
    pipelineState.camera = camera;
    return handle.pipeline;
  }

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    get drsScale(): number { return drsDriver.scale; },
    render(scene: Scene, camera: PerspectiveCamera): void {
      drsDriver.tick();
      if (needsPipeline) {
        getOrBuildPipeline(scene, camera).render();
        return;
      }
      renderer.render(scene, camera);
    },
    resize(width: number, height: number, camera?: PerspectiveCamera): void {
      if (!Number.isFinite(width) || !Number.isFinite(height)) throw new RangeError(`Invalid renderer size: ${String(width)}x${String(height)}`);
      const w = Math.max(1, Math.floor(width));
      const h = Math.max(1, Math.floor(height));
      renderer.setSize(w, h, false);
      if (camera !== undefined) {
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      }
    },
    async dispose(): Promise<void> {
      disposePipeline();
      if (options.container !== undefined) canvas.remove();
      await renderer.dispose();
    },
  };
}
