// kairos/testing/invariant — finite column assertions and real Arbitrary.checkEffect property runner.

import { Arbitrary, Effect } from "effect";
import type { World } from "../sim/world.ts";

export function assertFiniteColumns(world: World): void {
  const snapshot = world.snapshot();
  for (const [name, view] of Object.entries(snapshot.columns)) {
    for (let i = 0; i < view.length; i += 1) {
      const value = view.get(i);
      if (!Number.isFinite(value)) {
        throw new RangeError(`Non-finite column "${name}" at index ${String(i)}`);
      }
    }
  }
}

export function checkWorldProperty<A>(
  arbitrary: Arbitrary.Arbitrary<A>,
  buildAndRun: (input: A) => World,
  options?: Arbitrary.CheckOptions,
): Effect.Effect<Arbitrary.CheckResult<A, never>> {
  return Arbitrary.checkEffect(
    arbitrary,
    (input) => {
      const first = buildAndRun(input);
      assertFiniteColumns(first);
      const second = buildAndRun(input);
      assertFiniteColumns(second);
      return first.snapshot().stateHash === second.snapshot().stateHash;
    },
    options,
  );
}
