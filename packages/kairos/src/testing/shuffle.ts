// kairos/testing/shuffle — deterministic same-phase schedule permutation via Effect Random.shuffle + Random.withSeed.

import { Effect, Random } from "effect";
import type { StateHash } from "../protocol/ids.ts";
import type { SystemDef } from "../sim/system.ts";
import type { World } from "../sim/world.ts";

export interface ScheduleShuffleOrder {
  readonly seed: number;
  readonly order: ReadonlyArray<string>;
}

export interface ScheduleShuffleResult extends ScheduleShuffleOrder {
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
    if (bucket === undefined) phases.set(system.phase, [system]);
    else bucket.push(system);
  }
  const phaseIds = Array.from(phases.keys()).toSorted((a, b) => a - b);
  return Effect.runSync(
    Effect.gen(function* () {
      const ordered: SystemDef[] = [];
      for (const phase of phaseIds) {
        const shuffled = yield* Random.shuffle(phases.get(phase) ?? []);
        ordered.push(...shuffled);
      }
      return ordered;
    }).pipe(Random.withSeed(seed)),
  );
}

export function applyScheduleShuffle(world: World, seed: number): ScheduleShuffleOrder {
  const ordered = permuteSamePhase(world.systems(), seed);
  world.setSystems(ordered);
  return { seed, order: ordered.map((s) => s.id) };
}

export function proveScheduleInvariance(
  run: (seed: number) => ScheduleShuffleResult,
  seeds: ReadonlyArray<number>,
): ScheduleInvarianceReport {
  const firstSeed = seeds[0];
  if (firstSeed === undefined) throw new RangeError("proveScheduleInvariance requires at least one seed");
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
  return { invariant, stateHash: first.stateHash, distinctOrders: seenOrders.size };
}
