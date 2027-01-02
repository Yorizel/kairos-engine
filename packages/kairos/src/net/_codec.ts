// Internal validated JSON wire codec for kairos/net (full nested effect/Schema validation including WorldState, zero `as`, strict bounds & -0 normalization).

import { Schema } from "effect";
import { controllerId, entityId, seqNo, simTick, stateHash } from "../protocol/ids.ts";
import type { AnalogIntent, DiscreteIntent, Intent, IntentEnvelope } from "../protocol/intent.ts";
import { NET_PROTOCOL_VERSION, type ClientNetMessage, type HostNetMessage, type NetMessage } from "../protocol/net.ts";
import type { WorldState } from "../protocol/state.ts";
import type { Vec3 } from "../protocol/volume.ts";

export const MAX_CLIENT_MSG_BYTES = 16_384;
export const MAX_HOST_MSG_BYTES = 4 * 1024 * 1024;

const MAX_COORD = 1_000_000;
const BoundedNum = Schema.Finite.check(Schema.isBetween({ minimum: -MAX_COORD, maximum: MAX_COORD }));
const AxisUnit = Schema.Finite.check(Schema.isBetween({ minimum: -1.5, maximum: 1.5 }));
const BoundedStr = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const PosU32 = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 0xffff_ffff }));
const U32 = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffff_ffff }));
const I32 = Schema.Int.check(Schema.isBetween({ minimum: -0x8000_0000, maximum: 0x7fff_ffff }));
const TickNum = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const BufferNum = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 60 }));
const PosFinite = Schema.Finite.check(Schema.isGreaterThan(0));
const NonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const Vec3Schema = Schema.Struct({ x: BoundedNum, y: BoundedNum, z: BoundedNum });

const DiscreteIntentSchema = Schema.Struct({
  kind: Schema.Literal("discrete"),
  actions: Schema.Array(BoundedStr).check(Schema.isMinLength(1), Schema.isMaxLength(8)),
  pressed: Schema.Boolean,
  point: Schema.optional(Vec3Schema),
  value: Schema.optional(BoundedNum),
  target: Schema.optional(PosU32),
  repeat: Schema.optional(Schema.Boolean),
});

const AnalogIntentSchema = Schema.Struct({
  kind: Schema.Literal("analog"),
  axisId: BoundedStr,
  x: AxisUnit,
  y: AxisUnit,
  magnitude: Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1.5 })),
  point: Schema.optional(Vec3Schema),
});

const IntentSchema = Schema.Union([DiscreteIntentSchema, AnalogIntentSchema]);

const EnvelopeSchema = Schema.Struct({
  tick: TickNum,
  controller: PosU32,
  seq: U32,
  intent: IntentSchema,
  bufferTicks: Schema.optional(BufferNum),
});

const HelloLockstepSchema = Schema.Struct({
  t: Schema.Literal("hello"),
  v: Schema.Literal(NET_PROTOCOL_VERSION),
  mode: Schema.optional(Schema.Literal("lockstep")),
  build: BoundedStr,
  fingerprint: U32,
  fixedDt: PosFinite,
});

const HelloViewSchema = Schema.Struct({
  t: Schema.Literal("hello"),
  v: Schema.Literal(NET_PROTOCOL_VERSION),
  mode: Schema.Literal("view"),
  build: BoundedStr,
});

const ClientMsgSchema = Schema.Union([
  HelloLockstepSchema,
  HelloViewSchema,
  Schema.Struct({ t: Schema.Literal("intent"), intent: IntentSchema, bufferTicks: Schema.optional(BufferNum) }),
  Schema.Struct({ t: Schema.Literal("resync") }),
  Schema.Struct({ t: Schema.Literal("ping"), ts: NonNegFinite }),
]);

const ModKindSchema = Schema.Literals(["flat", "inc", "more", "convert", "gain", "override", "clampMin", "clampMax"]);
const WinPhaseSchema = Schema.Literals(["enter", "active", "exit"]);

