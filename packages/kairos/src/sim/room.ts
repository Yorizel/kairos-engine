// kairos/sim/room — Room Effect v4.2.1 Context.Service (Layer.sync + branded Schema.TaggedError) over 1 synchronous World.

import { Context, Effect, Layer, Predicate, Schema } from "effect";
import type { EntityId } from "../protocol/ids.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import { makeWorld, type World, type WorldOptions } from "./world.ts";

export class RoomStepError extends Schema.TaggedError<RoomStepError, { readonly brand: unique symbol }>()(
  "RoomStepError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class RoomSpawnError extends Schema.TaggedError<RoomSpawnError, { readonly brand: unique symbol }>()(
  "RoomSpawnError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface RoomService {
  readonly world: World;
  readonly step: Effect.Effect<void, RoomStepError>;
  readonly snapshot: Effect.Effect<ReadonlySnapshot>;
  readonly spawn: Effect.Effect<EntityId, RoomSpawnError>;
}

const messageOf = (cause: unknown): string => (Predicate.isError(cause) ? cause.message : "Room operation failed");

function makeRoomService(world: World): RoomService {
  return Room.of({
    world,
    step: Effect.try({
      try: () => {
        world.step();
      },
      catch: (cause) => new RoomStepError({ message: messageOf(cause), cause }),
    }),
    snapshot: Effect.sync(() => world.snapshot()),
    spawn: Effect.try({
      try: () => world.spawn(),
      catch: (cause) => new RoomSpawnError({ message: messageOf(cause), cause }),
    }),
  });
}

export class Room extends Context.Service<Room, RoomService>()("kairos/sim/Room") {
  static readonly layer = Layer.sync(Room, () => makeRoomService(makeWorld()));

  static layerOf(options: WorldOptions): Layer.Layer<Room> {
    return Layer.sync(Room, () => makeRoomService(makeWorld(options)));
  }
}
