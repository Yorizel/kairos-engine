// Internal phased ActionPatch profile compiler (0: Base -> 10: Delivery -> 20: Volume -> 30: Contact -> 40: Effects).
// 100% genre-agnostic, compiled once at profile swap — zero branches in tick!

import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import type { StatModifier } from "./stats.ts";

export const PATCH_PHASE_BASE = 0;
export const PATCH_PHASE_DELIVERY = 10;
export const PATCH_PHASE_VOLUME = 20;
export const PATCH_PHASE_CONTACT = 30;
export const PATCH_PHASE_EFFECTS = 40;

export type ActionDelivery =
  | { readonly kind: "direct" }
  | {
      readonly kind: "spawn_entity";
      readonly templateId: string;
      readonly count: number;
      readonly lifetimeTicks: number;
    };

export interface ContactHook {
  readonly id: string;
  readonly key: string;
  readonly magnitude: number;
  readonly tag?: string;
}

export interface ActiveWindow {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags: ReadonlyArray<string>;
  readonly limitPerTarget: number;
}

export interface ActiveWindowSpec {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags?: ReadonlyArray<string>;
  readonly limitPerTarget?: number;
}

export interface ActionDef {
  readonly id: string;
  readonly duration: number;
  readonly lockTicks: number;
  readonly windows: ReadonlyArray<ActiveWindow>;
  readonly delivery: ActionDelivery;
  readonly volume: VolumeShape | undefined;
  readonly cardinality: number;
  readonly magnitudeScale: number;
  readonly resourceScale: number;
  readonly contactHooks: ReadonlyArray<ContactHook>;
  readonly grantTags: ReadonlyArray<string>;
  readonly blockedByTags: ReadonlyArray<string>;
  readonly statModifiers: ReadonlyArray<StatModifier>;
  readonly slotCapacity: number;
}

export interface ActionPatch {
  readonly id: string;
  readonly actionId: string;
  readonly phase: number;
  readonly durationDelta?: number;
  readonly lockDelta?: number;
  readonly setSlotCapacity?: number;
  readonly setDelivery?: ActionDelivery;
  readonly setVolume?: VolumeShape;
  readonly volumeScale?: number;
  readonly cardinalityDelta?: number;
  readonly limitPerTarget?: number;
  readonly magnitudeScaleMul?: number;
  readonly resourceScaleMul?: number;
  readonly replaceWindows?: ReadonlyArray<ActiveWindowSpec>;
  readonly addContactHooks?: ReadonlyArray<ContactHook>;
  readonly addGrantTags?: ReadonlyArray<string>;
  readonly addBlockedByTags?: ReadonlyArray<string>;
  readonly addStatModifiers?: ReadonlyArray<StatModifier>;
}

export interface CompiledAction {
  readonly id: string;
  readonly duration: number;
  readonly lockTicks: number;
  readonly windows: ReadonlyArray<ActiveWindow>;
  readonly delivery: ActionDelivery;
  readonly volume: VolumeShape | undefined;
  readonly cardinality: number;
  readonly magnitudeScale: number;
  readonly resourceScale: number;
  readonly contactHooks: ReadonlyArray<ContactHook>;
  readonly grantTags: ReadonlyArray<string>;
  readonly blockedByTags: ReadonlyArray<string>;
  readonly statModifiers: ReadonlyArray<StatModifier>;
  readonly slotCapacity: number;
}

export interface CompiledProfile {
  readonly actions: ReadonlyArray<CompiledAction>;
  readonly passiveModifiers: ReadonlyArray<StatModifier>;
  readonly passiveTags: ReadonlyArray<string>;
  readonly appliedPatchIds: ReadonlyArray<string>;
  readonly slotCapacity: number;
  readonly contentHash: number;
  has(id: string): boolean;
  action(id: string): CompiledAction;
}

function validateDelivery(delivery: ActionDelivery): void {
  if (delivery.kind === "direct") return;
  if (delivery.templateId.trim().length === 0) throw new RangeError("Invalid ActionDelivery templateId");
  if (!Number.isInteger(delivery.count) || delivery.count <= 0) {
    throw new RangeError(`Invalid spawn count: ${String(delivery.count)}`);
  }
  if (!Number.isInteger(delivery.lifetimeTicks) || delivery.lifetimeTicks <= 0) {
    throw new RangeError(`Invalid lifetimeTicks: ${String(delivery.lifetimeTicks)}`);
  }
}

