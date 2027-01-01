// kairos/testing/shuffle — Deterministic within-group schedule permutation via Effect Random.shuffle + Random.withSeed.

import { Effect, Random } from "effect";
import type { StateHash } from "../protocol/ids.ts";
import { internalSetWorldGroups } from "../sim/_world_internal.ts";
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

const shuffleGroups = Effect.fnUntraced(function* (groups: ReadonlyArray<ReadonlyArray<SystemDef>>) {
  return yield* Effect.forEach(groups, (group) => (group.length <= 1 ? Effect.succeed(group) : Random.shuffle(group)));
});

/** Permutes systems ONLY inside declared parallel schedule groups `[SYS_A, SYS_B]` (sequential steps keep exact order!). */
export function shuffleSchedule(world: World, seed: number): ScheduleShuffleOrder {
  const nextGroups = Effect.runSync(shuffleGroups(world.systems()).pipe(Random.withSeed(seed)));
  internalSetWorldGroups(world, nextGroups);
  const order: string[] = [];
  for (const grp of nextGroups) {
    for (const s of grp) order.push(s.id);
  }
  return { seed, order };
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
