// kairos/testing/invariant — finite column assertions and real Arbitrary.checkEffect property runner.

import { Arbitrary, type Effect } from "effect";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { World } from "../sim/world.ts";

function assertSnapshotFinite(snapshot: ReadonlySnapshot): void {
  for (const [name, view] of Object.entries(snapshot.columns)) {
    for (let i = 0; i < view.length; i += 1) {
      const value = view.get(i);
      if (!Number.isFinite(value)) {
        throw new RangeError(`Non-finite column "${name}" at index ${String(i)}`);
      }
    }
  }
}

export function assertFiniteColumns(world: World): void {
  assertSnapshotFinite(world.snapshot());
}

export function checkWorldProperty<A>(
  arbitrary: Arbitrary.Arbitrary<A>,
  buildAndRun: (input: A) => World,
  options?: Arbitrary.CheckOptions,
  predicate?: (world: World, input: A) => boolean,
): Effect.Effect<Arbitrary.CheckResult<A, never>> {
  return Arbitrary.checkEffect(
    arbitrary,
    (input) => {
      const first = buildAndRun(input);
      const firstSnap = first.snapshot();
      assertSnapshotFinite(firstSnap);
      if (predicate !== undefined && !predicate(first, input)) return false;
      const second = buildAndRun(input);
      const secondSnap = second.snapshot();
      assertSnapshotFinite(secondSnap);
      return firstSnap.stateHash === secondSnap.stateHash;
    },
    options,
  );
}