function scaleShape(shape: VolumeShape, factor: number): VolumeShape {
  switch (shape.shape) {
    case "sphere":
      return { shape: "sphere", radius: shape.radius * factor };
    case "cone":
      return { shape: "cone", radius: shape.radius * factor, halfAngleRad: shape.halfAngleRad, halfHeight: shape.halfHeight };
    case "corridor":
      return { shape: "corridor", length: shape.length * factor, halfWidth: shape.halfWidth * factor, halfHeight: shape.halfHeight };
    case "annulus":
      return { shape: "annulus", innerRadius: shape.innerRadius * factor, outerRadius: shape.outerRadius * factor, halfHeight: shape.halfHeight };
    case "cylinder":
      return { shape: "cylinder", radius: shape.radius * factor, halfHeight: shape.halfHeight };
    case "obb":
      return { shape: "obb", halfX: shape.halfX * factor, halfY: shape.halfY, halfZ: shape.halfZ * factor };
    case "capsule":
      return { shape: "capsule", halfHeight: shape.halfHeight * factor, radius: shape.radius * factor, pitch: shape.pitch };
  }
}

function checkOptInt(val: number | undefined, min: number | undefined, label: string): void {
  if (val === undefined) return;
  if (!Number.isInteger(val) || (min !== undefined && val < min)) {
    throw new RangeError(`Invalid ${label}: ${String(val)}`);
  }
}

function checkOptFinite(val: number | undefined, min: number, exclusive: boolean, label: string): void {
  if (val === undefined) return;
  if (!Number.isFinite(val) || (exclusive ? val <= min : val < min)) {
    throw new RangeError(`Invalid ${label}: ${String(val)}`);
  }
}

function validateReplaceWindows(windows: ReadonlyArray<ActiveWindowSpec>, patchId: string): void {
  if (windows.length > 32) throw new RangeError(`Patch "${patchId}" exceeds max 32 windows`);
  for (const w of windows) {
    if (w.key.trim().length === 0) throw new RangeError(`Invalid window key on patch "${patchId}"`);
    if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0 || w.toTick < w.fromTick) {
      throw new RangeError(`Invalid window bounds on patch "${patchId}"`);
    }
    const lim = w.limitPerTarget ?? 1;
    if (!Number.isInteger(lim) || lim <= 0) throw new RangeError(`Invalid limitPerTarget on patch "${patchId}"`);
  }
}

function validatePatchModifiers(mods: ReadonlyArray<StatModifier> | undefined, patchId: string): void {
  if (mods === undefined) return;
  for (const mod of mods) {
    if (mod.source.trim().length === 0 || !Number.isFinite(mod.value)) {
      throw new RangeError(`Invalid StatModifier on patch "${patchId}"`);
    }
    if ((mod.kind === "convert" || mod.kind === "gain") && mod.value < 0) {
      throw new RangeError(`Negative ${mod.kind} ratio on patch "${patchId}"`);
    }
  }
}

function validatePatchLists(patch: ActionPatch): void {
  for (const hook of patch.addContactHooks ?? []) {
    if (hook.id.trim().length === 0 || hook.key.trim().length === 0 || !Number.isFinite(hook.magnitude)) {
      throw new RangeError(`Invalid ContactHook on patch "${patch.id}"`);
    }
  }
  validatePatchModifiers(patch.addStatModifiers, patch.id);
  for (const tag of [...(patch.addGrantTags ?? []), ...(patch.addBlockedByTags ?? [])]) {
    if (tag.trim().length === 0) throw new RangeError(`Blank tag on patch "${patch.id}"`);
  }
}

