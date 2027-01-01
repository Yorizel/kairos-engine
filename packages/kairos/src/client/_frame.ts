// Internal backend-agnostic frame utilities (ZERO three/pixi imports):
// DRS controller with 60Hz VSync plateau probing + CPU guard, injectable-clock DRS driver, and FixedLoop.

export interface DrsOptions {
  readonly steps?: ReadonlyArray<number>;
  readonly windowFrames?: number;
  /** Number of initial frames ignored before DRS evaluates resolution drops (default 45 — skips shader/load spikes on ThinkPad T480!). */
  readonly warmupFrames?: number;
  readonly minStepIntervalSec?: number;
  readonly cpuGuardMinGain?: number;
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
const VSYNC_60_MS = 1000 / 60;

function medianOf(arr: ReadonlyArray<number>): number {
  const sorted = arr.toSorted((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return (sorted.length & 1) === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) * 0.5;
}

// Detects 60Hz VSync quantization plateaus (33.3ms, 50.0ms, 66.7ms... within ±1.5ms) where a real GPU improvement
// (e.g. 24ms -> 19ms) still quantizes to the same VSync multiple until a deeper DRS step crosses the boundary!
function isSameVsyncPlateau(med: number, baseline: number): boolean {
  if (med < 30 || Math.abs(med - baseline) > 1.5) return false;
  const k = Math.round(med / VSYNC_60_MS);
  return k >= 2 && Math.abs(med - k * VSYNC_60_MS) <= 1.5;
}

interface DrsState {
  idx: number;
  warmed: number;
  lastChangeSec: number;
  stableSinceSec: number;
  upWaitSec: number;
  lockedUntilSec: number;
  probeBaselineMs: number | undefined;
  probeStartIdx: number;
  steppedUpAtSec: number;
}

interface DrsCfg {
  readonly steps: ReadonlyArray<number>;
  readonly windowFrames: number;
  readonly warmupFrames: number;
  readonly downMs: number;
  readonly upMs: number;
  readonly minInterval: number;
  readonly baseUpWait: number;
  readonly cpuGain: number;
  readonly cpuLock: number;
}

function evaluateProbe(med: number, nowSec: number, st: DrsState, cfg: DrsCfg): number | undefined {
  const baseline = st.probeBaselineMs;
  if (baseline === undefined) return undefined;
  const improved = med <= baseline * (1 - cfg.cpuGain) || med <= cfg.upMs;
  if (improved) {
    st.probeBaselineMs = undefined;
    return undefined;
  }
  // Under 60Hz VSync quantization (e.g. 33.3ms -> 33.3ms), keep probing lower tiers before blaming CPU!
  if (isSameVsyncPlateau(med, baseline) && st.idx + 1 < cfg.steps.length) {
    st.idx += 1;
    st.lastChangeSec = nowSec;
    st.stableSinceSec = nowSec;
    return cfg.steps[st.idx];
  }
  // Truly CPU-bound (uncapped non-gain OR exhausted lowest tier under VSync): revert to pre-probe tier & lock!
  st.probeBaselineMs = undefined;
  st.idx = st.probeStartIdx;
  st.lastChangeSec = nowSec;
  st.lockedUntilSec = nowSec + cfg.cpuLock;
  st.stableSinceSec = nowSec;
  return cfg.steps[st.idx];
}

function evaluateDrsWindow(med: number, nowSec: number, st: DrsState, cfg: DrsCfg): number | undefined {
  if (st.probeBaselineMs !== undefined) {
    const probeChange = evaluateProbe(med, nowSec, st, cfg);
    if (probeChange !== undefined) return probeChange;
  }
  if (nowSec < st.lockedUntilSec || nowSec - st.lastChangeSec < cfg.minInterval) return undefined;
  if (med > cfg.downMs) {
    st.stableSinceSec = nowSec;
    if (st.idx + 1 >= cfg.steps.length) return undefined;
    if (nowSec - st.steppedUpAtSec <= 15) st.upWaitSec = Math.min(60, st.upWaitSec * 2);
    st.steppedUpAtSec = -1e9;
    st.probeBaselineMs = med;
    st.probeStartIdx = st.idx;
    st.idx += 1;
    st.lastChangeSec = nowSec;
    return cfg.steps[st.idx];
  }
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
  const cfg: DrsCfg = {
    steps,
    windowFrames: Math.max(5, Math.floor(options.windowFrames ?? 45)),
    warmupFrames: Math.max(0, Math.floor(options.warmupFrames ?? 45)),
    downMs: 18.5,
    upMs: 17.2,
    minInterval: options.minStepIntervalSec ?? 1.0,
    baseUpWait: 10.0,
    cpuGain: options.cpuGuardMinGain ?? 0.08,
    cpuLock: 30.0,
  };
  const samples: number[] = [];
  const st: DrsState = {
    idx: 0,
    warmed: 0,
    lastChangeSec: -1e9,
    stableSinceSec: 0,
    upWaitSec: cfg.baseUpWait,
    lockedUntilSec: -1e9,
    probeBaselineMs: undefined,
    probeStartIdx: 0,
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
      if (st.warmed < cfg.warmupFrames) {
        st.warmed += 1;
        st.stableSinceSec = nowSec;
        return undefined;
      }
      if (frameMs > 250) {
        samples.length = 0;
        st.probeBaselineMs = undefined;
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
      st.warmed = 0;
      st.lastChangeSec = -1e9;
      st.stableSinceSec = 0;
      st.upWaitSec = cfg.baseUpWait;
      st.lockedUntilSec = -1e9;
      st.probeBaselineMs = undefined;
      st.probeStartIdx = 0;
      st.steppedUpAtSec = -1e9;
      clockRef.lastNow = -1e9;
    },
  };
}

export interface DrsDriver {
  readonly scale: number;
  tick(): void;
}

/** Injectable-clock DRS driver shared by both 3D (`client/renderer`) and 2D (`client-2d/renderer`). */
export function createDrsDriver(
  drs: DrsController | undefined,
  now: (() => number) | undefined,
  applyScale: (scale: number) => void,
): DrsDriver {
  const readNow = now ?? (() => performance.now());
  const ref = { lastMs: -1 };
  return {
    get scale(): number { return drs?.scale ?? 1; },
    tick(): void {
      if (drs === undefined) return;
      const nowMs = readNow();
      if (ref.lastMs >= 0) {
        const nextScale = drs.sample(nowMs - ref.lastMs, nowMs / 1000);
        if (nextScale !== undefined) applyScale(nextScale);
      }
      ref.lastMs = nowMs;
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
