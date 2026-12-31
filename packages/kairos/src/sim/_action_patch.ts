// Phased ActionPatch structural compiler (0: Base -> 10: Delivery -> 20: Volume -> 30: Contact -> 40: Effects).
// Compiled ONCE at loadout equip/swap — zero `if` branches in the 60 Hz tick!

import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import type { ActionDef, ActiveWindow, ActiveWindowSpec } from "./actions.ts";
import type { StatModifier } from "./stats.ts";

export const PATCH_PHASE_BASE = 0;
export const PATCH_PHASE_DELIVERY = 10;
export const PATCH_PHASE_VOLUME = 20;
export const PATCH_PHASE_CONTACT = 30;
export const PATCH_PHASE_EFFECTS = 40;

export type ActionDelivery =
  | { readonly kind: "direct" }
  | {
      readonly kind: "spawn_proxy";
      readonly proxyId: string;
      readonly count: number;
      readonly lifetimeTicks: number;
    };

export interface ContactHook {
  readonly id: string;
  readonly key: string;
  readonly magnitude: number;
  readonly tag?: string;
}

export interface ActionPatch {
  readonly id: string;
  readonly actionId: string;
  readonly phase: number;
  readonly durationDelta?: number;
  readonly cooldownDelta?: number;
  readonly setSlotCapacity?: number;
  readonly setDelivery?: ActionDelivery;
  readonly setVolume?: VolumeShape;
  readonly volumeScale?: number;
  readonly cardinalityDelta?: number;
  readonly maxHitsPerTarget?: number;
  readonly powerScaleMul?: number;
  readonly costScaleMul?: number;
  readonly replaceWindows?: ReadonlyArray<ActiveWindowSpec>;
  readonly addContactHooks?: ReadonlyArray<ContactHook>;
  readonly addGrantTags?: ReadonlyArray<string>;
  readonly addBlockedByTags?: ReadonlyArray<string>;
  readonly addStatModifiers?: ReadonlyArray<StatModifier>;
}

export interface CompiledAction {
  readonly id: string;
  readonly duration: number;
  readonly cooldownTicks: number;
  readonly windows: ReadonlyArray<ActiveWindow>;
  readonly delivery: ActionDelivery;
  readonly volume: VolumeShape | undefined;
  readonly cardinality: number;
  readonly powerScale: number;
  readonly costScale: number;
  readonly contactHooks: ReadonlyArray<ContactHook>;
  readonly grantTags: ReadonlyArray<string>;
  readonly blockedByTags: ReadonlyArray<string>;
  readonly statModifiers: ReadonlyArray<StatModifier>;
  readonly slotCapacity: number;
}

export interface CompiledLoadout {
  readonly actions: ReadonlyArray<CompiledAction>;
  readonly passiveModifiers: ReadonlyArray<StatModifier>;
  readonly passiveTags: ReadonlyArray<string>;
  readonly appliedPatchIds: ReadonlyArray<string>;
  readonly slotCapacity: number;
  has(id: string): boolean;
  action(id: string): CompiledAction;
}

