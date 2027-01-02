// Internal lightweight wire codec for projected thin clients (`makeViewClient` — zero WorldStateSchema import!).

import { Schema } from "effect";
import { controllerId, simTick } from "../protocol/ids.ts";
import type { HostNetMessage, HostViewNetMessage } from "../protocol/net.ts";

export const MAX_HOST_VIEW_BYTES = 4 * 1024 * 1024;

const PosU32 = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const TickNum = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const NonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const ViewMsgSchema = Schema.Struct({
  t: Schema.Literal("view"),
  controller: PosU32,
  tick: TickNum,
  view: Schema.Unknown,
  events: Schema.optional(Schema.Array(Schema.Unknown)),
});

const PongMsgSchema = Schema.Struct({ t: Schema.Literal("pong"), ts: NonNegFinite });

const HostViewMsgSchema = Schema.Union([ViewMsgSchema, PongMsgSchema]);
const decodeHostViewJson = Schema.decodeUnknownSync(Schema.fromJsonString(HostViewMsgSchema));

const norm0 = (v: number): number => v + 0;

export function encodeBoundedHostMessage(msg: HostNetMessage | HostViewNetMessage): string {
  const encoded = JSON.stringify(msg);
  if (encoded.length > MAX_HOST_VIEW_BYTES) {
    throw new RangeError(`Outbound net message exceeds size cap (${String(encoded.length)} > ${String(MAX_HOST_VIEW_BYTES)})`);
  }
  return encoded;
}

export function decodeViewHostMessage(raw: string): HostViewNetMessage {
  if (raw.length > MAX_HOST_VIEW_BYTES) {
    throw new RangeError(`Net message exceeds size cap (${String(raw.length)} > ${String(MAX_HOST_VIEW_BYTES)})`);
  }
  const dec = decodeHostViewJson(raw);
  if (dec.t === "pong") return { t: "pong", ts: norm0(dec.ts) };
  if (dec.view === undefined) throw new RangeError("Projected view message missing 'view' payload");
  return {
    t: "view",
    controller: controllerId(dec.controller),
    tick: simTick(dec.tick),
    view: dec.view,
    ...(dec.events === undefined ? {} : { events: dec.events }),
  };
}
