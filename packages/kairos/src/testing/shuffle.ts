// kairos/testing/shuffle — deterministic same-phase schedule permutation via Effect Random.shuffle + Random.withSeed.

import { Array as Arr, Effect, Order, Random } from "effect";
import type { StateHash } from "../protocol/ids.ts";
import { internalSetWorldSystems } from "../sim/_world_internal.ts";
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
  readonly stateHash: StateHash;
  readonly distinctOrders: number;
  /** The first run and the first one that disagrees with it: replay either from its seed. */
  readonly mismatch?: { readonly baseline: ScheduleShuffleResult; readonly diverging: ScheduleShuffleResult };
}

const shuffleSamePhase = Effect.fnUntraced(function* (systems: ReadonlyArray<SystemDef>) {
  const buckets = Arr.sortWith(
    Object.entries(Arr.groupBy(systems, (s) => String(s.phase))),
    ([phase]) => Number(phase),
    Order.Number,
  );
  const shuffled = yield* Effect.forEach(buckets, ([, group]) => Random.shuffle(group));
  return Arr.flatten(shuffled);
});

export function applyScheduleShuffle(world: World, seed: number): ScheduleShuffleOrder {
  const ordered = Effect.runSync(shuffleSamePhase(world.systems()).pipe(Random.withSeed(seed)));
  internalSetWorldSystems(world, ordered);
  return { seed, order: ordered.map((s) => s.id) };
}

export function proveScheduleInvariance(
  run: (seed: number) => ScheduleShuffleResult,
  seeds: ReadonlyArray<number>,
): ScheduleInvarianceReport {
  const results = seeds.map((seed) => run(seed));
  const [baseline] = results;
  if (baseline === undefined) throw new RangeError("proveScheduleInvariance requires at least one seed");
  const diverging = results.find((r) => r.stateHash !== baseline.stateHash);
  return {
    invariant: diverging === undefined,
    stateHash: baseline.stateHash,
    distinctOrders: new Set(results.map((r) => JSON.stringify(r.order))).size,
    ...(diverging === undefined ? {} : { mismatch: { baseline, diverging } }),
  };
}