export function validateActionPatch(patch: ActionPatch): ActionPatch {
  if (patch.id.trim().length === 0 || patch.actionId.trim().length === 0) {
    throw new RangeError("Invalid ActionPatch id or actionId");
  }
  if (!Number.isInteger(patch.phase)) throw new RangeError(`Invalid ActionPatch phase: ${String(patch.phase)}`);
  checkOptInt(patch.durationDelta, undefined, "durationDelta");
  checkOptInt(patch.lockDelta, undefined, "lockDelta");
  checkOptInt(patch.cardinalityDelta, undefined, "cardinalityDelta");
  checkOptInt(patch.setSlotCapacity, 0, "setSlotCapacity");
  checkOptInt(patch.limitPerTarget, 1, "limitPerTarget");
  checkOptFinite(patch.volumeScale, 0, true, "volumeScale");
  checkOptFinite(patch.magnitudeScaleMul, 0, true, "magnitudeScaleMul");
  checkOptFinite(patch.resourceScaleMul, 0, false, "resourceScaleMul");
  if (patch.setDelivery !== undefined) validateDelivery(patch.setDelivery);
  if (patch.setVolume !== undefined && !isValidVolumeShape(patch.setVolume)) {
    throw new RangeError(`Invalid setVolume on patch "${patch.id}"`);
  }
  if (patch.replaceWindows !== undefined) validateReplaceWindows(patch.replaceWindows, patch.id);
  validatePatchLists(patch);
  return patch;
}

interface MutableBuild {
  duration: number;
  lockTicks: number;
  windows: ActiveWindow[];
  delivery: ActionDelivery;
  volume: VolumeShape | undefined;
  cardinality: number;
  magnitudeScale: number;
  resourceScale: number;
  slotCapacity: number;
  readonly contactHooks: ContactHook[];
  readonly grantTags: string[];
  readonly blockedByTags: string[];
  readonly statModifiers: StatModifier[];
}

function appendUnique(target: string[], items: ReadonlyArray<string> | undefined): void {
  if (items === undefined) return;
  for (const item of items) {
    if (!target.includes(item)) target.push(item);
  }
}

function applyWindowAndTagPatch(b: MutableBuild, p: ActionPatch, actionId: string): void {
  if (p.replaceWindows !== undefined) {
    b.windows = p.replaceWindows.map((w) => ({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: w.grantTags ?? [],
      limitPerTarget: w.limitPerTarget ?? 1,
    }));
  }
  if (p.limitPerTarget !== undefined) {
    const cap = p.limitPerTarget;
    b.windows = b.windows.map((w) => ({ ...w, limitPerTarget: cap }));
  }
  if (p.addContactHooks !== undefined) b.contactHooks.push(...p.addContactHooks);
  if (p.actionId !== "*") {
    appendUnique(b.grantTags, p.addGrantTags);
    appendUnique(b.blockedByTags, p.addBlockedByTags);
    if (p.addStatModifiers !== undefined) b.statModifiers.push(...p.addStatModifiers);
  }
  if (b.volume !== undefined && !isValidVolumeShape(b.volume)) {
    throw new RangeError(`Action "${actionId}" volume overflowed finite bounds`);
  }
  if (!Number.isFinite(b.magnitudeScale) || !Number.isFinite(b.resourceScale)) {
    throw new RangeError(`Action "${actionId}" scale overflowed finite bounds`);
  }
}

function applyOnePatch(b: MutableBuild, p: ActionPatch, actionId: string): void {
  if (p.durationDelta !== undefined) b.duration += p.durationDelta;
  if (b.duration <= 0) throw new RangeError(`Action "${actionId}" duration must remain > 0`);
  if (p.lockDelta !== undefined) b.lockTicks = Math.max(0, b.lockTicks + p.lockDelta);
  if (p.setSlotCapacity !== undefined) b.slotCapacity = p.setSlotCapacity;
  if (p.setDelivery !== undefined) b.delivery = p.setDelivery;
  if (p.setVolume !== undefined) b.volume = p.setVolume;
  if (p.volumeScale !== undefined && b.volume !== undefined) b.volume = scaleShape(b.volume, p.volumeScale);
  if (p.cardinalityDelta !== undefined) b.cardinality = Math.max(1, b.cardinality + p.cardinalityDelta);
  if (p.magnitudeScaleMul !== undefined) b.magnitudeScale *= p.magnitudeScaleMul;
  if (p.resourceScaleMul !== undefined) b.resourceScale *= p.resourceScaleMul;
  applyWindowAndTagPatch(b, p, actionId);
}

