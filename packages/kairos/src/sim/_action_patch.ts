// Internal minimal ActionDef + generic path-based ActionPatch compiler (zero genre/combat fields, phase is plain integer!).
// Validates every tag, window, volume, and EffectOp upfront at compileProfile() time — never explodes mid-tick!

import { Option, Predicate, Schema } from "effect";
import { isSocketId } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixStrings, fnvMixU32 } from "../protocol/snapshot.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import { hashEffectOp, hashTagQuery, validateEffectOp, validateTagQuery, type EffectOp } from "./effects.ts";
import type { FieldHandle } from "./columns.ts";
import type { StatModifier } from "./stats.ts";
import type { TagGraph, TagQuery } from "./tags.ts";

export interface FieldGate {
  readonly field: FieldHandle;
  readonly min?: number;
  readonly max?: number;
}

export interface ActionGate extends TagQuery {
  readonly fields?: ReadonlyArray<FieldGate>;
}

export interface ActiveWindow {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags: ReadonlyArray<string>;
  readonly volume?: VolumeShape;
  readonly limitPerTarget: number;
  readonly effects: ReadonlyArray<EffectOp>;
}

export interface ActiveWindowInput {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags?: ReadonlyArray<string>;
  readonly volume?: VolumeShape;
  readonly limitPerTarget?: number;
  readonly effects?: ReadonlyArray<EffectOp>;
}

export interface ActionDef {
  readonly id: string;
  readonly duration: number;
  readonly gate?: ActionGate;
  readonly grantTags: ReadonlyArray<string>;
  readonly params: Readonly<Record<string, number>>;
  readonly windows: ReadonlyArray<ActiveWindow>;
  readonly effects: ReadonlyArray<EffectOp>;
  readonly statModifiers: ReadonlyArray<StatModifier>;
}

export type PatchOpKind = "set" | "add" | "mul" | "append" | "replace";

export interface PatchOp {
  readonly path: string;
  readonly op: PatchOpKind;
  readonly value: unknown;
}

export interface ActionPatch {
  readonly id: string;
  readonly target: string;
  readonly phase: number;
  readonly ops: ReadonlyArray<PatchOp>;
}

export interface CompiledProfile {
  readonly actions: ReadonlyArray<ActionDef>;
  readonly passiveModifiers: ReadonlyArray<StatModifier>;
  readonly passiveTags: ReadonlyArray<string>;
  readonly appliedPatchIds: ReadonlyArray<string>;
  readonly contentHash: number;
  has(id: string): boolean;
  action(id: string): ActionDef;
}

const isFiniteNum = (v: unknown): v is number => Predicate.isNumber(v) && Number.isFinite(v);

const NonBlankStrSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((s) => s.trim().length > 0),
);
const StringListSchema = Schema.Array(NonBlankStrSchema);
const PositiveIntSchema = Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0));
const SocketIdSchema = Schema.String.pipe(Schema.refine(isSocketId));

const TagQuerySchema = Schema.Struct({
  all: Schema.optional(StringListSchema),
  any: Schema.optional(StringListSchema),
  none: Schema.optional(StringListSchema),
});

const Vec3Schema = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  z: Schema.Finite,
});

const StatModSchema = Schema.Union([
  Schema.Struct({
    source: NonBlankStrSchema,
    stat: NonBlankStrSchema,
    kind: Schema.Literals(["flat", "inc", "more", "override", "clampMin", "clampMax"]),
    value: Schema.Finite,
  }),
  Schema.Struct({
    source: NonBlankStrSchema,
    stat: NonBlankStrSchema,
    kind: Schema.Literals(["convert", "gain"]),
    value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    convertTo: NonBlankStrSchema,
  }),
]);

const VolumeShapeSchema = Schema.Union([
  Schema.Struct({ shape: Schema.Literal("sphere"), radius: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("cylinder"), radius: Schema.Finite, halfHeight: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("annulus"), innerRadius: Schema.Finite, outerRadius: Schema.Finite, halfHeight: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("obb"), halfX: Schema.Finite, halfY: Schema.Finite, halfZ: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("corridor"), length: Schema.Finite, halfWidth: Schema.Finite, halfHeight: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("cone"), radius: Schema.Finite, halfAngleRad: Schema.Finite, halfHeight: Schema.Finite }),
  Schema.Struct({ shape: Schema.Literal("capsule"), halfHeight: Schema.Finite, radius: Schema.Finite, pitch: Schema.Finite }),
]);

