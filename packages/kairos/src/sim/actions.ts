// kairos/sim/actions — Phased ActionPatch profiles, ActionDef, ActiveWindow (limitPerTarget), zero-alloc SoA ActionRuntime.

import type { EntityId, SimTick } from "../protocol/ids.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import {
  compileProfile,
  PATCH_PHASE_BASE,
  PATCH_PHASE_CONTACT,
  PATCH_PHASE_DELIVERY,
  PATCH_PHASE_EFFECTS,
  PATCH_PHASE_VOLUME,
  validateActionPatch,
  type ActionDef,
  type ActionDelivery,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowSpec,
  type CompiledAction,
  type CompiledProfile,
  type ContactHook,
} from "./_action_patch.ts";
import {
  advanceActivePool,
  detachPoolAction,
  growActivePool,
  hashActivePool,
  makeActivePool,
  type WindowHooks,
} from "./_action_pool.ts";
import type { StatModifier } from "./stats.ts";

export {
  compileProfile,
  PATCH_PHASE_BASE,
  PATCH_PHASE_CONTACT,
  PATCH_PHASE_DELIVERY,
  PATCH_PHASE_EFFECTS,
  PATCH_PHASE_VOLUME,
  type ActionDef,
  type ActionDelivery,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowSpec,
  type CompiledAction,
  type CompiledProfile,
  type ContactHook,
  type WindowHooks,
};

export const MAX_ACTION_WINDOWS = 32;

export interface ActionSpec {
  readonly id: string;
  readonly duration: number;
  readonly windows: ReadonlyArray<ActiveWindowSpec>;
  readonly lockTicks?: number;
  readonly delivery?: ActionDelivery;
  readonly volume?: VolumeShape;
  readonly cardinality?: number;
  readonly magnitudeScale?: number;
  readonly resourceScale?: number;
  readonly contactHooks?: ReadonlyArray<ContactHook>;
  readonly grantTags?: ReadonlyArray<string>;
  readonly blockedByTags?: ReadonlyArray<string>;
  readonly statModifiers?: ReadonlyArray<StatModifier>;
  readonly slotCapacity?: number;
}

export interface ActionRuntime {
  readonly defaultProfile: CompiledProfile;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  profileOf(entity: EntityId): CompiledProfile;
  compiledAction(entity: EntityId, actionId: string): CompiledAction | undefined;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  recordWindowTarget(entity: EntityId, windowIndex: number, target: EntityId): boolean;
  hashState(h: number, entities: Uint32Array, scratch: DataView): number;
}

function validateWindows(windows: ReadonlyArray<ActiveWindowSpec>, duration: number, id: string): ActiveWindow[] {
  if (windows.length > MAX_ACTION_WINDOWS) {
    throw new RangeError(`Action "${id}" exceeds max ${String(MAX_ACTION_WINDOWS)} windows`);
  }
  const out: ActiveWindow[] = [];
  for (const w of windows) {
    if (w.key.trim().length === 0) throw new RangeError("Invalid ActiveWindow key");
    if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0 || w.toTick < w.fromTick || w.toTick > duration) {
      throw new RangeError(`Invalid ActiveWindow bounds on "${w.key}"`);
    }
    const lim = w.limitPerTarget ?? 1;
    if (!Number.isInteger(lim) || lim <= 0) throw new RangeError(`Invalid limitPerTarget on "${w.key}"`);
    out.push({ key: w.key, fromTick: w.fromTick, toTick: w.toTick, grantTags: w.grantTags ?? [], limitPerTarget: lim });
  }
  return out;
}

function validateActionBounds(spec: ActionSpec): void {
  if (spec.cardinality !== undefined && (!Number.isInteger(spec.cardinality) || spec.cardinality <= 0)) {
    throw new RangeError(`Invalid cardinality on "${spec.id}"`);
  }
  if (spec.magnitudeScale !== undefined && (!Number.isFinite(spec.magnitudeScale) || spec.magnitudeScale <= 0)) {
    throw new RangeError(`Invalid magnitudeScale on "${spec.id}"`);
  }
  if (spec.resourceScale !== undefined && (!Number.isFinite(spec.resourceScale) || spec.resourceScale < 0)) {
    throw new RangeError(`Invalid resourceScale on "${spec.id}"`);
  }
  if (spec.slotCapacity !== undefined && (!Number.isInteger(spec.slotCapacity) || spec.slotCapacity < 0)) {
    throw new RangeError(`Invalid slotCapacity on "${spec.id}"`);
  }
}

