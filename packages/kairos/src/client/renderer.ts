// kairos/client/renderer — WebGPU-first Three.js r188 renderer (shadows + ACES tone mapping on by default, post-bloom `compose`, safe device-lost) & FixedLoop.

import { Predicate } from "effect";
import { ACESFilmicToneMapping, Node, RenderPipeline, WebGPURenderer, type PerspectiveCamera, type Scene } from "three/webgpu";
import { pass } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";

export type RendererBackend = "webgpu" | "webgl2";

export interface BloomOptions {
  readonly strength?: number;
  readonly radius?: number;
  readonly threshold?: number;
}

export interface KairosRendererOptions {
  readonly container: HTMLElement;
  readonly antialias?: boolean;
  readonly maxPixelRatio?: number;
  readonly shadows?: boolean;
  readonly exposure?: number;
  readonly bloom?: boolean | BloomOptions;
  readonly compose?: (frame: Node) => Node;
  readonly onDeviceLost?: (reason: string) => void;
}

export interface KairosRenderer {
  readonly renderer: WebGPURenderer;
  readonly backend: RendererBackend;
  readonly canvas: HTMLCanvasElement;
  render(scene: Scene, camera: PerspectiveCamera): void;
  resize(width: number, height: number, camera?: PerspectiveCamera): void;
  dispose(): Promise<void>;
}

function detectBackend(renderer: WebGPURenderer): RendererBackend {
  const backend: unknown = renderer.backend;
  if (Predicate.isObject(backend) && backend.isWebGPUBackend === true) return "webgpu";
  return "webgl2";
}

function resolveBloomConfig(bloomOpt: boolean | BloomOptions | undefined): { readonly strength: number; readonly radius: number; readonly threshold: number } | undefined {
  if (bloomOpt === undefined || bloomOpt === false) return undefined;
  if (bloomOpt === true) return { strength: 0.45, radius: 0.35, threshold: 0.85 };
  return {
    strength: bloomOpt.strength ?? 0.45,
    radius: bloomOpt.radius ?? 0.35,
    threshold: bloomOpt.threshold ?? 0.85,
  };
}

interface PipelineHandle {
  readonly pipeline: RenderPipeline;
  dispose(): void;
}

function buildPostPipeline(
  renderer: WebGPURenderer,
  scene: Scene,
  camera: PerspectiveCamera,
  bloomCfg: { readonly strength: number; readonly radius: number; readonly threshold: number } | undefined,
  compose: ((frame: Node) => Node) | undefined,
): PipelineHandle {
  const scenePass = pass(scene, camera);
  const sceneColor = scenePass.getTextureNode("output");
  const bloomPass = bloomCfg === undefined ? undefined : bloom(sceneColor, bloomCfg.strength, bloomCfg.radius, bloomCfg.threshold);
  const withBloom: unknown = bloomPass === undefined ? sceneColor : bloomPass.add(sceneColor);
  if (!(withBloom instanceof Node)) {
    bloomPass?.dispose();
    scenePass.dispose();
    throw new RangeError("Failed to compose RenderPipeline outputNode");
  }
  const finalOut: unknown = compose === undefined ? withBloom : compose(withBloom);
  if (!(finalOut instanceof Node)) {
    bloomPass?.dispose();
    scenePass.dispose();
    throw new RangeError("compose(frame) must return a Three.js TSL Node");
  }
  const pipeline = new RenderPipeline(renderer, finalOut);
  return {
    pipeline,
    dispose(): void {
      pipeline.dispose();
      bloomPass?.dispose();
      scenePass.dispose();
    },
  };
}

