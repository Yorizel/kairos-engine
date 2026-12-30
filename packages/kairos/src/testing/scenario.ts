// kairos/testing/scenario — Room/World scenario runner genuinely paced by TestClock and seeded by Random.withSeed.

import { Effect, Fiber, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import type { StateHash } from "../protocol/ids.ts";
import { Room, type RoomStepError } from "../sim/room.ts";
import type { World, WorldOptions } from "../sim/world.ts";

export interface ScenarioOptions {
  readonly ticks: number;
  readonly seed: number | string;
  readonly world?: Omit<WorldOptions, "seed">;
  readonly setup?: (world: World) => void;
}

export interface ScenarioResult {
  readonly ticks: number;
  readonly derivedSeed: number;
  readonly stateHash: StateHash;
  readonly entityCount: number;
}

export const runScenario = Effect.fnUntraced(function* (
  options: ScenarioOptions,
): Effect.fn.Return<ScenarioResult, RoomStepError, Room> {
  if (!Number.isInteger(options.ticks) || options.ticks < 0) {
    return yield* Effect.die(new RangeError(`Invalid scenario ticks: ${String(options.ticks)}`));
  }
  const room = yield* Room;
  if (options.setup !== undefined) {
    options.setup(room.world);
  }
  const stepMs = Math.max(1, Math.round(room.world.clock.fixedDt * 1000));

  // Fork a TestClock-paced loop so TestClock.adjust genuinely drives every simulation tick
  const loopFiber = yield* Effect.gen(function* () {
    for (let i = 0; i < options.ticks; i += 1) {
      yield* Effect.sleep(stepMs);
      yield* room.step;
    }
  }).pipe(Effect.forkChild);

  for (let i = 0; i < options.ticks; i += 1) {
    yield* TestClock.adjust(stepMs);
  }
  yield* Fiber.join(loopFiber);

  const snapshot = yield* room.snapshot;
  return {
    ticks: options.ticks,
    derivedSeed: room.world.clock.stream("scenario").seed,
    stateHash: snapshot.stateHash,
    entityCount: snapshot.entityCount,
  };
});

export function runScenarioPromise(options: ScenarioOptions): Promise<ScenarioResult> {
  const program = Effect.gen(function* () {
    // Derive world seed from Effect's Random service so Random.withSeed genuinely controls determinism
    const derivedSeed = yield* Random.nextIntBetween(1, 0x7fff_ffff);
    const roomLayer = Room.layerOf({
      ...(options.world ?? {}),
      seed: derivedSeed,
    });
    return yield* runScenario(options).pipe(
      Effect.provide(Layer.mergeAll(roomLayer, TestClock.layer())),
    );
  }).pipe(Random.withSeed(options.seed));

  return Effect.runPromise(program);
}
