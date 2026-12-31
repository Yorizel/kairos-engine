// kairos/testing/scenario — Room/World scenario runner paced by TestClock, seeded by Random.withSeed, with typed setup context.

import { Effect, Fiber, Layer, Random } from "effect";
import { TestClock } from "effect/testing";
import type { StateHash } from "../protocol/ids.ts";
import { Room, type RoomStepError } from "../sim/room.ts";
import type { World, WorldOptions } from "../sim/world.ts";

export interface ScenarioRunOptions<Ctx> {
  readonly ticks: number;
  readonly setup: (world: World) => Ctx;
  readonly onTick?: (world: World, ctx: Ctx) => void;
}

export interface ScenarioOptions<Ctx> extends ScenarioRunOptions<Ctx> {
  readonly seed: number | string;
  readonly world?: Omit<WorldOptions, "seed">;
}

export interface ScenarioResult<Ctx> {
  readonly ticks: number;
  readonly derivedSeed: number;
  readonly stateHash: StateHash;
  readonly entityCount: number;
  readonly ctx: Ctx;
}

export function runScenario<Ctx>(
  options: ScenarioRunOptions<Ctx>,
): Effect.Effect<ScenarioResult<Ctx>, RoomStepError, Room> {
  return Effect.gen(function* () {
    if (!Number.isInteger(options.ticks) || options.ticks < 0) {
      return yield* Effect.die(new RangeError(`Invalid scenario ticks: ${String(options.ticks)}`));
    }
    const room = yield* Room;
    const ctx = options.setup(room.world);
    const stepMs = Math.max(1, Math.round(room.world.clock.fixedDt * 1000));

    const loopFiber = yield* Effect.gen(function* () {
      for (let i = 0; i < options.ticks; i += 1) {
        yield* Effect.sleep(stepMs);
        options.onTick?.(room.world, ctx);
        yield* room.step;
      }
    }).pipe(Effect.forkChild);

    for (let i = 0; i < options.ticks; i += 1) {
      if (loopFiber.pollUnsafe() !== undefined) break;
      yield* TestClock.adjust(stepMs);
    }
    yield* Fiber.join(loopFiber);

    const snapshot = yield* room.snapshot;
    return {
      ticks: options.ticks,
      derivedSeed: room.world.clock.seed,
      stateHash: snapshot.stateHash,
      entityCount: snapshot.entityCount,
      ctx,
    };
  });
}

export function runScenarioPromise<Ctx>(
  options: ScenarioOptions<Ctx>,
): Promise<ScenarioResult<Ctx>> {
  const program = Effect.gen(function* () {
    const derivedSeed = yield* Random.nextIntBetween(1, 0x7fff_ffff);
    const roomLayer = Room.layerOf({ ...options.world, seed: derivedSeed });
    return yield* runScenario(options).pipe(
      Effect.provide(Layer.mergeAll(roomLayer, TestClock.layer())),
    );
  }).pipe(Random.withSeed(options.seed));

  return Effect.runPromise(program);
}
