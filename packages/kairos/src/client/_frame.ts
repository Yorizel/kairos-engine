// Internal backend-agnostic frame & renderer base utilities (ZERO three/pixi imports):
// ResolutionScaler (DRS with 60Hz VSync plateau probing + CPU guard), injectable-clock driver, canvas mount/auto-resize, and FixedLoop.

export interface ResolutionScalerOptions {
  readonly steps?: ReadonlyArray<number>;
  readonly windowFrames?: number;
  /** Number of initial frames ignored before evaluating resolution drops (default 45 — skips shader/load spikes!). */
  readonly warmupFrames?: number;
  readonly minStepIntervalSec?: number;
  readonly cpuGuardMinGain?: number;
}

export interface ResolutionScaler {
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
  if (isSameVsyncPlateau(med, baseline) && st.idx + 1 < cfg.steps.length) {
    st.idx += 1;
    st.lastChangeSec = nowSec;
    st.stableSinceSec = nowSec;
    return cfg.steps[st.idx];
  }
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

export function makeResolutionScaler(options: ResolutionScalerOptions = {}): ResolutionScaler {
  const steps = options.steps ?? DEFAULT_DRS_STEPS;
  if (steps.length === 0 || steps.some((s) => !Number.isFinite(s) || s <= 0 || s > 1)) {
    throw new RangeError("ResolutionScaler steps must be non-empty finite scales in (0, 1]");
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
  let lastNow = -1e9;

  return {
    get scale(): number { return steps[st.idx] ?? 1; },
    get stepIndex(): number { return st.idx; },
    get cpuLocked(): boolean { return lastNow < st.lockedUntilSec; },
    sample(frameMs: number, nowSec: number): number | undefined {
      if (!Number.isFinite(frameMs) || frameMs < 0 || !Number.isFinite(nowSec)) return undefined;
      if (lastNow === -1e9) st.stableSinceSec = nowSec;
      lastNow = nowSec;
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
      lastNow = -1e9;
    },
  };
}

export interface DrsDriver {
  readonly scale: number;
  tick(): void;
}

/** Shared canvas size resolver used by both 3D (`kairos/three`) and 2D (`kairos/pixi`) renderers. */
export function resolveCanvasSize(opts: { readonly container?: HTMLElement; readonly width?: number; readonly height?: number }): { readonly w: number; readonly h: number } {
  const cw = opts.container?.clientWidth ?? 0;
  const ch = opts.container?.clientHeight ?? 0;
  const w = Math.max(1, opts.width ?? (cw > 0 ? cw : (globalThis.innerWidth || 1280)));
  const h = Math.max(1, opts.height ?? (ch > 0 ? ch : (globalThis.innerHeight || 720)));
  return { w, h };
}

/** Shared canvas mounting helper for 3D and 2D renderers. */
export function mountCanvas(container: HTMLElement | undefined, canvas: HTMLCanvasElement): void {
  if (container === undefined) return;
  canvas.style.width = "100%";
  canvas.style.height = "100%";
  canvas.style.display = "block";
  container.append(canvas);
}

/** Optional ResizeObserver / window resize listener for `autoResize: true` on 3D & 2D renderers. */
export function attachAutoResize(
  container: HTMLElement | undefined,
  onResize: (w: number, h: number) => void,
): () => void {
  if (container !== undefined && typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      const w = container.clientWidth;
      const h = container.clientHeight;
      if (w > 0 && h > 0) onResize(w, h);
    });
    ro.observe(container);
    return () => { ro.disconnect(); };
  }
  if (typeof globalThis.addEventListener === "function" && typeof globalThis.removeEventListener === "function") {
    const handler = (): void => {
      const w = container !== undefined && container.clientWidth > 0 ? container.clientWidth : (globalThis.innerWidth || 0);
      const h = container !== undefined && container.clientHeight > 0 ? container.clientHeight : (globalThis.innerHeight || 0);
      if (w > 0 && h > 0) onResize(w, h);
    };
    globalThis.addEventListener("resize", handler);
    return () => { globalThis.removeEventListener("resize", handler); };
  }
  return () => {};
}

/** Injectable-clock DRS driver shared by both 3D and 2D renderers. */
export function createDrsDriver(
  drs: ResolutionScaler | undefined,
  now: (() => number) | undefined,
  applyScale: (scale: number) => void,
): DrsDriver {
  const readNow = now ?? (() => performance.now());
  let lastMs = -1;
  return {
    get scale(): number { return drs?.scale ?? 1; },
    tick(): void {
      if (drs === undefined) return;
      const nowMs = readNow();
      if (lastMs >= 0) {
        const nextScale = drs.sample(nowMs - lastMs, nowMs / 1000);
        if (nextScale !== undefined) applyScale(nextScale);
      }
      lastMs = nowMs;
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
  let active = false;
  let rafId = 0;
  let lastMs: number | undefined;
  let gen = 0;
  const isCurrent = (expectedGen: number): boolean => active && gen === expectedGen;

  function schedule(expectedGen: number): void {
    rafId = scheduler.request((nowMs: number) => {
      if (!isCurrent(expectedGen)) return;
      const rawDt = lastMs === undefined ? 1 / 60 : (nowMs - lastMs) / 1000;
      lastMs = nowMs;
      const clampedDt = Math.max(0, Math.min(0.1, rawDt));
      try {
        onFrame(clampedDt, nowMs);
      } catch (error: unknown) {
        if (isCurrent(expectedGen)) { active = false; gen += 1; }
        throw error;
      }
      if (isCurrent(expectedGen)) schedule(expectedGen);
    });
  }

  return {
    get running(): boolean { return active; },
    start(): void {
      if (active) return;
      active = true;
      lastMs = undefined;
      gen += 1;
      schedule(gen);
    },
    stop(): void {
      if (!active) return;
      active = false;
      gen += 1;
      scheduler.cancel(rafId);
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

export function makeFixedLoop(options: FixedLoopOptions): FixedLoop {
  if (!Number.isFinite(options.fixedDt) || options.fixedDt <= 0) {
    throw new RangeError(`Invalid fixedDt: ${String(options.fixedDt)}`);
  }
  const maxSubSteps = Math.max(1, Math.floor(options.maxSubSteps ?? 4));
  let accSec = 0;

  function tick(frameDtSec: number): number {
    const dt = Number.isFinite(frameDtSec) ? Math.max(0, Math.min(0.1, frameDtSec)) : 0;
    accSec += dt;
    let ran = 0;
    while (accSec >= options.fixedDt && ran < maxSubSteps) {
      options.capture?.();
      options.step();
      accSec -= options.fixedDt;
      ran += 1;
    }
    if (ran === maxSubSteps && accSec >= options.fixedDt) accSec = 0;
    options.render(accSec / options.fixedDt, dt);
    return ran;
  }

  const loop = makeRenderLoop((dtSec) => { tick(dtSec); }, options.scheduler);
  return {
    get running(): boolean { return loop.running; },
    start(): void { accSec = 0; loop.start(); },
    stop(): void { loop.stop(); },
    tick,
  };
}
