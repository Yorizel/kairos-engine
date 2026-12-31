// kairos/testing/shuffle — deterministic same-phase schedule permutation & invariance verification.

import type { StateHash } from "../protocol/ids.ts";
import type { SystemDef, World } from "../sim/world.ts";

export interface ScheduleShuffleResult {
  readonly seed: number;
  readonly order: ReadonlyArray<string>;
  readonly stateHash: StateHash;
}

export interface ScheduleInvarianceReport {
  readonly invariant: boolean;
  readonly stateHash: StateHash | undefined;
  readonly distinctOrders: number;
}

export function permuteSamePhase(systems: ReadonlyArray<SystemDef>, seed: number): SystemDef[] {
  const phases = new Map<number, SystemDef[]>();
  for (const system of systems) {
    const bucket = phases.get(system.phase);
    if (bucket === undefined) {
      phases.set(system.phase, [system]);
    } else {
      bucket.push(system);
    }
  }
  const phaseIds = Array.from(phases.keys()).sort((a, b) => a - b);
  const ordered: SystemDef[] = [];
  let state = seed >>> 0;
  if (state === 0) state = 0x9e3779b9;
  for (const phase of phaseIds) {
    const bucket = phases.get(phase) ?? [];
    for (let i = bucket.length - 1; i > 0; i -= 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const j = state % (i + 1);
      const tmp = bucket[i];
      const swap = bucket[j];
      if (tmp !== undefined && swap !== undefined) {
        bucket[i] = swap;
        bucket[j] = tmp;
      }
    }
    for (const system of bucket) ordered.push(system);
  }
  return ordered;
}

export function applyScheduleShuffle(world: World, seed: number): ScheduleShuffleResult {
  const ordered = permuteSamePhase(world.systems(), seed);
  world.setSystems(ordered);
  return {
    seed,
    order: ordered.map((s) => s.id),
    stateHash: world.snapshot().stateHash,
  };
}

export function proveScheduleInvariance(
  run: (seed: number) => ScheduleShuffleResult,
  seeds: ReadonlyArray<number>,
): ScheduleInvarianceReport {
  const firstSeed = seeds[0];
  if (firstSeed === undefined) {
    return { invariant: true, stateHash: undefined, distinctOrders: 0 };
  }
  const first = run(firstSeed);
  const seenOrders = new Set<string>([first.order.join(",")]);
  let invariant = true;
  for (let i = 1; i < seeds.length; i += 1) {
    const seed = seeds[i];
    if (seed === undefined) continue;
    const result = run(seed);
    seenOrders.add(result.order.join(","));
    if (result.stateHash !== first.stateHash) invariant = false;
  }
  return {
    invariant,
    stateHash: first.stateHash,
    distinctOrders: seenOrders.size,
  };
}
