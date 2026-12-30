// kairos/testing/shuffle — deterministic same-phase schedule permutation & invariance verification.

import type { StateHash } from "../protocol/ids.ts";
import { permuteSamePhase, type World } from "../sim/world.ts";

export { permuteSamePhase };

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

export function applyScheduleShuffle(world: World, seed: number): ScheduleShuffleResult {
  world.shuffleSystems(seed);
  const order = world.systems().map((system) => system.id);
  return {
    seed,
    order,
    stateHash: world.snapshot().stateHash,
  };
}

export function proveScheduleInvariance(
  run: (seed: number) => ScheduleShuffleResult,
  seeds: ReadonlyArray<number>,
): ScheduleInvarianceReport {
  if (seeds.length === 0) {
    return { invariant: true, stateHash: undefined, distinctOrders: 0 };
  }
  const firstSeed = seeds[0];
  if (firstSeed === undefined) {
    return { invariant: true, stateHash: undefined, distinctOrders: 0 };
  }
  const first = run(firstSeed);
  const seenOrders = new Set<string>([first.order.join(",")]);
  let invariant = true;
  for (let i = 1; i < seeds.length; i += 1) {
    const seed = seeds[i];
    if (seed === undefined) {
      continue;
    }
    const result = run(seed);
    seenOrders.add(result.order.join(","));
    if (result.stateHash !== first.stateHash) {
      invariant = false;
    }
  }
  return {
    invariant,
    stateHash: first.stateHash,
    distinctOrders: seenOrders.size,
  };
}
