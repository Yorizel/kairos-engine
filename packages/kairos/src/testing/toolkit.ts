// kairos/testing/toolkit — World-Class Headless Testing Pro Toolkit (0 Chrome, 0 mocks):
// `assertSaveRoundTrip`, `profileSystems`, `makeTestWorld`, and `runMatrix` (balance/seed/case sweeps with min/p50/p95/max).

import { decodeWorldState } from "../net/_codec.ts";
import type { StateHash } from "../protocol/ids.ts";
import { internalSetWorldProfiler } from "../sim/_world_internal.ts";
import type { PluginDef } from "../sim/plugin.ts";
import { makeWorld, type World, type WorldOptions } from "../sim/world.ts";

declare const performance: { now(): number } | undefined;

export interface SaveRoundTripReport {
  readonly ticks: number;
  readonly splitTick: number;
  readonly stateHash: StateHash;
  readonly jsonBytes: number;
}

/**
 * Proves bit-for-bit save/restore determinism in 1 line:
 * `run(N)` MUST produce the exact same `StateHash` as `run(floor(N/2)) -> JSON save/parse -> restore() -> run(N - floor(N/2))`!
 */
export function assertSaveRoundTrip(
  createWorld: () => World,
  ticks: number,
  onTick?: (world: World, tickIndex: number) => void,
): SaveRoundTripReport {
  if (!Number.isInteger(ticks) || ticks < 2) {
    throw new RangeError(`assertSaveRoundTrip requires integer ticks >= 2, got ${String(ticks)}`);
  }
  const splitTick = Math.floor(ticks / 2);

  const baseline = createWorld();
  for (let i = 0; i < ticks; i += 1) {
    onTick?.(baseline, i);
    baseline.step();
  }
  const expectedHash = baseline.stateHash();

  const split = createWorld();
  for (let i = 0; i < splitTick; i += 1) {
    onTick?.(split, i);
    split.step();
  }
  const json = JSON.stringify(split.save());
  const parsed = decodeWorldState(JSON.parse(json));
  const restored = createWorld();
  restored.restore(parsed);
  for (let i = splitTick; i < ticks; i += 1) {
    onTick?.(restored, i);
    restored.step();
  }
  const actualHash = restored.stateHash();
  if (actualHash !== expectedHash) {
    throw new RangeError(
      `Save round-trip StateHash mismatch at tick ${String(ticks)} (split @ ${String(splitTick)}): expected ${String(expectedHash)}, got ${String(actualHash)}`,
    );
  }
  return { ticks, splitTick, stateHash: actualHash, jsonBytes: json.length };
}

export interface SystemProfileEntry {
  readonly id: string;
  readonly calls: number;
  readonly totalMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
}

export interface SystemProfileReport {
  readonly ticks: number;
  readonly totalMs: number;
  readonly systems: ReadonlyArray<SystemProfileEntry>;
}

function percentile(sorted: ReadonlyArray<number>, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx] ?? 0;
}

const nowMs = (): number => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** Measures per-system `p50 / p95 / max / total ms` across `ticks` (sorted slowest-first) without mutating simulation determinism. */
export function profileSystems(
  world: World,
  ticks: number,
  onTick?: (world: World, tickIndex: number) => void,
): SystemProfileReport {
  if (!Number.isInteger(ticks) || ticks <= 0) {
    throw new RangeError(`profileSystems requires positive integer ticks, got ${String(ticks)}`);
  }
  const samples = new Map<string, number[]>();
  internalSetWorldProfiler(world, (sysId, run) => {
    const t0 = nowMs();
    run();
    const dt = nowMs() - t0;
    const list = samples.get(sysId);
    if (list === undefined) samples.set(sysId, [dt]);
    else list.push(dt);
  });
  let totalMs = 0;
  try {
    const startAll = nowMs();
    for (let i = 0; i < ticks; i += 1) {
      onTick?.(world, i);
      world.step();
    }
    totalMs = nowMs() - startAll;
  } finally {
    internalSetWorldProfiler(world, undefined);
  }
  const systems: SystemProfileEntry[] = [];
  for (const [id, list] of samples) {
    const sorted = list.toSorted((a, b) => a - b);
    let sum = 0;
    for (const v of sorted) sum += v;
    systems.push({
      id,
      calls: sorted.length,
      totalMs: sum,
      p50Ms: percentile(sorted, 0.5),
      p95Ms: percentile(sorted, 0.95),
      maxMs: sorted[sorted.length - 1] ?? 0,
    });
  }
  systems.sort((a, b) => b.totalMs - a.totalMs);
  return { ticks, totalMs, systems };
}

/** 1-line isolated test World harness booting 1 plugin (or a plugin list) with deterministic defaults in < 2 ms! */
export function makeTestWorld(
  plugins: PluginDef | ReadonlyArray<PluginDef>,
  options?: Omit<WorldOptions, "plugins">,
): World {
  const list = Array.isArray(plugins) ? plugins : [plugins];
  return makeWorld({ seed: 1, capacity: 64, ...options, plugins: list });
}

export interface MatrixCaseOutcome {
  readonly ok: boolean;
  readonly metrics?: Readonly<Record<string, number>>;
}

export interface MatrixMetricStats {
  readonly min: number;
  readonly p50: number;
  readonly p95: number;
  readonly max: number;
}

export interface MatrixReport<TCase> {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly metrics: Readonly<Record<string, MatrixMetricStats>>;
  readonly outcomes: ReadonlyArray<{ readonly input: TCase; readonly outcome: MatrixCaseOutcome }>;
}

/** Runs N headless data cases (builds/classes/seeds/scenarios) and aggregates pass rate + `min / p50 / p95 / max` per metric! */
export function runMatrix<TCase>(
  cases: ReadonlyArray<TCase>,
  run: (input: TCase, index: number) => MatrixCaseOutcome,
): MatrixReport<TCase> {
  const outcomes: Array<{ readonly input: TCase; readonly outcome: MatrixCaseOutcome }> = [];
  const metricBuckets = new Map<string, number[]>();
  let passed = 0;
  for (let i = 0; i < cases.length; i += 1) {
    const input = cases[i];
    if (input === undefined) throw new RangeError(`runMatrix case at index ${String(i)} is undefined`);
    const outcome = run(input, i);
    outcomes.push({ input, outcome });
    if (outcome.ok) passed += 1;
    for (const [k, v] of Object.entries(outcome.metrics ?? {})) {
      if (!Number.isFinite(v)) throw new RangeError(`runMatrix non-finite metric "${k}" at case ${String(i)}: ${String(v)}`);
      const arr = metricBuckets.get(k);
      if (arr === undefined) metricBuckets.set(k, [v]);
      else arr.push(v);
    }
  }
  const metrics: Record<string, MatrixMetricStats> = {};
  for (const [k, vals] of metricBuckets) {
    const sorted = vals.toSorted((a, b) => a - b);
    metrics[k] = {
      min: sorted[0] ?? 0,
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      max: sorted[sorted.length - 1] ?? 0,
    };
  }
  const total = outcomes.length;
  return {
    total,
    passed,
    failed: total - passed,
    passRate: total === 0 ? 1 : passed / total,
    metrics,
    outcomes,
  };
}
