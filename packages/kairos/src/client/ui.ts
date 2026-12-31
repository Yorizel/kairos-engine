// kairos/client/ui — Direct effect/ui Command.Service bridge into Kairos InputRouter (single or multi-controller Co-op Map + value/target payload!).

import { Effect, Schema, type Layer } from "effect";
import { Command } from "effect/ui";
import { controllerId, entityId, type ControllerId, type SimTick } from "../protocol/ids.ts";
import type { InputRouter } from "./input.ts";

export class SendIntent extends Command.Service<SendIntent>()("kairos/client/SendIntent", {
  args: {
    actionId: Schema.String,
    bufferTicks: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    value: Schema.optional(Schema.Finite),
    target: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    controller: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  },
}) {}

const isRouterMap = (v: InputRouter | ReadonlyMap<ControllerId, InputRouter>): v is ReadonlyMap<ControllerId, InputRouter> =>
  "get" in v && typeof v.get === "function";

function resolveRouter(
  routers: InputRouter | ReadonlyMap<ControllerId, InputRouter>,
  ctrl: number | undefined,
): InputRouter | undefined {
  if (!isRouterMap(routers)) return routers;
  if (ctrl !== undefined) return routers.get(controllerId(ctrl));
  return routers.values().next().value;
}

export function sendIntentLayer(
  routers: InputRouter | ReadonlyMap<ControllerId, InputRouter>,
  getTick: () => SimTick,
): Layer.Layer<SendIntent> {
  return SendIntent.toLayer(({ actionId, bufferTicks, value, target, controller }) =>
    Effect.sync(() => {
      const router = resolveRouter(routers, controller);
      if (router === undefined) return;
      router.trigger(actionId, getTick(), {
        ...(bufferTicks === undefined ? {} : { bufferTicks }),
        ...(value === undefined ? {} : { value }),
        ...(target === undefined ? {} : { target: entityId(target) }),
      });
    }),
  );
}