export async function createKairosRenderer(options: KairosRendererOptions): Promise<KairosRenderer> {
  const maxDpr = options.maxPixelRatio ?? 2;
  const renderer = new WebGPURenderer({ antialias: options.antialias ?? true });
  renderer.setPixelRatio(Math.min(globalThis.devicePixelRatio || 1, maxDpr));
  renderer.shadowMap.enabled = options.shadows !== false;
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure ?? 1.0;

  const initW = Math.max(1, options.container.clientWidth || globalThis.innerWidth || 1280);
  const initH = Math.max(1, options.container.clientHeight || globalThis.innerHeight || 720);
  renderer.setSize(initW, initH, false);
  await renderer.init();

  const canvas = renderer.domElement;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  options.container.append(canvas);

  const prevDeviceLost = renderer.onDeviceLost;
  if (options.onDeviceLost !== undefined) {
    const userHandler = options.onDeviceLost;
    renderer.onDeviceLost = (info: Parameters<typeof prevDeviceLost>[0]): void => {
      prevDeviceLost.call(renderer, info);
      userHandler(info.reason ?? info.message);
    };
  }

  const bloomCfg = resolveBloomConfig(options.bloom);
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined;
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
    const handle = buildPostPipeline(renderer, scene, camera, bloomCfg, options.compose);
    pipelineState.handle = handle;
    pipelineState.scene = scene;
    pipelineState.camera = camera;
    return handle.pipeline;
  }

  return {
    renderer,
    backend: detectBackend(renderer),
    canvas,
    render(scene: Scene, camera: PerspectiveCamera): void {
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
      canvas.remove();
      await renderer.dispose();
    },
  };
}

export interface RenderLoop {
  start(): void;
  stop(): void;
  readonly running: boolean;
}

export interface FrameScheduler {
  request(cb: (nowMs: number) => void): number;
  cancel(id: number): void;
}

const defaultFrameScheduler: FrameScheduler = {
  request: (cb) => requestAnimationFrame(cb),
  cancel: (id) => { cancelAnimationFrame(id); },
};

function makeRenderLoop(
  onFrame: (dtSec: number, nowMs: number) => void,
  scheduler: FrameScheduler = defaultFrameScheduler,
): RenderLoop {
  const state: { active: boolean; rafId: number; lastMs: number | undefined; gen: number } = { active: false, rafId: 0, lastMs: undefined, gen: 0 };
  const isCurrent = (expectedGen: number): boolean => state.active && state.gen === expectedGen;

  function schedule(expectedGen: number): void {
    state.rafId = scheduler.request((nowMs: number) => {
      if (!isCurrent(expectedGen)) return;
      const rawDt = state.lastMs === undefined ? 1 / 60 : (nowMs - state.lastMs) / 1000;
      state.lastMs = nowMs;
      const clampedDt = Math.max(0, Math.min(0.1, rawDt));
      try {
        onFrame(clampedDt, nowMs);
      } catch (error: unknown) {
        if (isCurrent(expectedGen)) { state.active = false; state.gen += 1; }
        throw error;
      }
      if (isCurrent(expectedGen)) schedule(expectedGen);
    });
  }

  return {
    get running(): boolean { return state.active; },
    start(): void {
      if (state.active) return;
      state.active = true;
      state.lastMs = undefined;
      state.gen += 1;
      schedule(state.gen);
    },
    stop(): void {
      if (!state.active) return;
      state.active = false;
      state.gen += 1;
      scheduler.cancel(state.rafId);
    },
  };
}

export interface FixedLoopOptions {
  readonly fixedDt: number;
  readonly maxSubSteps?: number;
  readonly capture?: () => void;
  readonly step: () => void;
  readonly render: (alpha: number, frameDtSec: number) => void;
  readonly scheduler?: FrameScheduler;
}

export interface FixedLoop extends RenderLoop {
  tick(frameDtSec: number): number;
}

export function createFixedLoop(options: FixedLoopOptions): FixedLoop {
  if (!Number.isFinite(options.fixedDt) || options.fixedDt <= 0) {
    throw new RangeError(`Invalid fixedDt: ${String(options.fixedDt)}`);
  }
  const maxSubSteps = Math.max(1, Math.floor(options.maxSubSteps ?? 4));
  const acc = { sec: 0 };

  function tick(frameDtSec: number): number {
    const dt = Number.isFinite(frameDtSec) ? Math.max(0, Math.min(0.1, frameDtSec)) : 0;
    acc.sec += dt;
    const ran = { count: 0 };
    while (acc.sec >= options.fixedDt && ran.count < maxSubSteps) {
      options.capture?.();
      options.step();
      acc.sec -= options.fixedDt;
      ran.count += 1;
    }
    if (ran.count === maxSubSteps && acc.sec >= options.fixedDt) acc.sec = 0;
    options.render(acc.sec / options.fixedDt, dt);
    return ran.count;
  }

  const loop = makeRenderLoop((dtSec) => { tick(dtSec); }, options.scheduler);
  return {
    get running(): boolean { return loop.running; },
    start(): void { acc.sec = 0; loop.start(); },
    stop(): void { loop.stop(); },
    tick,
  };
}
