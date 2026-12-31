// Internal minimal ActionDef + generic path-based ActionPatch compiler (zero genre/combat fields, phase is plain integer!).
// Validates every tag, window, volume, and EffectOp upfront at compileProfile() time — never explodes mid-tick!

import { Predicate, Schema } from "effect";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import { hashEffectOp, hashTagQuery, validateEffectOp, validateTagQuery, type EffectOp } from "./effects.ts";
import type { StatModifier } from "./stats.ts";
import type { TagGraph, TagQuery } from "./tags.ts";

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
  readonly gate?: TagQuery;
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

const NonEmptyStrSchema = Schema.String.check(Schema.isMinLength(1));
const StringListSchema = Schema.Array(NonEmptyStrSchema);

const StatModSchema = Schema.Union([
  Schema.Struct({
    source: NonEmptyStrSchema,
    stat: NonEmptyStrSchema,
    kind: Schema.Literals(["flat", "inc", "more", "override", "clampMin", "clampMax"]),
    value: Schema.Finite,
  }),
  Schema.Struct({
    source: NonEmptyStrSchema,
    stat: NonEmptyStrSchema,
    kind: Schema.Literals(["convert", "gain"]),
    value: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    convertTo: NonEmptyStrSchema,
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

const FieldHandleSchema = Schema.Struct({
  key: NonEmptyStrSchema,
  component: NonEmptyStrSchema,
  field: NonEmptyStrSchema,
  kind: Schema.Literals(["f32", "f64", "i32", "u32", "u16", "u8", "entity", "vec3"]),
  stride: Schema.Finite,
});

const LinearValueSchema = Schema.Union([
  Schema.Finite,
  Schema.Struct({
    base: Schema.Finite,
    terms: Schema.optional(Schema.Array(Schema.Struct({ of: Schema.Literals(["source", "target"]), stat: NonEmptyStrSchema, mul: Schema.Finite }))),
  }),
]);

const EffectOpSchema = Schema.Union([
  Schema.Struct({ op: Schema.Literals(["add", "max"]), target: Schema.Literals(["source", "target"]), field: FieldHandleSchema, value: LinearValueSchema }),
  Schema.Struct({ op: Schema.Literal("tag"), target: Schema.Literals(["source", "target"]), tag: NonEmptyStrSchema }),
  Schema.Struct({ op: Schema.Literal("spawn"), prefabId: NonEmptyStrSchema }),
  Schema.Struct({ op: Schema.Literal("cue"), cueId: NonEmptyStrSchema }),
]);

const isStringList = (v: unknown): v is ReadonlyArray<string> =>
  Schema.is(StringListSchema)(v) && v.every((item) => item.trim().length > 0);
const isStatMod = Schema.is(StatModSchema);
const isVolumeShapeObj = Schema.is(VolumeShapeSchema);
const isEffectOp = (v: unknown): v is EffectOp => Schema.is(EffectOpSchema)(v);

function shapeFieldList(shapeName: string): ReadonlyArray<string> | undefined {
  switch (shapeName) {
    case "sphere": return ["radius"];
    case "cylinder": return ["radius", "halfHeight"];
    case "annulus": return ["innerRadius", "outerRadius", "halfHeight"];
    case "obb": return ["halfX", "halfY", "halfZ"];
    case "corridor": return ["length", "halfWidth", "halfHeight"];
    case "cone": return ["radius", "halfAngleRad", "halfHeight"];
    case "capsule": return ["halfHeight", "radius", "pitch"];
    default: return undefined;
  }
}

function applyNumOp(current: number, op: PatchOpKind, raw: unknown, path: string): number {
  if (!isFiniteNum(raw)) throw new RangeError(`Patch op on "${path}" requires finite number`);
  if (op === "set" || op === "replace") return raw;
  if (op === "add") return current + raw;
  if (op === "mul") return current * raw;
  throw new RangeError(`Unsupported numeric patch op "${op}" on "${path}"`);
}

function appendUniqueStr(list: string[], items: ReadonlyArray<string>): void {
  for (const s of items) {
    if (!list.includes(s)) list.push(s);
  }
}

function mutateVolumeField(shape: VolumeShape, field: string, op: PatchOpKind, raw: unknown, path: string): VolumeShape {
  const req = shapeFieldList(shape.shape);
  if (req === undefined || !req.includes(field)) {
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
    if (!isVolumeShapeObj(op.value) || !isValidVolumeShape(op.value)) throw new RangeError(`Invalid volume on "${op.path}"`);
    win.volume = op.value;
    return;
  }
  if (win.volume === undefined) throw new RangeError(`Cannot patch "${op.path}" when window has no volume`);
  win.volume = mutateVolumeField(win.volume, parts[3] ?? "", op.op, op.value, op.path);
  if (!isValidVolumeShape(win.volume)) throw new RangeError(`Patched volume invalid on "${op.path}"`);
}

function applyWindowOp(win: MutableWindow, parts: ReadonlyArray<string>, op: PatchOp): void {
  const field = parts[2] ?? "";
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
    case "volume":
      applyWindowVolumeOp(win, parts, op);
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
  const list = sub === "all" ? a.gateAll : sub === "any" ? a.gateAny : sub === "none" ? a.gateNone : undefined;
  if (list === undefined) throw new RangeError(`Unknown gate path "${op.path}"`);
  const next = applyStrListOp(list, op);
  if (next !== list) list.splice(0, list.length, ...next);
}

function applyNestedActionOp(a: MutableAction, parts: ReadonlyArray<string>, op: PatchOp): boolean {
  const [root, second] = parts;
  if (second === undefined || second.length === 0) return false;
  if (root === "params" && parts.length === 2) {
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
  if (applyNestedActionOp(a, parts, op)) return;
  if (parts.length !== 1) throw new RangeError(`Unsupported ActionPatch path "${op.path}"`);
  switch (parts[0] ?? "") {
    case "duration": {
      const nextDur = Math.round(applyNumOp(a.duration, op.op, op.value, op.path));
      if (!Number.isSafeInteger(nextDur) || nextDur <= 0) {
        throw new RangeError(`Action duration must remain finite integer > 0 (path "${op.path}")`);
      }
      a.duration = nextDur;
      return;
    }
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

function finalizeGate(a: MutableAction): TagQuery | undefined {
  if (a.gateAll.length === 0 && a.gateAny.length === 0 && a.gateNone.length === 0) return undefined;
  return {
    ...(a.gateAll.length === 0 ? {} : { all: a.gateAll }),
    ...(a.gateAny.length === 0 ? {} : { any: a.gateAny }),
    ...(a.gateNone.length === 0 ? {} : { none: a.gateNone }),
  };
}

function compileSingleAction(base: ActionDef, ordered: ReadonlyArray<ActionPatch>): ActionDef {
  const m: MutableAction = {
    duration: base.duration,
    gateAll: [...(base.gate?.all ?? [])],
    gateAny: [...(base.gate?.any ?? [])],
    gateNone: [...(base.gate?.none ?? [])],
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
  let acc = fnvMixU32(h, mods.length);
  for (const m of mods) {
    acc = fnvMixF64(fnvMixString(fnvMixString(fnvMixString(acc, m.source), m.stat), m.kind), m.value, sc);
    if (m.kind === "convert" || m.kind === "gain") acc = fnvMixString(acc, m.convertTo);
  }
  return acc;
}

function hashStrList(h: number, list: ReadonlyArray<string>): number {
  let acc = fnvMixU32(h, list.length);
  for (const s of list) acc = fnvMixString(acc, s);
  return acc;
}

export function hashActionDef(h: number, a: ActionDef, sc: DataView): number {
  let acc = hashTagQuery(fnvMixU32(fnvMixString(h, a.id), a.duration), a.gate);
  acc = hashStrList(acc, a.grantTags);
  const paramKeys = Object.keys(a.params).toSorted((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  acc = fnvMixU32(acc, paramKeys.length);
  for (const k of paramKeys) acc = fnvMixF64(fnvMixString(acc, k), a.params[k] ?? 0, sc);
  acc = fnvMixU32(acc, a.windows.length);
  for (const w of a.windows) {
    acc = hashVolumeShape(
      hashStrList(fnvMixU32(fnvMixU32(fnvMixU32(fnvMixString(acc, w.key), w.fromTick), w.toTick), w.limitPerTarget), w.grantTags),
      w.volume,
      sc,
    );
    acc = fnvMixU32(acc, w.effects.length);
    for (const ef of w.effects) acc = hashEffectOp(acc, ef, sc);
  }
  acc = fnvMixU32(acc, a.effects.length);
  for (const ef of a.effects) acc = hashEffectOp(acc, ef, sc);
  return hashStatMods(acc, a.statModifiers, sc);
}

export function validateActionDef(action: ActionDef, tagGraph?: TagGraph): void {
  validateTagQuery(action.gate, tagGraph);
  for (const t of action.grantTags) {
    if (tagGraph !== undefined) tagGraph.bitOf(t);
  }
  for (const ef of action.effects) validateEffectOp(ef, tagGraph);
  for (const w of action.windows) {
    if (w.volume !== undefined && !isValidVolumeShape(w.volume)) throw new RangeError(`Invalid window volume on "${action.id}.${w.key}"`);
    for (const t of w.grantTags) {
      if (tagGraph !== undefined) tagGraph.bitOf(t);
    }
    for (const ef of w.effects) validateEffectOp(ef, tagGraph);
  }
}

export function validateProfileTags(profile: CompiledProfile, tagGraph: TagGraph): void {
  for (const t of profile.passiveTags) tagGraph.bitOf(t);
  for (const a of profile.actions) validateActionDef(a, tagGraph);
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

function applyWildcardPassiveOp(passiveModifiers: StatModifier[], passiveTags: string[], op: PatchOp): void {
  if (op.path === "statModifiers") {
    const next = applyListPatch(passiveModifiers, op, isStatMod);
    if (next !== passiveModifiers) passiveModifiers.splice(0, passiveModifiers.length, ...next);
  } else if (op.path === "grantTags") {
    const next = applyStrListOp(passiveTags, op);
    if (next !== passiveTags) passiveTags.splice(0, passiveTags.length, ...next);
  }
}

function collectWildcardPassives(
  ordered: ReadonlyArray<ActionPatch>,
  tagGraph: TagGraph | undefined,
): { readonly passiveModifiers: StatModifier[]; readonly passiveTags: string[]; readonly appliedPatchIds: string[] } {
  const passiveModifiers: StatModifier[] = [];
  const passiveTags: string[] = [];
  const appliedPatchIds: string[] = [];
  for (const p of ordered) {
    appliedPatchIds.push(p.id);
    if (p.target !== "*") continue;
    for (const op of p.ops) applyWildcardPassiveOp(passiveModifiers, passiveTags, op);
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

  const actions: ActionDef[] = [];
  const byId = new Map<string, ActionDef>();
  for (const base of baseActions) {
    if (byId.has(base.id)) throw new RangeError(`Duplicate action "${base.id}"`);
    const compiled = compileSingleAction(base, ordered);
    validateActionDef(compiled, tagGraph);
    actions.push(compiled);
    byId.set(compiled.id, compiled);
  }

  const { passiveModifiers, passiveTags, appliedPatchIds } = collectWildcardPassives(ordered, tagGraph);

  const sc = new DataView(new ArrayBuffer(8));
  let contentHash = hashStatMods(hashStrList(hashStrList(FNV_OFFSET_BASIS, appliedPatchIds), passiveTags), passiveModifiers, sc);
  contentHash = fnvMixU32(contentHash, actions.length);
  for (const a of actions) contentHash = hashActionDef(contentHash, a, sc);

  return {
    actions,
    passiveModifiers,
    passiveTags,
    appliedPatchIds,
    contentHash: contentHash >>> 0,
    has: (id) => byId.has(id),
    action(id: string): ActionDef {
      const found = byId.get(id);
      if (found === undefined) throw new RangeError(`Unknown compiled action "${id}"`);
      return found;
    },
  };
}