const NumericFieldHandleSchema = Schema.Struct({
  key: NonBlankStrSchema,
  component: NonBlankStrSchema,
  field: NonBlankStrSchema,
  kind: Schema.Literals(["f32", "f64", "i32", "u32", "u16", "u8"]),
  stride: Schema.Literal(1),
});

const LinearValueSchema = Schema.Union([
  Schema.Finite,
  Schema.Struct({
    base: Schema.Finite,
    terms: Schema.optional(
      Schema.Array(
        Schema.Struct({
          of: Schema.Literals(["source", "target"]),
          stat: NonBlankStrSchema,
          mul: Schema.Finite,
        }),
      ),
    ),
  }),
]);

const EffectOpSchema = Schema.Union([
  Schema.Struct({
    op: Schema.Literals(["add", "max"]),
    target: Schema.Literals(["source", "target"]),
    field: NumericFieldHandleSchema,
    value: LinearValueSchema,
    when: Schema.optional(TagQuerySchema),
  }),
  Schema.Struct({
    op: Schema.Literal("tag"),
    target: Schema.Literals(["source", "target"]),
    tag: NonBlankStrSchema,
    ticks: Schema.optional(PositiveIntSchema),
    when: Schema.optional(TagQuerySchema),
  }),
  Schema.Struct({
    op: Schema.Literal("spawn"),
    prefabId: NonBlankStrSchema,
    count: Schema.optional(PositiveIntSchema),
    spreadRad: Schema.optional(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
    offset: Schema.optional(Vec3Schema),
    when: Schema.optional(TagQuerySchema),
  }),
  Schema.Struct({
    op: Schema.Literal("cue"),
    cueId: NonBlankStrSchema,
    key: Schema.optional(NonBlankStrSchema),
    socket: Schema.optional(SocketIdSchema),
    when: Schema.optional(TagQuerySchema),
  }),
]);

const FieldGateSchema = Schema.Struct({
  field: NumericFieldHandleSchema,
  min: Schema.optional(Schema.Finite),
  max: Schema.optional(Schema.Finite),
});

const decodeStatMod = Schema.decodeUnknownOption(StatModSchema, { onExcessProperty: "error" });
const decodeVolumeShape = Schema.decodeUnknownOption(VolumeShapeSchema, { onExcessProperty: "error" });
const decodeFieldGate = Schema.decodeUnknownOption(FieldGateSchema, { onExcessProperty: "error" });
const isFieldGate = (v: unknown): v is FieldGate => Option.isSome(decodeFieldGate(v));
const decodeEffectOp = Schema.decodeUnknownOption(EffectOpSchema, { onExcessProperty: "error" });

const isStringList = Schema.is(StringListSchema);
const isStatMod = (v: unknown): v is StatModifier => Option.isSome(decodeStatMod(v));
const isVolumeShapeObj = (v: unknown): v is VolumeShape => Option.isSome(decodeVolumeShape(v));
const isEffectOp = (v: unknown): v is EffectOp => Option.isSome(decodeEffectOp(v));

function applyNumOp(current: number, op: PatchOpKind, raw: unknown, path: string): number {
  if (!isFiniteNum(raw)) throw new RangeError(`Patch op on "${path}" requires finite number`);
  if (op === "append") throw new RangeError(`Unsupported numeric patch op "${op}" on "${path}"`);
  const result = op === "add" ? current + raw : op === "mul" ? current * raw : raw;
  if (!Number.isFinite(result)) {
    throw new RangeError(`Patch op "${op}" on "${path}" produced non-finite result`);
  }
  return result;
}

function appendUniqueStr(list: string[], items: ReadonlyArray<string>): void {
  for (const s of items) {
    if (!list.includes(s)) list.push(s);
  }
}

function mutateVolumeField(shape: VolumeShape, field: string, op: PatchOpKind, raw: unknown, path: string): VolumeShape {
  if (field === "shape" || !Object.hasOwn(shape, field)) {
    throw new RangeError(`Unknown volume field "${field}" on shape "${shape.shape}"`);
  }
  const copy: Record<string, unknown> = { ...shape };
  const cur = copy[field];
  copy[field] = applyNumOp(isFiniteNum(cur) ? cur : 0, op, raw, path);
  if (!isVolumeShapeObj(copy)) throw new RangeError(`Failed to update volume field "${field}"`);
  return copy;
}

interface MutableWindow {
  key: string;
  fromTick: number;
  toTick: number;
  grantTags: string[];
  volume: VolumeShape | undefined;
  limitPerTarget: number;
  effects: EffectOp[];
}

interface MutableAction {
  duration: number;
  gateAll: string[];
  gateAny: string[];
  gateNone: string[];
  gateFields: FieldGate[];
  grantTags: string[];
  params: Record<string, number>;
  windows: MutableWindow[];
  effects: EffectOp[];
  statModifiers: StatModifier[];
}

function findWindow(windows: MutableWindow[], selector: string): MutableWindow {
  const idx = Number(selector);
  const byIdx = Number.isInteger(idx) && idx >= 0 && idx < windows.length ? windows[idx] : undefined;
  if (byIdx !== undefined) return byIdx;
  const byKey = windows.find((w) => w.key === selector);
  if (byKey === undefined) throw new RangeError(`Unknown window selector "${selector}" in ActionPatch`);
  return byKey;
}

function applyStrListOp(list: string[], op: PatchOp): string[] {
  if (!isStringList(op.value)) throw new RangeError(`Invalid string list on "${op.path}"`);
  if (op.op === "set" || op.op === "replace") return [...op.value];
  if (op.op === "append") {
    appendUniqueStr(list, op.value);
    return list;
  }
  throw new RangeError(`Unsupported op "${op.op}" on "${op.path}"`);
}

function applyWindowVolumeOp(win: MutableWindow, parts: ReadonlyArray<string>, op: PatchOp): void {
  if (parts.length === 3) {
    if (op.op !== "set" && op.op !== "replace") {
      throw new RangeError(`Unsupported op "${op.op}" on whole volume "${op.path}"`);
    }
    if (!isVolumeShapeObj(op.value) || !isValidVolumeShape(op.value)) {
      throw new RangeError(`Invalid volume on "${op.path}"`);
    }
    win.volume = op.value;
    return;
  }
  if (parts.length !== 4) throw new RangeError(`Unknown ActionPatch window path "${op.path}"`);
  if (win.volume === undefined) throw new RangeError(`Cannot patch "${op.path}" when window has no volume`);
  win.volume = mutateVolumeField(win.volume, parts[3] ?? "", op.op, op.value, op.path);
  if (!isValidVolumeShape(win.volume)) throw new RangeError(`Patched volume invalid on "${op.path}"`);
}

function applyWindowOp(win: MutableWindow, parts: ReadonlyArray<string>, op: PatchOp): void {
  const field = parts[2] ?? "";
  if (field === "volume") {
    applyWindowVolumeOp(win, parts, op);
    return;
  }
  if (parts.length !== 3) throw new RangeError(`Unknown ActionPatch window path "${op.path}"`);
  switch (field) {
    case "fromTick":
      win.fromTick = Math.round(applyNumOp(win.fromTick, op.op, op.value, op.path));
      return;
    case "toTick":
      win.toTick = Math.round(applyNumOp(win.toTick, op.op, op.value, op.path));
      return;
    case "limitPerTarget":
      win.limitPerTarget = Math.max(1, Math.round(applyNumOp(win.limitPerTarget, op.op, op.value, op.path)));
      return;
    case "grantTags":
      win.grantTags = applyStrListOp(win.grantTags, op);
      return;
    case "effects":
      win.effects = applyListPatch(win.effects, op, isEffectOp);
      return;
    default:
      throw new RangeError(`Unknown ActionPatch window path "${op.path}"`);
  }
}

function applyListPatch<T>(
  target: T[],
  op: PatchOp,
  guard: (item: unknown) => item is T,
): T[] {
  if (!Array.isArray(op.value) || !op.value.every(guard)) throw new RangeError(`Invalid list value for "${op.path}"`);
  if (op.op === "set" || op.op === "replace") return [...op.value];
  if (op.op === "append") {
    target.push(...op.value);
    return target;
  }
  throw new RangeError(`Unsupported list patch op "${op.op}" on "${op.path}"`);
}

function applyGateOp(a: MutableAction, sub: string, op: PatchOp): void {
  if (sub === "fields") {
    a.gateFields = applyListPatch(a.gateFields, op, isFieldGate);
    return;
  }
  const list = sub === "all" ? a.gateAll : sub === "any" ? a.gateAny : sub === "none" ? a.gateNone : undefined;
  if (list === undefined) throw new RangeError(`Unknown gate path "${op.path}"`);
  const next = applyStrListOp(list, op);
  if (next !== list) list.splice(0, list.length, ...next);
}

// Params are a plain object: a name such as "toString" would read or replace what it inherits.
const isParamKey = (key: string): boolean => key.trim().length > 0 && !Object.hasOwn(Object.prototype, key);

function applyNestedActionOp(
  a: MutableAction,
  parts: ReadonlyArray<string>,
  op: PatchOp,
  isWildcard: boolean,
): boolean {
  const [root, second] = parts;
  if (second === undefined || second.trim().length === 0) return false;
  if (root === "params" && parts.length === 2) {
    if (!isParamKey(second)) throw new RangeError(`Invalid action param path "${op.path}"`);
    if (op.op === "mul" && !Object.hasOwn(a.params, second)) {
      if (isWildcard) return true;
      throw new RangeError(`Cannot multiply missing action param "${second}" on "${op.path}"`);
    }
    a.params[second] = applyNumOp(a.params[second] ?? 0, op.op, op.value, op.path);
    return true;
  }
  if (root === "gate" && parts.length === 2) {
    applyGateOp(a, second, op);
    return true;
  }
  if (root === "windows" && parts.length >= 3) {
    applyWindowOp(findWindow(a.windows, second), parts, op);
    return true;
  }
  return false;
}

function applyActionOp(a: MutableAction, op: PatchOp, isWildcard: boolean): void {
  const parts = op.path.split(".");
  if (applyNestedActionOp(a, parts, op, isWildcard)) return;
  if (parts.length !== 1) throw new RangeError(`Unsupported ActionPatch path "${op.path}"`);
  switch (parts[0] ?? "") {
    case "duration":
      a.duration = Math.round(applyNumOp(a.duration, op.op, op.value, op.path));
      return;
    case "effects":
      a.effects = applyListPatch(a.effects, op, isEffectOp);
      return;
    case "grantTags":
      if (!isWildcard) a.grantTags = applyStrListOp(a.grantTags, op);
      return;
    case "statModifiers":
      if (!isWildcard) a.statModifiers = applyListPatch(a.statModifiers, op, isStatMod);
      return;
    default:
      throw new RangeError(`Unsupported ActionPatch path "${op.path}"`);
  }
}

function finalizeGate(a: MutableAction): ActionGate | undefined {
  if (a.gateAll.length === 0 && a.gateAny.length === 0 && a.gateNone.length === 0 && a.gateFields.length === 0) return undefined;
  return {
    ...(a.gateAll.length === 0 ? {} : { all: a.gateAll }),
    ...(a.gateAny.length === 0 ? {} : { any: a.gateAny }),
    ...(a.gateNone.length === 0 ? {} : { none: a.gateNone }),
    ...(a.gateFields.length === 0 ? {} : { fields: a.gateFields }),
  };
}

function compileSingleAction(base: ActionDef, ordered: ReadonlyArray<ActionPatch>): ActionDef {
  const m: MutableAction = {
    duration: base.duration,
    gateAll: [...(base.gate?.all ?? [])],
    gateAny: [...(base.gate?.any ?? [])],
    gateNone: [...(base.gate?.none ?? [])],
    gateFields: [...(base.gate?.fields ?? [])],
    grantTags: [...base.grantTags],
    params: { ...base.params },
    windows: base.windows.map((w) => ({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: [...w.grantTags],
      volume: w.volume,
      limitPerTarget: w.limitPerTarget,
      effects: [...w.effects],
    })),
    effects: [...base.effects],
    statModifiers: [...base.statModifiers],
  };
  for (const patch of ordered) {
    if (patch.target !== "*" && patch.target !== base.id) continue;
    for (const op of patch.ops) applyActionOp(m, op, patch.target === "*");
  }
  const windows: ActiveWindow[] = m.windows.map((w) => {
    const toTick = Math.min(Math.max(0, w.toTick), m.duration);
    const fromTick = Math.min(Math.max(0, w.fromTick), toTick);
    return {
      key: w.key,
      fromTick,
      toTick,
      grantTags: w.grantTags,
      ...(w.volume === undefined ? {} : { volume: w.volume }),
      limitPerTarget: w.limitPerTarget,
      effects: w.effects,
    };
  });
  const gate = finalizeGate(m);
  return {
    id: base.id,
    duration: m.duration,
    ...(gate === undefined ? {} : { gate }),
    grantTags: m.grantTags,
    params: m.params,
    windows,
    effects: m.effects,
    statModifiers: m.statModifiers,
  };
}

function hashVolumeShape(h: number, shape: VolumeShape | undefined, sc: DataView): number {
  if (shape === undefined) return fnvMixU32(h, 0);
  const acc = fnvMixString(fnvMixU32(h, 1), shape.shape);
  switch (shape.shape) {
    case "sphere":
      return fnvMixF64(acc, shape.radius, sc);
    case "cylinder":
      return fnvMixF64(fnvMixF64(acc, shape.radius, sc), shape.halfHeight, sc);
    case "annulus":
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, shape.innerRadius, sc), shape.outerRadius, sc), shape.halfHeight, sc);
    case "obb":
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, shape.halfX, sc), shape.halfY, sc), shape.halfZ, sc);
    case "corridor":
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, shape.length, sc), shape.halfWidth, sc), shape.halfHeight, sc);
    case "cone":
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, shape.radius, sc), shape.halfAngleRad, sc), shape.halfHeight, sc);
    case "capsule":
      return fnvMixF64(fnvMixF64(fnvMixF64(acc, shape.halfHeight, sc), shape.radius, sc), shape.pitch, sc);
  }
}

