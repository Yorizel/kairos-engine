// kairos/sim/room — Minimal Effect v4.2.1 Room Context.Service (Layer.sync + RoomStepError only; zero dead spawn/layer wrappers!).

import { Context, Effect, Layer, Predicate, Schema } from "effect";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import { makeWorld, type World, type WorldOptions } from "./world.ts";

export class RoomStepError extends Schema.TaggedError<RoomStepError, { readonly brand: unique symbol }>()(
  "RoomStepError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface RoomService {
  readonly world: World;
  readonly step: Effect.Effect<void, RoomStepError>;
  readonly snapshot: Effect.Effect<ReadonlySnapshot>;
}

const messageOf = (cause: unknown): string => (Predicate.isError(cause) ? cause.message : "Room step failed");

export class Room extends Context.Service<Room, RoomService>()("kairos/sim/Room") {
  static layerOf(options: WorldOptions): Layer.Layer<Room> {
    return Layer.sync(Room, () => {
      const world = makeWorld(options);
      return Room.of({
        world,
        step: Effect.try({
          try: () => {
            world.step();
          },
          catch: (cause) => new RoomStepError({ message: messageOf(cause), cause }),
        }),
        snapshot: Effect.sync(() => world.snapshot()),
      });
    });
  }
}