function validateDelivery(delivery: ActionDelivery): void {
  if (delivery.kind === "direct") return;
  if (delivery.proxyId.trim().length === 0) throw new RangeError("Invalid ActionDelivery proxyId");
  if (!Number.isInteger(delivery.count) || delivery.count <= 0) {
    throw new RangeError(`Invalid proxy count: ${String(delivery.count)}`);
  }
  if (!Number.isInteger(delivery.lifetimeTicks) || delivery.lifetimeTicks <= 0) {
    throw new RangeError(`Invalid proxy lifetimeTicks: ${String(delivery.lifetimeTicks)}`);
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
  const bad = !Number.isFinite(val) || (exclusive ? val <= min : val < min);
  if (bad) throw new RangeError(`Invalid ${label}: ${String(val)}`);
}

function validatePatchNumeric(patch: ActionPatch): void {
  checkOptInt(patch.durationDelta, undefined, "durationDelta");
  checkOptInt(patch.cooldownDelta, undefined, "cooldownDelta");
  checkOptInt(patch.maxHitsPerTarget, 1, "maxHitsPerTarget");
  checkOptFinite(patch.volumeScale, 0, true, "volumeScale");
  checkOptFinite(patch.powerScaleMul, 0, true, "powerScaleMul");
  checkOptFinite(patch.costScaleMul, 0, false, "costScaleMul");
}

function validateReplaceWindows(windows: ReadonlyArray<ActiveWindowSpec>, patchId: string): void {
  if (windows.length > 32) throw new RangeError(`Patch "${patchId}" exceeds max 32 windows`);
  for (const w of windows) {
    if (w.key.trim().length === 0) throw new RangeError(`Invalid window key on patch "${patchId}"`);
    if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0 || w.toTick < w.fromTick) {
      throw new RangeError(`Invalid window bounds on patch "${patchId}"`);
    }
    const maxHits = w.maxHitsPerTarget ?? 1;
    if (!Number.isInteger(maxHits) || maxHits <= 0) throw new RangeError(`Invalid maxHitsPerTarget on patch "${patchId}"`);
  }
}

function validateModifiers(mods: ReadonlyArray<StatModifier>, patchId: string): void {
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
  if (patch.addStatModifiers !== undefined) validateModifiers(patch.addStatModifiers, patch.id);
  for (const tag of [...(patch.addGrantTags ?? []), ...(patch.addBlockedByTags ?? [])]) {
    if (tag.trim().length === 0) throw new RangeError(`Blank tag on patch "${patch.id}"`);
  }
}

export function validateActionPatch(patch: ActionPatch): ActionPatch {
  if (patch.id.trim().length === 0 || patch.actionId.trim().length === 0) {
    throw new RangeError("Invalid ActionPatch id or actionId");
  }
  if (!Number.isInteger(patch.phase)) throw new RangeError(`Invalid ActionPatch phase: ${String(patch.phase)}`);
  validatePatchNumeric(patch);
  checkOptInt(patch.cardinalityDelta, undefined, "cardinalityDelta");
  checkOptInt(patch.setSlotCapacity, 0, "setSlotCapacity");
  if (patch.setDelivery !== undefined) validateDelivery(patch.setDelivery);
  if (patch.setVolume !== undefined && !isValidVolumeShape(patch.setVolume)) {
    throw new RangeError(`Invalid setVolume on patch "${patch.id}"`);
  }
  if (patch.replaceWindows !== undefined) validateReplaceWindows(patch.replaceWindows, patch.id);
  validatePatchLists(patch);
  return patch;
}