function hashStatMods(h: number, mods: ReadonlyArray<StatModifier>, sc: DataView): number {
  return mods.reduce((acc, m) => {
    const base = fnvMixF64(fnvMixString(fnvMixString(fnvMixString(acc, m.source), m.stat), m.kind), m.value, sc);
    return m.kind === "convert" || m.kind === "gain" ? fnvMixString(base, m.convertTo) : base;
  }, fnvMixU32(h, mods.length));
}

function hashEffects(h: number, effects: ReadonlyArray<EffectOp>, sc: DataView): number {
  return effects.reduce((acc, ef) => hashEffectOp(acc, ef, sc), fnvMixU32(h, effects.length));
}

function hashParams(h: number, params: ActionDef["params"], sc: DataView): number {
  const keys = Object.keys(params).toSorted((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return keys.reduce((acc, k) => fnvMixF64(fnvMixString(acc, k), params[k] ?? 0, sc), fnvMixU32(h, keys.length));
}

function hashWindow(h: number, w: ActiveWindow, sc: DataView): number {
  const timing = fnvMixU32(fnvMixU32(fnvMixU32(fnvMixString(h, w.key), w.fromTick), w.toTick), w.limitPerTarget);
  return hashEffects(hashVolumeShape(fnvMixStrings(timing, w.grantTags), w.volume, sc), w.effects, sc);
}

function hashFieldGates(h: number, fields: ReadonlyArray<FieldGate> | undefined, sc: DataView): number {
  if (fields === undefined || fields.length === 0) return fnvMixU32(h, 0);
  return fields.reduce((acc, g) => {
    const mask = (g.min === undefined ? 0 : 1) | (g.max === undefined ? 0 : 2);
    const withMask = fnvMixU32(fnvMixString(acc, g.field.key), mask);
    const withMin = g.min === undefined ? withMask : fnvMixF64(withMask, g.min, sc);
    return g.max === undefined ? withMin : fnvMixF64(withMin, g.max, sc);
  }, fnvMixU32(h, fields.length));
}

export function hashActionDef(h: number, a: ActionDef, sc: DataView): number {
  const head = hashFieldGates(hashTagQuery(fnvMixU32(fnvMixString(h, a.id), a.duration), a.gate), a.gate?.fields, sc);
  const params = hashParams(fnvMixStrings(head, a.grantTags), a.params, sc);
  const windows = a.windows.reduce((acc, w) => hashWindow(acc, w, sc), fnvMixU32(params, a.windows.length));
  return hashStatMods(hashEffects(windows, a.effects, sc), a.statModifiers, sc);
}

const MAX_ACTION_WINDOWS = 32;
const U32_MAX = 0xffff_ffff;

const isCount = (value: number): boolean => Number.isInteger(value) && value > 0 && value <= U32_MAX;

function validateGrantTags(tags: ReadonlyArray<string>, id: string, tagGraph: TagGraph | undefined): void {
  for (const tag of tags) {
    if (tag.trim().length === 0) throw new RangeError(`Blank grant tag on "${id}"`);
    tagGraph?.bitOf(tag);
  }
}

function validateWindow(action: ActionDef, w: ActiveWindow, tagGraph: TagGraph | undefined): void {
  const id = `${action.id}.${w.key}`;
  if (w.key.trim().length === 0) throw new RangeError(`Blank window key on "${action.id}"`);
  if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0 || w.toTick < w.fromTick || w.toTick > action.duration) {
    throw new RangeError(`Invalid window bounds on "${id}"`);
  }
  if (!isCount(w.limitPerTarget)) throw new RangeError(`Invalid limitPerTarget on "${id}"`);
  if (w.volume !== undefined && !isValidVolumeShape(w.volume)) throw new RangeError(`Invalid window volume on "${id}"`);
  validateGrantTags(w.grantTags, id, tagGraph);
  for (const ef of w.effects) validateEffectOp(ef, tagGraph);
}

function validateFieldGates(fields: ReadonlyArray<FieldGate> | undefined, actionId: string): void {
  if (fields === undefined) return;
  for (const g of fields) {
    if (g.field.kind === "vec3" || g.field.kind === "entity") {
      throw new RangeError(`FieldGate on "${actionId}" cannot target "${g.field.kind}" field "${g.field.key}"`);
    }
    if (g.min === undefined && g.max === undefined) {
      throw new RangeError(`FieldGate on "${actionId}" requires min and/or max for "${g.field.key}"`);
    }
    if (g.min !== undefined && !Number.isFinite(g.min)) throw new RangeError(`Non-finite FieldGate min on "${actionId}"`);
    if (g.max !== undefined && !Number.isFinite(g.max)) throw new RangeError(`Non-finite FieldGate max on "${actionId}"`);
    if (g.min !== undefined && g.max !== undefined && g.min > g.max) {
      throw new RangeError(`FieldGate min > max on "${actionId}" for "${g.field.key}"`);
    }
  }
}

export function validateActionDef(action: ActionDef, tagGraph?: TagGraph): void {
  if (action.id.trim().length === 0) throw new RangeError(`Invalid action id: "${action.id}"`);
  if (!isCount(action.duration)) throw new RangeError(`Invalid action duration on "${action.id}": ${String(action.duration)}`);
  if (action.windows.length > MAX_ACTION_WINDOWS) {
    throw new RangeError(`Action "${action.id}" exceeds max ${String(MAX_ACTION_WINDOWS)} windows`);
  }
  validateTagQuery(action.gate, tagGraph);
  validateFieldGates(action.gate?.fields, action.id);
  validateGrantTags(action.grantTags, action.id, tagGraph);
  for (const [k, v] of Object.entries(action.params)) {
    if (!isParamKey(k) || !Number.isFinite(v)) throw new RangeError(`Invalid action param "${k}" on "${action.id}"`);
  }
  for (const ef of action.effects) validateEffectOp(ef, tagGraph);
  for (const w of action.windows) validateWindow(action, w, tagGraph);
}

export function validateActionPatch(patch: ActionPatch): ActionPatch {
  if (patch.id.trim().length === 0 || patch.target.trim().length === 0) {
    throw new RangeError("Invalid ActionPatch id or target");
  }
  if (!Number.isInteger(patch.phase)) throw new RangeError(`Invalid ActionPatch phase: ${String(patch.phase)}`);
  for (const op of patch.ops) {
    if (op.path.trim().length === 0) throw new RangeError(`Blank path on ActionPatch "${patch.id}"`);
  }
  return patch;
}

function applyWildcardPassiveOp(
  passiveModifiers: StatModifier[],
  passiveTags: string[],
  op: PatchOp,
  hasActions: boolean,
): void {
  if (op.path === "statModifiers") {
    const next = applyListPatch(passiveModifiers, op, isStatMod);
    if (next !== passiveModifiers) passiveModifiers.splice(0, passiveModifiers.length, ...next);
    return;
  }
  if (op.path === "grantTags") {
    const next = applyStrListOp(passiveTags, op);
    if (next !== passiveTags) passiveTags.splice(0, passiveTags.length, ...next);
    return;
  }
  if (!hasActions) {
    throw new RangeError(`Wildcard ActionPatch op "${op.path}" is neither passive nor applicable to any action`);
  }
}

function collectWildcardPassives(
  ordered: ReadonlyArray<ActionPatch>,
  tagGraph: TagGraph | undefined,
  hasActions: boolean,
): { readonly passiveModifiers: StatModifier[]; readonly passiveTags: string[]; readonly appliedPatchIds: string[] } {
  const passiveModifiers: StatModifier[] = [];
  const passiveTags: string[] = [];
  const appliedPatchIds: string[] = [];
  for (const p of ordered) {
    appliedPatchIds.push(p.id);
    if (p.target !== "*") continue;
    for (const op of p.ops) applyWildcardPassiveOp(passiveModifiers, passiveTags, op, hasActions);
  }
  if (tagGraph !== undefined) {
    for (const t of passiveTags) tagGraph.bitOf(t);
  }
  return { passiveModifiers, passiveTags, appliedPatchIds };
}

export function compileProfile(
  baseActions: ReadonlyArray<ActionDef>,
  patches: ReadonlyArray<ActionPatch>,
  tagGraph?: TagGraph,
): CompiledProfile {
  const seenIds = new Set<string>();
  const ordered = patches
    .map((patch, order) => {
      if (seenIds.has(patch.id)) throw new RangeError(`Duplicate ActionPatch id "${patch.id}"`);
      seenIds.add(patch.id);
      return { patch: validateActionPatch(patch), order };
    })
    .toSorted((a, b) => (a.patch.phase === b.patch.phase ? a.order - b.order : a.patch.phase - b.patch.phase))
    .map((entry) => entry.patch);

  const baseIds = new Set<string>();
  for (const base of baseActions) {
    if (baseIds.has(base.id)) throw new RangeError(`Duplicate action "${base.id}"`);
    baseIds.add(base.id);
  }
  for (const patch of ordered) {
    if (patch.target !== "*" && !baseIds.has(patch.target)) {
      throw new RangeError(`ActionPatch "${patch.id}" targets unknown action "${patch.target}"`);
    }
  }

  const actions: ActionDef[] = [];
  const byId = new Map<string, ActionDef>();
  for (const base of baseActions) {
    const compiled = compileSingleAction(base, ordered);
    validateActionDef(compiled, tagGraph);
    actions.push(compiled);
    byId.set(compiled.id, compiled);
  }

  const { passiveModifiers, passiveTags, appliedPatchIds } = collectWildcardPassives(
    ordered,
    tagGraph,
    baseActions.length > 0,
  );

  const sc = new DataView(new ArrayBuffer(8));
  const passives = hashStatMods(fnvMixStrings(fnvMixStrings(FNV_OFFSET_BASIS, appliedPatchIds), passiveTags), passiveModifiers, sc);
  const contentHash = actions.reduce((acc, a) => hashActionDef(acc, a, sc), fnvMixU32(passives, actions.length));

  return {
    actions,
    passiveModifiers,
    passiveTags,
    appliedPatchIds,
    contentHash,
    has: (id) => byId.has(id),
    action(id: string): ActionDef {
      const found = byId.get(id);
      if (found === undefined) throw new RangeError(`Unknown compiled action "${id}"`);
      return found;
    },
  };
}