const WorldStateSchema = Schema.Struct({
  v: Schema.Literal(1),
  fingerprint: U32,
  fixedDt: PosFinite,
  hash: U32,
  ecs: Schema.Struct({
    nextEntity: PosU32,
    entities: Schema.Array(PosU32),
    presenceLo: Schema.Array(U32),
    presenceHi: Schema.Array(U32),
    columns: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
  }),
  clock: Schema.Struct({
    tick: TickNum,
    seed: U32,
    streams: Schema.Array(Schema.Tuple([Schema.String, U32])),
  }),
  tags: Schema.Array(Schema.Struct({ entity: PosU32, counts: Schema.Array(U32), generations: Schema.Array(U32) })),
  leases: Schema.Array(Schema.Struct({ entity: PosU32, scope: I32, bit: U32, gen: U32 })),
  timedTags: Schema.Array(Schema.Struct({ entity: PosU32, bit: U32, gen: U32, expireTick: Schema.Finite })),
  holds: Schema.Array(Schema.Struct({ controller: PosU32, key: Schema.String, entity: PosU32, bit: U32, gen: U32 })),
  stats: Schema.Struct({
    entities: Schema.Array(Schema.Struct({
      entity: PosU32,
      base: Schema.Array(Schema.Finite),
      mods: Schema.Array(Schema.Struct({ source: Schema.String, kind: ModKindSchema, statIdx: U32, toIdx: U32, value: Schema.Finite, owner: I32 })),
    })),
    conversions: Schema.Array(Schema.Struct({ source: Schema.String, fromIdx: U32, toIdx: U32, ratio: Schema.Finite })),
  }),
  spatialLayers: Schema.Array(Schema.Tuple([PosU32, U32])),
  actions: Schema.Struct({
    nextGen: PosU32,
    lastAdvancedTick: Schema.Finite,
    active: Schema.Array(Schema.Struct({ entity: PosU32, actionId: Schema.String, actionHash: U32, startTick: Schema.Finite, enteredMask: U32, exitedMask: U32, gen: U32 })),
    dedup: Schema.Array(Schema.Struct({ entity: PosU32, winIdx: U32, target: PosU32, count: U32 })),
    profiles: Schema.Array(Schema.Tuple([PosU32, U32])),
  }),
  intents: Schema.Struct({
    queued: Schema.Array(EnvelopeSchema),
    buffered: Schema.Array(Schema.Struct({ envelope: EnvelopeSchema, expiresAtTick: Schema.Finite })),
    possession: Schema.Array(Schema.Tuple([PosU32, PosU32])),
  }),
  windowEvents: Schema.Struct({
    frozen: Schema.Boolean,
    pending: Schema.Array(Schema.Struct({ entity: PosU32, actionId: Schema.String, windowKey: Schema.String, windowIndex: U32, phase: WinPhaseSchema })),
  }),
  events: Schema.Array(Schema.Struct({
    name: Schema.String,
    steps: Schema.Array(I32),
    columns: Schema.Record(Schema.String, Schema.Array(Schema.Finite)),
  })),
});

const WelcomeMsgSchema = Schema.Struct({ t: Schema.Literal("welcome"), controller: PosU32, state: WorldStateSchema });

const BundleMsgSchema = Schema.Struct({
  t: Schema.Literal("bundle"),
  tick: TickNum,
  leaves: Schema.optional(Schema.Array(PosU32).check(Schema.isMaxLength(64))),
  joins: Schema.optional(Schema.Array(PosU32).check(Schema.isMaxLength(64))),
  intents: Schema.Array(EnvelopeSchema).check(Schema.isMaxLength(512)),
  hash: Schema.optional(U32),
});

const PongMsgSchema = Schema.Struct({ t: Schema.Literal("pong"), ts: NonNegFinite });

const HostMsgSchema = Schema.Union([WelcomeMsgSchema, BundleMsgSchema, PongMsgSchema]);

const decodeClientJson = Schema.decodeUnknownSync(Schema.fromJsonString(ClientMsgSchema));
const decodeHostJson = Schema.decodeUnknownSync(Schema.fromJsonString(HostMsgSchema));
const decodeWorldStateRaw = Schema.decodeUnknownSync(WorldStateSchema);

// Normalize -0 -> +0 on ingest so JSON round-trips never create silent -0 vs +0 divergence!
const norm0 = (v: number): number => v + 0;

function normalizePoint(p: { readonly x: number; readonly y: number; readonly z: number } | undefined): Vec3 | undefined {
  return p === undefined ? undefined : { x: norm0(p.x), y: norm0(p.y), z: norm0(p.z) };
}