interface MutableActionBuild {
  duration: number;
  cooldownTicks: number;
  windows: ActiveWindow[];
  delivery: ActionDelivery;
  volume: VolumeShape | undefined;
  cardinality: number;
  powerScale: number;
  costScale: number;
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

function applyWindowPatch(b: MutableActionBuild, p: ActionPatch): void {
  if (p.replaceWindows !== undefined) {
    b.windows = p.replaceWindows.map((w) => ({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: w.grantTags ?? [],
      maxHitsPerTarget: w.maxHitsPerTarget ?? 1,
    }));
  }
  if (p.maxHitsPerTarget !== undefined) {
    const cap = p.maxHitsPerTarget;
    b.windows = b.windows.map((w) => ({ ...w, maxHitsPerTarget: cap }));
  }
}

function applyPatchTagsAndCheck(b: MutableActionBuild, p: ActionPatch, actionId: string): void {
  if (p.addContactHooks !== undefined) b.contactHooks.push(...p.addContactHooks);
  if (p.actionId !== "*") {
    appendUnique(b.grantTags, p.addGrantTags);
    appendUnique(b.blockedByTags, p.addBlockedByTags);
    if (p.addStatModifiers !== undefined) b.statModifiers.push(...p.addStatModifiers);
  }
  if (b.volume !== undefined && !isValidVolumeShape(b.volume)) {
    throw new RangeError(`Action "${actionId}" volume overflowed finite bounds`);
  }
  if (!Number.isFinite(b.powerScale) || !Number.isFinite(b.costScale)) {
    throw new RangeError(`Action "${actionId}" scale overflowed finite bounds`);
  }
}

function applyOnePatch(b: MutableActionBuild, p: ActionPatch, actionId: string): void {
  if (p.durationDelta !== undefined) b.duration += p.durationDelta;
  if (b.duration <= 0) throw new RangeError(`Action "${actionId}" duration must remain > 0`);
  if (p.cooldownDelta !== undefined) b.cooldownTicks = Math.max(0, b.cooldownTicks + p.cooldownDelta);
  if (p.setSlotCapacity !== undefined) b.slotCapacity = p.setSlotCapacity;
  if (p.setDelivery !== undefined) b.delivery = p.setDelivery;
  if (p.setVolume !== undefined) b.volume = p.setVolume;
  if (p.volumeScale !== undefined && b.volume !== undefined) b.volume = scaleShape(b.volume, p.volumeScale);
  if (p.cardinalityDelta !== undefined) b.cardinality = Math.max(1, b.cardinality + p.cardinalityDelta);
  if (p.powerScaleMul !== undefined) b.powerScale *= p.powerScaleMul;
  if (p.costScaleMul !== undefined) b.costScale *= p.costScaleMul;
  applyWindowPatch(b, p);
  applyPatchTagsAndCheck(b, p, actionId);
}

function compileSingleAction(base: ActionDef, ordered: ReadonlyArray<ActionPatch>): CompiledAction {
  const b: MutableActionBuild = {
    duration: base.duration,
    cooldownTicks: base.cooldownTicks,
    windows: base.windows.slice(),
    delivery: base.delivery,
    volume: base.volume,
    cardinality: base.cardinality,
    powerScale: base.powerScale,
    costScale: base.costScale,
    slotCapacity: base.slotCapacity,
    contactHooks: base.contactHooks.slice(),
    grantTags: base.grantTags.slice(),
    blockedByTags: base.blockedByTags.slice(),
    statModifiers: base.statModifiers.slice(),
  };

  for (const patch of ordered) {
    if (patch.actionId === "*" || patch.actionId === base.id) applyOnePatch(b, patch, base.id);
  }

  const clampedWindows = b.windows.map((w) => {
    const toTick = Math.min(w.toTick, b.duration);
    return { ...w, fromTick: Math.min(w.fromTick, toTick), toTick };
  });

  return {
    id: base.id,
    duration: b.duration,
    cooldownTicks: b.cooldownTicks,
    windows: clampedWindows,
    delivery: b.delivery,
    volume: b.volume,
    cardinality: b.cardinality,
    powerScale: b.powerScale,
    costScale: b.costScale,
    contactHooks: b.contactHooks,
    grantTags: b.grantTags,
    blockedByTags: b.blockedByTags,
    statModifiers: b.statModifiers,
    slotCapacity: b.slotCapacity,
  };
}

export function compileLoadout(
  baseActions: ReadonlyArray<ActionDef>,
  patches: ReadonlyArray<ActionPatch>,
): CompiledLoadout {
  const seenPatchIds = new Set<string>();
  const ordered = patches
    .map((patch, order) => {
      if (seenPatchIds.has(patch.id)) throw new RangeError(`Duplicate ActionPatch id "${patch.id}"`);
      seenPatchIds.add(patch.id);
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

  return {
    actions,
    passiveModifiers,
    passiveTags,
    appliedPatchIds,
    slotCapacity,
    has: (id) => byId.has(id),
    action(id: string): CompiledAction {
      const found = byId.get(id);
      if (found === undefined) throw new RangeError(`Unknown compiled action "${id}"`);
      return found;
    },
  };
}