function compileSingleAction(base: ActionDef, ordered: ReadonlyArray<ActionPatch>): CompiledAction {
  const b: MutableBuild = {
    duration: base.duration,
    lockTicks: base.lockTicks,
    windows: base.windows.slice(),
    delivery: base.delivery,
    volume: base.volume,
    cardinality: base.cardinality,
    magnitudeScale: base.magnitudeScale,
    resourceScale: base.resourceScale,
    slotCapacity: base.slotCapacity,
    contactHooks: base.contactHooks.slice(),
    grantTags: base.grantTags.slice(),
    blockedByTags: base.blockedByTags.slice(),
    statModifiers: base.statModifiers.slice(),
  };
  for (const patch of ordered) {
    if (patch.actionId === "*" || patch.actionId === base.id) applyOnePatch(b, patch, base.id);
  }
  const windows = b.windows.map((w) => {
    const toTick = Math.min(w.toTick, b.duration);
    return { ...w, fromTick: Math.min(w.fromTick, toTick), toTick };
  });
  return { ...b, id: base.id, windows };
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

function hashCompiledAction(h: number, a: CompiledAction, sc: DataView): number {
  let acc = fnvMixU32(fnvMixU32(fnvMixString(h, a.id), a.duration), a.lockTicks);
  acc = fnvMixU32(fnvMixF64(fnvMixF64(fnvMixU32(acc, a.cardinality), a.magnitudeScale, sc), a.resourceScale, sc), a.slotCapacity);
  acc = a.delivery.kind === "direct"
    ? fnvMixU32(acc, 0)
    : fnvMixU32(fnvMixU32(fnvMixString(fnvMixU32(acc, 1), a.delivery.templateId), a.delivery.count), a.delivery.lifetimeTicks);
  acc = hashVolumeShape(acc, a.volume, sc);
  acc = fnvMixU32(acc, a.windows.length);
  for (const w of a.windows) {
    acc = hashStrList(fnvMixU32(fnvMixU32(fnvMixU32(fnvMixString(acc, w.key), w.fromTick), w.toTick), w.limitPerTarget), w.grantTags);
  }
  acc = fnvMixU32(acc, a.contactHooks.length);
  for (const hook of a.contactHooks) {
    acc = fnvMixString(fnvMixF64(fnvMixString(fnvMixString(acc, hook.id), hook.key), hook.magnitude, sc), hook.tag ?? "");
  }
  acc = hashStrList(hashStrList(acc, a.grantTags), a.blockedByTags);
  return hashStatMods(acc, a.statModifiers, sc);
}

function computeProfileHash(
  actions: ReadonlyArray<CompiledAction>,
  passiveModifiers: ReadonlyArray<StatModifier>,
  passiveTags: ReadonlyArray<string>,
  appliedPatchIds: ReadonlyArray<string>,
  slotCapacity: number,
): number {
  const sc = new DataView(new ArrayBuffer(8));
  let acc = fnvMixU32(FNV_OFFSET_BASIS, slotCapacity);
  acc = hashStrList(hashStrList(acc, appliedPatchIds), passiveTags);
  acc = hashStatMods(acc, passiveModifiers, sc);
  acc = fnvMixU32(acc, actions.length);
  for (const a of actions) acc = hashCompiledAction(acc, a, sc);
  return acc >>> 0;
}

export function compileProfile(
  baseActions: ReadonlyArray<ActionDef>,
  patches: ReadonlyArray<ActionPatch>,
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

  const actions: CompiledAction[] = [];
  const byId = new Map<string, CompiledAction>();
  for (const base of baseActions) {
    if (byId.has(base.id)) throw new RangeError(`Duplicate action "${base.id}"`);
    const compiled = compileSingleAction(base, ordered);
    actions.push(compiled);
    byId.set(compiled.id, compiled);
  }

  const passiveModifiers: StatModifier[] = [];
  const passiveTags: string[] = [];
  const appliedPatchIds: string[] = [];
  let slotCapacity = 4;
  for (const p of ordered) {
    appliedPatchIds.push(p.id);
    if (p.actionId === "*") {
      if (p.setSlotCapacity !== undefined) slotCapacity = p.setSlotCapacity;
      if (p.addStatModifiers !== undefined) passiveModifiers.push(...p.addStatModifiers);
      appendUnique(passiveTags, p.addGrantTags);
    }
  }

  const contentHash = computeProfileHash(actions, passiveModifiers, passiveTags, appliedPatchIds, slotCapacity);

  return {
    actions,
    passiveModifiers,
    passiveTags,
    appliedPatchIds,
    slotCapacity,
    contentHash,
    has: (id) => byId.has(id),
    action(id: string): CompiledAction {
      const found = byId.get(id);
      if (found === undefined) throw new RangeError(`Unknown compiled action "${id}"`);
      return found;
    },
  };
}
