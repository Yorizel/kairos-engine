// Internal minimal ActionDef + pure typed ActionPatch (`patch: (a: ActionDef) => ActionDef`) + passives compiler.
// Validates every tag, window, volume, field gate, and EffectOp upfront at compileProfile() time — never explodes mid-tick!

import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixStrings, fnvMixU32 } from "../protocol/snapshot.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import type { FieldHandle } from "../protocol/columns.ts";
import { hashEffectOp, hashTagQuery, validateEffectOp, validateTagQuery, type EffectOp } from "./effects.ts";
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

export interface ActionPatch {
  readonly id: string;
  readonly target: string;
  readonly phase: number;
  readonly patch: (action: ActionDef) => ActionDef;
}

export interface ProfilePassives {
  readonly tags?: ReadonlyArray<string>;
  readonly modifiers?: ReadonlyArray<StatModifier>;
}

export interface CompiledProfile {
  readonly actions: ReadonlyArray<ActionDef>;
  readonly passiveModifiers: ReadonlyArray<StatModifier>;
  readonly passiveTags: ReadonlyArray<string>;
  readonly appliedPatchIds: ReadonlyArray<string>;
  readonly contentHash: number;
  readonly has: (id: string) => boolean;
  readonly action: (id: string) => ActionDef;
}

