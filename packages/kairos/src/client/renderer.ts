// kairos/client/renderer — WebGPU-first Three.js r188 renderer: economic T480 defaults (antialias:false + FXAA, maxPixelRatio:1.5,
// Bloom 0.25x, single composable pipeline scene -> bloom -> compose -> fxaa, DRS [1, 0.85, 0.75, 0.6] with CPU guard) & FixedLoop.

import { Predicate } from "effect";
import { ACESFilmicToneMapping, Node, RenderPipeline, WebGPURenderer, type PerspectiveCamera, type Scene } from "three/webgpu";
import { pass, renderOutput, rtt } from "three/tsl";
import { bloom } from "three/addons/tsl/display/BloomNode.js";
import { fxaa } from "three/addons/tsl/display/FXAANode.js";

export type RendererBackend = "webgpu" | "webgl2";

export interface BloomOptions {
  readonly strength?: number;
  readonly radius?: number;
  readonly threshold?: number;
  readonly resolutionScale?: number;
}

export interface DrsOptions {
  readonly steps?: ReadonlyArray<number>;
  readonly windowFrames?: number;
  readonly downThresholdMs?: number;
  readonly upThresholdMs?: number;
  readonly minStepIntervalSec?: number;
  readonly upStableSec?: number;
  readonly cpuGuardMinGain?: number;
  readonly cpuLockSec?: number;
}

export interface DrsController {
  readonly scale: number;
  readonly stepIndex: number;
  readonly cpuLocked: boolean;
  /** Feed frame duration in ms and monotonic clock in seconds; returns new scale when a step change occurs, or undefined. */
  sample(frameMs: number, nowSec: number): number | undefined;
  reset(): void;
}

const DEFAULT_DRS_STEPS = [1, 0.85, 0.75, 0.6] as const;

