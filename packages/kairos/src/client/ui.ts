// kairos/client/ui — Direct effect/ui Command.Service bridge into Kairos InputRouter (zero custom UI framework!).

import { Effect, Schema, type Layer } from "effect";
import { Command } from "effect/ui";
import type { SimTick } from "../protocol/ids.ts";
import type { InputRouter } from "./input.ts";

export class SendIntent extends Command.Service<SendIntent>()("kairos/client/SendIntent", {
  args: {
    actionId: Schema.String,
    bufferTicks: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  },
}) {}

export function sendIntentLayer(router: InputRouter, getTick: () => SimTick): Layer.Layer<SendIntent> {
  return SendIntent.toLayer(({ actionId, bufferTicks }) =>
    Effect.sync(() => {
      router.trigger(actionId, getTick(), bufferTicks);
    }),
  );
}
