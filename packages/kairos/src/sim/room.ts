// kairos/sim/room — Room Effect v4.2.1 Context.Service over one synchronous World.

import { Context, Effect, Layer, Predicate, Schema } from "effect";
import type { EntityId } from "../protocol/ids.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import { makeWorld, type World, type WorldOptions } from "./world.ts";

export class RoomStepError extends Schema.TaggedError<RoomStepError>()("RoomStepError", {
  message: Schema.String,
}) {}

export class RoomSpawnError extends Schema.TaggedError<RoomSpawnError>()("RoomSpawnError", {
  message: Schema.String,
}) {}

export interface RoomService {
  readonly world: World;
  readonly step: Effect.Effect<void, RoomStepError>;
  readonly snapshot: Effect.Effect<ReadonlySnapshot>;
  readonly spawn: Effect.Effect<EntityId, RoomSpawnError>;
}

function messageOf(cause: unknown): string {
  if (Predicate.isError(cause)) {
    return cause.message;
  }
  return "Room operation failed";
}

function makeRoomService(world: World): RoomService {
  return Room.of({
    world,
    step: Effect.try({
      try: () => {
        world.step();
      },
      catch: (cause) => new RoomStepError({ message: messageOf(cause) }),
    }),
    snapshot: Effect.sync(() => world.snapshot()),
    spawn: Effect.try({
      try: () => world.spawn(),
      catch: (cause) => new RoomSpawnError({ message: messageOf(cause) }),
    }),
  });
}

export class Room extends Context.Service<Room, RoomService>()("kairos/sim/Room") {
  static readonly layer = Layer.effect(
    Room,
    Effect.sync(() => makeRoomService(makeWorld())),
  );

  static layerOf(options: WorldOptions): Layer.Layer<Room> {
    return Layer.effect(
      Room,
      Effect.sync(() => makeRoomService(makeWorld(options))),
    );
  }
}