function normalizeIntent(raw: Schema.Schema.Type<typeof IntentSchema>): Intent {
  const pt = normalizePoint(raw.point);
  if (raw.kind === "discrete") {
    const out: DiscreteIntent = {
      kind: "discrete",
      actions: [...raw.actions],
      pressed: raw.pressed,
      ...(pt === undefined ? {} : { point: pt }),
      ...(raw.value === undefined ? {} : { value: norm0(raw.value) }),
      ...(raw.target === undefined ? {} : { target: entityId(raw.target) }),
      ...(raw.repeat === undefined ? {} : { repeat: raw.repeat }),
    };
    return out;
  }
  const out: AnalogIntent = {
    kind: "analog",
    axisId: raw.axisId,
    x: norm0(raw.x),
    y: norm0(raw.y),
    magnitude: norm0(raw.magnitude),
    ...(pt === undefined ? {} : { point: pt }),
  };
  return out;
}

function normalizeEnvelope(raw: Schema.Schema.Type<typeof EnvelopeSchema>): IntentEnvelope {
  return {
    tick: simTick(raw.tick),
    controller: controllerId(raw.controller),
    seq: seqNo(raw.seq),
    intent: normalizeIntent(raw.intent),
    ...(raw.bufferTicks === undefined ? {} : { bufferTicks: raw.bufferTicks }),
  };
}

function brandWorldState(raw: Schema.Schema.Type<typeof WorldStateSchema>): WorldState {
  return {
    v: 1,
    fingerprint: raw.fingerprint,
    fixedDt: raw.fixedDt,
    hash: stateHash(raw.hash),
    ecs: raw.ecs,
    clock: { tick: simTick(raw.clock.tick), seed: raw.clock.seed, streams: raw.clock.streams },
    tags: raw.tags,
    leases: raw.leases,
    timedTags: raw.timedTags,
    holds: raw.holds.map((h) => ({ controller: controllerId(h.controller), key: h.key, entity: entityId(h.entity), bit: h.bit, gen: h.gen })),
    stats: raw.stats,
    spatialLayers: raw.spatialLayers,
    actions: raw.actions,
    intents: {
      queued: raw.intents.queued.map(normalizeEnvelope),
      buffered: raw.intents.buffered.map((b) => ({ envelope: normalizeEnvelope(b.envelope), expiresAtTick: b.expiresAtTick })),
      possession: raw.intents.possession.map(([c, e]) => [controllerId(c), entityId(e)]),
    },
    windowEvents: raw.windowEvents,
    events: raw.events,
  };
}

function assertWireSize(raw: string, maxBytes: number): void {
  if (raw.length > maxBytes) throw new RangeError(`Net message exceeds size cap (${String(raw.length)} > ${String(maxBytes)})`);
}

export function encodeNetMessage(msg: NetMessage): string {
  return JSON.stringify(msg);
}

export function decodeWorldState(raw: unknown): WorldState {
  return brandWorldState(decodeWorldStateRaw(raw));
}

export function decodeClientMessage(raw: string): ClientNetMessage {
  assertWireSize(raw, MAX_CLIENT_MSG_BYTES);
  const dec = decodeClientJson(raw);
  if (dec.t === "resync") return dec;
  if (dec.t === "hello") {
    if (dec.mode === "view") return dec;
    return {
      t: "hello",
      v: dec.v,
      ...(dec.mode === undefined ? {} : { mode: dec.mode }),
      build: dec.build,
      fingerprint: dec.fingerprint,
      fixedDt: dec.fixedDt,
    };
  }
  if (dec.t === "ping") return { t: "ping", ts: norm0(dec.ts) };
  return {
    t: "intent",
    intent: normalizeIntent(dec.intent),
    ...(dec.bufferTicks === undefined ? {} : { bufferTicks: dec.bufferTicks }),
  };
}

export function decodeHostMessage(raw: string): HostNetMessage {
  assertWireSize(raw, MAX_HOST_MSG_BYTES);
  const dec = decodeHostJson(raw);
  if (dec.t === "welcome") {
    return { t: "welcome", controller: controllerId(dec.controller), state: brandWorldState(dec.state) };
  }
  if (dec.t === "pong") return { t: "pong", ts: norm0(dec.ts) };
  return {
    t: "bundle",
    tick: simTick(dec.tick),
    ...(dec.leaves === undefined ? {} : { leaves: dec.leaves.map((c) => controllerId(c)) }),
    ...(dec.joins === undefined ? {} : { joins: dec.joins.map((c) => controllerId(c)) }),
    intents: dec.intents.map(normalizeEnvelope),
    ...(dec.hash === undefined ? {} : { hash: stateHash(dec.hash) }),
  };
}
