// kairos/testing/invariant — Finite SoA world assertion (`assertFiniteWorld`) and Effect v4 Arbitrary.checkEffect property runner (`checkInvariants`).

import { Arbitrary, Effect, Predicate, Schema } from "effect";
import type { StateHash } from "../protocol/ids.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { World } from "../sim/world.ts";

export class WorldPropertyError extends Schema.TaggedError<WorldPropertyError, { readonly brand: unique symbol }>()(
  "WorldPropertyError",
  {
    reason: Schema.Literals(["threw", "predicate_failed", "nondeterministic"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

interface RunOutcome {
  readonly world: World;
  readonly stateHash: StateHash;
}

function assertFiniteSnapshot(snapshot: ReadonlySnapshot): void {
  for (const [name, view] of Object.entries(snapshot.columns)) {
    for (let i = 0; i < view.length; i += 1) {
      if (!Number.isFinite(view.get(i))) throw new RangeError(`Non-finite column "${name}[${String(i)}]"`);
    }
  }
}

/** Scans ALL registered SoA numeric & stat columns across every live entity slot and throws on any NaN or ±Infinity! */
export function assertFiniteWorld(world: World): void {
  assertFiniteSnapshot(world.snapshot());
}

function tryStep<A>(fn: () => A): Effect.Effect<A, WorldPropertyError> {
  return Effect.try({
    try: fn,
    catch: (cause) =>
      new WorldPropertyError({
        reason: "threw",
        message: Predicate.isError(cause) ? cause.message : String(cause),
        cause,
      }),
  });
}

function runOnce<A>(input: A, buildAndRun: (input: A) => World): Effect.Effect<RunOutcome, WorldPropertyError> {
  return tryStep(() => {
    const world = buildAndRun(input);
    const snapshot = world.snapshot();
    const stateHash = snapshot.stateHash;
    assertFiniteSnapshot(snapshot);
    return { world, stateHash };
  });
}

const verifyInput = Effect.fnUntraced(function* <A>(
  input: A,
  buildAndRun: (input: A) => World,
  predicate?: (world: World, input: A) => boolean,
): Effect.fn.Return<boolean, WorldPropertyError> {
  const first = yield* runOnce(input, buildAndRun);
  if (predicate !== undefined) {
    const passed = yield* tryStep(() => predicate(first.world, input));
    if (!passed) {
      return yield* new WorldPropertyError({
        reason: "predicate_failed",
        message: "World property predicate returned false",
      });
    }
  }
  const second = yield* runOnce(input, buildAndRun);
  if (first.stateHash !== second.stateHash) {
    return yield* new WorldPropertyError({
      reason: "nondeterministic",
      message: `StateHash mismatch on replay: ${String(first.stateHash)} !== ${String(second.stateHash)}`,
    });
  }
  return true;
});

export function checkInvariants<A>(
  arbitrary: Arbitrary.Arbitrary<A>,
  buildAndRun: (input: A) => World,
  options?: Arbitrary.CheckOptions,
  predicate?: (world: World, input: A) => boolean,
): Effect.Effect<Arbitrary.CheckResult<A, WorldPropertyError>> {
  return Arbitrary.checkEffect(arbitrary, (input) => verifyInput(input, buildAndRun, predicate), options);
}