const MAX_ACTION_WINDOWS = 32;
const U32_MAX = 0xffff_ffff;
const isCount = (value: number): boolean => Number.isInteger(value) && value > 0 && value <= U32_MAX;
const isParamKey = (key: string): boolean => key.trim().length > 0 && !Object.hasOwn(Object.prototype, key);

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
    if (g.field.kind === "entity") {
      throw new RangeError(`FieldGate on "${actionId}" cannot target "entity" field "${g.field.key}"`);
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

function validateStatModifiers(mods: ReadonlyArray<StatModifier>, label: string): void {
  for (const m of mods) {
    if (m.source.trim().length === 0 || m.stat.trim().length === 0) {
      throw new RangeError(`Blank stat modifier source/stat on "${label}"`);
    }
    if (!Number.isFinite(m.value)) throw new RangeError(`Non-finite stat modifier value on "${label}"`);
    if ((m.kind === "convert" || m.kind === "gain") && (m.value < 0 || m.convertTo.trim().length === 0)) {
      throw new RangeError(`Invalid convert/gain modifier on "${label}"`);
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
  validateStatModifiers(action.statModifiers, action.id);
  for (const w of action.windows) validateWindow(action, w, tagGraph);
}

export function validateActionPatch(patch: ActionPatch): ActionPatch {
  if (patch.id.trim().length === 0 || patch.target.trim().length === 0) {
    throw new RangeError("Invalid ActionPatch id or target");
  }
  if (!Number.isInteger(patch.phase)) throw new RangeError(`Invalid ActionPatch phase: ${String(patch.phase)}`);
  return patch;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const v of Object.values(value)) deepFreeze(v);
  return value;
}

function cloneTagQuery(q: { readonly all?: ReadonlyArray<string>; readonly any?: ReadonlyArray<string>; readonly none?: ReadonlyArray<string> }): { readonly all?: ReadonlyArray<string>; readonly any?: ReadonlyArray<string>; readonly none?: ReadonlyArray<string> } {
  return deepFreeze({
    ...(q.all === undefined ? {} : { all: [...q.all] }),
    ...(q.any === undefined ? {} : { any: [...q.any] }),
    ...(q.none === undefined ? {} : { none: [...q.none] }),
  });
}

function cloneLinearValue(v: number | { readonly base: number; readonly terms?: ReadonlyArray<{ readonly of: "source" | "target"; readonly stat: string; readonly mul: number }> }): number | { readonly base: number; readonly terms?: ReadonlyArray<{ readonly of: "source" | "target"; readonly stat: string; readonly mul: number }> } {
  if (typeof v === "number") return v;
  return deepFreeze({
    base: v.base,
    ...(v.terms === undefined ? {} : { terms: v.terms.map((t) => ({ ...t })) }),
  });
}

function freezeFieldHandle(f: FieldHandle): FieldHandle {
  return Object.isFrozen(f) ? f : Object.freeze({ ...f });
}

function cloneEffectOp(ef: EffectOp): EffectOp {
  const when = ef.when === undefined ? {} : { when: cloneTagQuery(ef.when) };
  switch (ef.op) {
    case "add":
      return deepFreeze({ op: "add", target: ef.target, field: freezeFieldHandle(ef.field), value: cloneLinearValue(ef.value), ...when });
    case "max":
      return deepFreeze({ op: "max", target: ef.target, field: freezeFieldHandle(ef.field), value: cloneLinearValue(ef.value), ...when });
    case "tag":
      return deepFreeze({ op: "tag", target: ef.target, tag: ef.tag, ...(ef.ticks === undefined ? {} : { ticks: ef.ticks }), ...when });
    case "spawn":
      return deepFreeze({
        op: "spawn",
        prefabId: ef.prefabId,
        ...(ef.count === undefined ? {} : { count: ef.count }),
        ...(ef.spreadRad === undefined ? {} : { spreadRad: ef.spreadRad }),
        ...(ef.offset === undefined ? {} : { offset: { ...ef.offset } }),
        ...when,
      });
    case "cue":
      return deepFreeze({ op: "cue", cueId: ef.cueId, ...(ef.key === undefined ? {} : { key: ef.key }), ...when });
  }
}

function cloneFieldGate(g: FieldGate): FieldGate {
  return deepFreeze({ ...g, field: freezeFieldHandle(g.field) });
}

function cloneStatMod(m: StatModifier): StatModifier {
  return deepFreeze({ ...m });
}

function cloneVolumeShape(v: VolumeShape): VolumeShape {
  return deepFreeze({ ...v });
}

function freezeAction(a: ActionDef): ActionDef {
  return deepFreeze({
    id: a.id,
    duration: a.duration,
    ...(a.gate === undefined ? {} : {
      gate: {
        ...(a.gate.all === undefined ? {} : { all: [...a.gate.all] }),
        ...(a.gate.any === undefined ? {} : { any: [...a.gate.any] }),
        ...(a.gate.none === undefined ? {} : { none: [...a.gate.none] }),
        ...(a.gate.fields === undefined ? {} : { fields: a.gate.fields.map(cloneFieldGate) }),
      },
    }),
    grantTags: [...a.grantTags],
    params: { ...a.params },
    windows: a.windows.map((w) => ({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: [...w.grantTags],
      ...(w.volume === undefined ? {} : { volume: cloneVolumeShape(w.volume) }),
      limitPerTarget: w.limitPerTarget,
      effects: w.effects.map(cloneEffectOp),
    })),
    effects: a.effects.map(cloneEffectOp),
    statModifiers: a.statModifiers.map(cloneStatMod),
  });
}

function compileSingleAction(base: ActionDef, patches: ReadonlyArray<ActionPatch>): ActionDef {
  return patches.reduce<ActionDef>((acc, p) => {
    if (p.target !== "*" && p.target !== base.id) return acc;
    const next = freezeAction(p.patch(acc));
    if (next.id !== base.id) {
      throw new RangeError(`ActionPatch "${p.id}" must not change action id "${base.id}" to "${next.id}"`);
    }
    return next;
  }, freezeAction(base));
}

const COMPILED_PROFILE_SYM: unique symbol = Symbol("kairos.compiledProfile");

export function assertCompiledProfile(profile: CompiledProfile): void {
  if (!Object.isFrozen(profile) || !Object.hasOwn(profile, COMPILED_PROFILE_SYM)) {
    throw new RangeError("Expected a CompiledProfile created by compileProfile()");
  }
}

export function compileProfile(
  baseActions: ReadonlyArray<ActionDef>,
  patches: ReadonlyArray<ActionPatch>,
  passives?: ProfilePassives,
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

  const passiveTags = Object.freeze([...(passives?.tags ?? [])]);
  const passiveModifiers = Object.freeze((passives?.modifiers ?? []).map(cloneStatMod));
  validateGrantTags(passiveTags, "profile.passives", tagGraph);
  validateStatModifiers(passiveModifiers, "profile.passives");
  const appliedPatchIds = Object.freeze(ordered.map((p) => p.id));

  const sc = new DataView(new ArrayBuffer(8));
  const passivesHash = hashStatMods(fnvMixStrings(fnvMixStrings(FNV_OFFSET_BASIS, appliedPatchIds), passiveTags), passiveModifiers, sc);
  const contentHash = actions.reduce((acc, a) => hashActionDef(acc, a, sc), fnvMixU32(passivesHash, actions.length));

  const profile: CompiledProfile = {
    actions: Object.freeze(actions),
    passiveModifiers,
    passiveTags,
    appliedPatchIds,
    contentHash,
    has: (id: string): boolean => byId.has(id),
    action(id: string): ActionDef {
      const found = byId.get(id);
      if (found === undefined) throw new RangeError(`Unknown compiled action "${id}"`);
      return found;
    },
  };
  Object.defineProperty(profile, COMPILED_PROFILE_SYM, { value: true, enumerable: false, configurable: false, writable: false });
  return Object.freeze(profile);
}