function medianOf(arr: ReadonlyArray<number>): number {
  const sorted = arr.toSorted((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return (sorted.length & 1) === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) * 0.5;
}

interface DrsState {
  idx: number;
  lastChangeSec: number;
  stableSinceSec: number;
  upWaitSec: number;
  lockedUntilSec: number;
  pendingBaselineMs: number | undefined;
  steppedUpAtSec: number;
}

function evaluateDrsWindow(
  med: number,
  nowSec: number,
  st: DrsState,
  cfg: { readonly steps: ReadonlyArray<number>; readonly downMs: number; readonly upMs: number; readonly minInterval: number; readonly baseUpWait: number; readonly cpuGain: number; readonly cpuLock: number },
): number | undefined {
  // 1. CPU guard check after a recent drop: if frame time did NOT improve by >= cpuGain (8%), revert and lock 30s!
  if (st.pendingBaselineMs !== undefined) {
    const improved = med <= st.pendingBaselineMs * (1 - cfg.cpuGain);
    st.pendingBaselineMs = undefined;
    if (!improved && st.idx > 0) {
      st.idx -= 1;
      st.lastChangeSec = nowSec;
      st.lockedUntilSec = nowSec + cfg.cpuLock;
      st.stableSinceSec = nowSec;
      return cfg.steps[st.idx];
    }
  }
  if (nowSec < st.lockedUntilSec || nowSec - st.lastChangeSec < cfg.minInterval) return undefined;
  // 2. Step down if median exceeds budget
  if (med > cfg.downMs) {
    st.stableSinceSec = nowSec;
    if (st.idx + 1 >= cfg.steps.length) return undefined;
    // Double up-cooldown only if dropping shortly after stepping up (within 15s)
    if (nowSec - st.steppedUpAtSec <= 15) st.upWaitSec = Math.min(60, st.upWaitSec * 2);
    st.steppedUpAtSec = -1e9;
    st.pendingBaselineMs = med;
    st.idx += 1;
    st.lastChangeSec = nowSec;
    return cfg.steps[st.idx];
  }
  // 3. Step up after stable window below upThresholdMs (17.2ms works on 60Hz vsync 16.67ms!)
  if (med <= cfg.upMs) {
    if (nowSec - st.stableSinceSec >= 30) st.upWaitSec = cfg.baseUpWait;
    if (st.idx > 0 && nowSec - st.stableSinceSec >= st.upWaitSec) {
      st.idx -= 1;
      st.lastChangeSec = nowSec;
      st.stableSinceSec = nowSec;
      st.steppedUpAtSec = nowSec;
      return cfg.steps[st.idx];
    }
    return undefined;
  }
  st.stableSinceSec = nowSec;
  return undefined;
}

export function createDrsController(options: DrsOptions = {}): DrsController {
  const steps = options.steps ?? DEFAULT_DRS_STEPS;
  if (steps.length === 0 || steps.some((s) => !Number.isFinite(s) || s <= 0 || s > 1)) {
    throw new RangeError("DRS steps must be non-empty finite scales in (0, 1]");
  }
  const cfg = {
    steps,
    windowFrames: Math.max(5, Math.floor(options.windowFrames ?? 45)),
    downMs: options.downThresholdMs ?? 18.5,
    upMs: options.upThresholdMs ?? 17.2,
    minInterval: options.minStepIntervalSec ?? 1.0,
    baseUpWait: options.upStableSec ?? 10.0,
    cpuGain: options.cpuGuardMinGain ?? 0.08,
    cpuLock: options.cpuLockSec ?? 30.0,
  };
  const samples: number[] = [];
  const st: DrsState = {
    idx: 0,
    lastChangeSec: -1e9,
    stableSinceSec: 0,
    upWaitSec: cfg.baseUpWait,
    lockedUntilSec: -1e9,
    pendingBaselineMs: undefined,
    steppedUpAtSec: -1e9,
  };
  const clockRef = { lastNow: -1e9 };

  return {
    get scale(): number { return steps[st.idx] ?? 1; },
    get stepIndex(): number { return st.idx; },
    get cpuLocked(): boolean { return clockRef.lastNow < st.lockedUntilSec; },
    sample(frameMs: number, nowSec: number): number | undefined {
      if (!Number.isFinite(frameMs) || frameMs < 0 || !Number.isFinite(nowSec)) return undefined;
      if (clockRef.lastNow === -1e9) st.stableSinceSec = nowSec;
      clockRef.lastNow = nowSec;
      // Tab blur / background throttling guard (>250ms gap resets window & stability timer without false drops!)
      if (frameMs > 250) {
        samples.length = 0;
        st.pendingBaselineMs = undefined;
        st.stableSinceSec = nowSec;
        return undefined;
      }
      samples.push(frameMs);
      if (samples.length < cfg.windowFrames) return undefined;
      const med = medianOf(samples);
      samples.length = 0;
      return evaluateDrsWindow(med, nowSec, st, cfg);
    },
    reset(): void {
      samples.length = 0;
      st.idx = 0;
      st.lastChangeSec = -1e9;
      st.stableSinceSec = 0;
      st.upWaitSec = cfg.baseUpWait;
      st.lockedUntilSec = -1e9;
      st.pendingBaselineMs = undefined;
      st.steppedUpAtSec = -1e9;
      clockRef.lastNow = -1e9;
    },
  };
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
  readonly compose?: (frame: Node) => Node;
  readonly drs?: boolean | DrsOptions;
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
  readonly compose: ((frame: Node) => Node) | undefined;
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

export async function createKairosRenderer(options: KairosRendererOptions): Promise<KairosRenderer> {
  if (options.container === undefined && options.canvas === undefined) {
    throw new RangeError("createKairosRenderer requires options.container or options.canvas");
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
  if (options.container !== undefined) {
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
    options.container.append(canvas);
  }
  attachDeviceLost(renderer, options.onDeviceLost);

  const bloomCfg = resolveBloomConfig(options.bloom);
  const postSpec: PostPipelineSpec = { bloomCfg, compose: options.compose, useFxaa };
  const needsPipeline = bloomCfg !== undefined || options.compose !== undefined || useFxaa;
  const drs = options.drs === false ? undefined : createDrsController(Predicate.isObject(options.drs) ? options.drs : {});
  const frameRef = { lastMs: -1 };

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
    get drsScale(): number { return drs?.scale ?? 1; },
    render(scene: Scene, camera: PerspectiveCamera): void {
      if (drs !== undefined) {
        const nowMs = performance.now();
        if (frameRef.lastMs >= 0) {
          const nextScale = drs.sample(nowMs - frameRef.lastMs, nowMs / 1000);
          if (nextScale !== undefined) renderer.setPixelRatio(baseDpr * nextScale);
        }
        frameRef.lastMs = nowMs;
      }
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