function buildActionDefaults(spec: ActionSpec, lockTicks: number): ActionDef {
  return {
    id: spec.id,
    duration: spec.duration,
    lockTicks,
    windows: validateWindows(spec.windows, spec.duration, spec.id),
    delivery: spec.delivery ?? { kind: "direct" },
    volume: spec.volume,
    cardinality: spec.cardinality ?? 1,
    magnitudeScale: spec.magnitudeScale ?? 1,
    resourceScale: spec.resourceScale ?? 1,
    contactHooks: spec.contactHooks ?? [],
    grantTags: spec.grantTags ?? [],
    blockedByTags: spec.blockedByTags ?? [],
    statModifiers: spec.statModifiers ?? [],
    slotCapacity: spec.slotCapacity ?? 4,
  };
}

export function defineAction(spec: ActionSpec): ActionDef {
  if (spec.id.trim().length === 0) throw new RangeError(`Invalid action id: "${spec.id}"`);
  if (!Number.isInteger(spec.duration) || spec.duration <= 0) throw new RangeError(`Invalid action duration: ${String(spec.duration)}`);
  const lockTicks = spec.lockTicks ?? 0;
  if (!Number.isInteger(lockTicks) || lockTicks < 0) throw new RangeError(`Invalid lockTicks: ${String(lockTicks)}`);
  if (spec.volume !== undefined && !isValidVolumeShape(spec.volume)) throw new RangeError(`Invalid volume on "${spec.id}"`);
  validateActionBounds(spec);
  return buildActionDefaults(spec, lockTicks);
}

export function definePatch(patch: ActionPatch): ActionPatch {
  return validateActionPatch(patch);
}

export function makeActionRuntime(
  baseActions: ReadonlyArray<ActionDef>,
  hooks: WindowHooks,
  initialCapacity = 64,
  isAlive?: (entity: EntityId) => boolean,
): ActionRuntime {
  const cap = Math.max(16, initialCapacity);
  const defaultProfile = compileProfile(baseActions, []);
  const profiles = new Map<number, CompiledProfile>();
  const pool = makeActivePool(cap, hooks);

  function resolveAction(entity: EntityId, actionId: string): CompiledAction | undefined {
    const profile = profiles.get(entity) ?? defaultProfile;
    return profile.has(actionId) ? profile.action(actionId) : undefined;
  }

  return {
    defaultProfile,
    setProfile(entity, profile): void {
      if (profile === undefined) {
        profiles.delete(entity);
        return;
      }
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot set profile on dead entity ${String(entity)}`);
      }
      profiles.set(entity, profile);
    },
    profileOf: (entity) => profiles.get(entity) ?? defaultProfile,
    compiledAction: resolveAction,
    start(entity, actionId, tick): void {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot start action "${actionId}" on dead entity ${String(entity)}`);
      }
      const action = resolveAction(entity, actionId);
      if (action === undefined) throw new RangeError(`Unknown action "${actionId}"`);
      let guard = 0;
      while (pool.slotByEntity.has(entity)) {
        guard += 1;
        if (guard > 16) throw new RangeError(`Re-entrant ActionRuntime.start() loop on entity ${String(entity)}`);
        detachPoolAction(pool, entity, tick);
      }
      if (pool.count >= pool.capacity) growActivePool(pool);
      const slot = pool.count;
      const gen = pool.nextGen;
      pool.nextGen = pool.nextGen === 0xffff_ffff ? 1 : pool.nextGen + 1;
      pool.entityArr[slot] = entity;
      pool.startTickArr[slot] = tick;
      pool.durationArr[slot] = action.duration;
      pool.enteredMaskArr[slot] = 0;
      pool.exitedMaskArr[slot] = 0;
      pool.genArr[slot] = gen;
      pool.actionRefs[slot] = action;
      pool.slotByEntity.set(entity, slot);
      pool.count += 1;
      hooks.onActionStart(entity, action, tick);
    },
    cancel(entity, tick): void {
      detachPoolAction(pool, entity, tick);
    },
    advance(tick): void {
      advanceActivePool(pool, tick);
    },
    isActive: (entity) => pool.slotByEntity.has(entity),
    activeAction(entity): string | undefined {
      const slot = pool.slotByEntity.get(entity);
      return slot === undefined ? undefined : pool.actionRefs[slot]?.id;
    },
    recordWindowTarget(entity, windowIndex, target): boolean {
      const slot = pool.slotByEntity.get(entity);
      if (slot === undefined) return false;
      const win = pool.actionRefs[slot]?.windows[windowIndex];
      if (win === undefined) return false;
      const bit = (1 << windowIndex) >>> 0;
      const isOpen = ((pool.enteredMaskArr[slot] ?? 0) & bit) !== 0 && ((pool.exitedMaskArr[slot] ?? 0) & bit) === 0;
      return isOpen && pool.dedup.record(entity, windowIndex, target, win.limitPerTarget);
    },
    hashState: (h, entities, scratch) => hashActivePool(pool, profiles, entities, h, scratch),
  };
}
