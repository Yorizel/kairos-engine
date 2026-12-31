// kairos/testing/invariant — finite column assertions and Effect v4 Arbitrary.checkEffect property runner with shrunk counterexamples on throw.

import { Arbitrary, Effect, Predicate, Schema } from "effect";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { World } from "../sim/world.ts";

export class WorldPropertyError extends Schema.TaggedError<WorldPropertyError, { readonly brand: unique symbol }>()(
  "WorldPropertyError",
  {
    reason: Schema.Literals(["threw", "non_finite", "predicate_failed", "nondeterministic"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

function findNonFiniteColumn(snapshot: ReadonlySnapshot): string | undefined {
  for (const [name, view] of Object.entries(snapshot.columns)) {
    for (let i = 0; i < view.length; i += 1) {
      if (!Number.isFinite(view.get(i))) return `${name}[${String(i)}]`;
    }
  }
  return undefined;
}

export function assertFiniteColumns(world: World): void {
  const bad = findNonFiniteColumn(world.snapshot());
  if (bad !== undefined) throw new RangeError(`Non-finite column "${bad}"`);
}

function runAndVerifyOnce<A>(
  input: A,
  buildAndRun: (input: A) => World,
  predicate?: (world: World, input: A) => boolean,
): Effect.Effect<boolean, WorldPropertyError> {
  return Effect.gen(function* () {
    const first = yield* Effect.try({
      try: () => buildAndRun(input),
      catch: (cause) =>
        new WorldPropertyError({
          reason: "threw",
          message: Predicate.isError(cause) ? cause.message : String(cause),
          cause,
        }),
    });
    const firstSnap = first.snapshot();
    const bad1 = findNonFiniteColumn(firstSnap);
    if (bad1 !== undefined) {
      return yield* new WorldPropertyError({ reason: "non_finite", message: `Non-finite column "${bad1}"` });
    }
    if (predicate !== undefined) {
      const passed = yield* Effect.try({
        try: () => predicate(first, input),
        catch: (cause) =>
          new WorldPropertyError({
            reason: "threw",
            message: Predicate.isError(cause) ? cause.message : String(cause),
            cause,
          }),
      });
      if (!passed) {
        return yield* new WorldPropertyError({ reason: "predicate_failed", message: "World property predicate returned false" });
      }
    }
    const second = yield* Effect.try({
      try: () => buildAndRun(input),
      catch: (cause) =>
        new WorldPropertyError({
          reason: "threw",
          message: Predicate.isError(cause) ? cause.message : String(cause),
          cause,
        }),
    });
    const secondSnap = second.snapshot();
    const bad2 = findNonFiniteColumn(secondSnap);
    if (bad2 !== undefined) {
      return yield* new WorldPropertyError({ reason: "non_finite", message: `Non-finite column "${bad2}" on replay` });
    }
    if (firstSnap.stateHash !== secondSnap.stateHash) {
      return yield* new WorldPropertyError({
        reason: "nondeterministic",
        message: `StateHash mismatch on replay: ${String(firstSnap.stateHash)} !== ${String(secondSnap.stateHash)}`,
      });
    }
    return true;
  });
}

export function checkWorldProperty<A>(
  arbitrary: Arbitrary.Arbitrary<A>,
  buildAndRun: (input: A) => World,
  options?: Arbitrary.CheckOptions,
  predicate?: (world: World, input: A) => boolean,
): Effect.Effect<Arbitrary.CheckResult<A, WorldPropertyError>> {
  return Arbitrary.checkEffect(
    arbitrary,
    (input) => runAndVerifyOnce(input, buildAndRun, predicate),
    options,
  );
}
