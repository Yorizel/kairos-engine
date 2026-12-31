// kairos/sim/actions — Phased ActionPatch loadouts, ActionDef (grantTags/cooldownTicks), ActiveWindow (maxHitsPerTarget dedup #12), SoA ActionRuntime.

import type { EntityId, SimTick } from "../protocol/ids.ts";
import { isValidVolumeShape, type VolumeShape } from "../protocol/volume.ts";
import {
  compileLoadout,
  PATCH_PHASE_BASE,
  PATCH_PHASE_CONTACT,
  PATCH_PHASE_DELIVERY,
  PATCH_PHASE_EFFECTS,
  PATCH_PHASE_VOLUME,
  validateActionPatch,
  type ActionDelivery,
  type ActionPatch,
  type CompiledAction,
  type CompiledLoadout,
  type ContactHook,
} from "./_action_patch.ts";
import {
  advanceActivePool,
  detachPoolAction,
  growActivePool,
  hashActivePool,
  makeActivePool,
  makeHitDedupPool,
} from "./_action_pool.ts";
import type { StatModifier } from "./stats.ts";

export {
  compileLoadout,
  PATCH_PHASE_BASE,
  PATCH_PHASE_CONTACT,
  PATCH_PHASE_DELIVERY,
  PATCH_PHASE_EFFECTS,
  PATCH_PHASE_VOLUME,
  type ActionDelivery,
  type ActionPatch,
  type CompiledAction,
  type CompiledLoadout,
  type ContactHook,
};

export const MAX_ACTION_WINDOWS = 32;

export interface ActiveWindow {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags: ReadonlyArray<string>;
  readonly maxHitsPerTarget: number;
}

export interface ActiveWindowSpec {
  readonly key: string;
  readonly fromTick: number;
  readonly toTick: number;
  readonly grantTags?: ReadonlyArray<string>;
  readonly maxHitsPerTarget?: number;
}

export interface ActionSpec {
  readonly id: string;
  readonly duration: number;
  readonly windows: ReadonlyArray<ActiveWindowSpec>;
  readonly cooldownTicks?: number;
  readonly delivery?: ActionDelivery;
  readonly volume?: VolumeShape;
  readonly cardinality?: number;
  readonly powerScale?: number;
  readonly costScale?: number;
  readonly contactHooks?: ReadonlyArray<ContactHook>;
  readonly grantTags?: ReadonlyArray<string>;
  readonly blockedByTags?: ReadonlyArray<string>;
  readonly statModifiers?: ReadonlyArray<StatModifier>;
  readonly slotCapacity?: number;
}

export interface ActionDef {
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

export interface WindowHooks {
  onActionStart(entity: EntityId, action: CompiledAction, tick: SimTick): void;
  onActionEnd(entity: EntityId, action: CompiledAction, tick: SimTick): void;
  onEnter(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onActive(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onExit(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
}

export interface ActionRuntime {
  readonly defaultLoadout: CompiledLoadout;
  setLoadout(entity: EntityId, loadout: CompiledLoadout | undefined): void;
  loadoutOf(entity: EntityId): CompiledLoadout;
  compiledAction(entity: EntityId, actionId: string): CompiledAction | undefined;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  recordWindowHit(entity: EntityId, windowIndex: number, target: EntityId): boolean;
  hashState(h: number, entities: Uint32Array, entityCount: number, scratch: DataView): number;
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
    const maxHits = w.maxHitsPerTarget ?? 1;
    if (!Number.isInteger(maxHits) || maxHits <= 0) throw new RangeError(`Invalid maxHitsPerTarget on "${w.key}"`);
    out.push({ key: w.key, fromTick: w.fromTick, toTick: w.toTick, grantTags: w.grantTags ?? [], maxHitsPerTarget: maxHits });
  }
  return out;
}

function validateActionNumericBounds(spec: ActionSpec): void {
  if (spec.cardinality !== undefined && (!Number.isInteger(spec.cardinality) || spec.cardinality <= 0)) {
    throw new RangeError(`Invalid cardinality on "${spec.id}"`);
  }
  if (spec.powerScale !== undefined && (!Number.isFinite(spec.powerScale) || spec.powerScale <= 0)) {
    throw new RangeError(`Invalid powerScale on "${spec.id}"`);
  }
  if (spec.costScale !== undefined && (!Number.isFinite(spec.costScale) || spec.costScale < 0)) {
    throw new RangeError(`Invalid costScale on "${spec.id}"`);
  }
  if (spec.slotCapacity !== undefined && (!Number.isInteger(spec.slotCapacity) || spec.slotCapacity < 0)) {
    throw new RangeError(`Invalid slotCapacity on "${spec.id}"`);
  }
}

function validateActionHeader(spec: ActionSpec): number {
  if (spec.id.trim().length === 0) throw new RangeError(`Invalid action id: "${spec.id}"`);
  if (!Number.isInteger(spec.duration) || spec.duration <= 0) {
    throw new RangeError(`Invalid action duration: ${String(spec.duration)}`);
  }
  const cd = spec.cooldownTicks ?? 0;
  if (!Number.isInteger(cd) || cd < 0) throw new RangeError(`Invalid cooldownTicks: ${String(cd)}`);
  if (spec.volume !== undefined && !isValidVolumeShape(spec.volume)) {
    throw new RangeError(`Invalid action volume on "${spec.id}"`);
  }
  validateActionNumericBounds(spec);
  return cd;
}

export function defineAction(spec: ActionSpec): ActionDef {
  const cooldownTicks = validateActionHeader(spec);
  return {
    id: spec.id,
    duration: spec.duration,
    cooldownTicks,
    windows: validateWindows(spec.windows, spec.duration, spec.id),
    delivery: spec.delivery ?? { kind: "direct" },
    volume: spec.volume,
    cardinality: spec.cardinality ?? 1,
    powerScale: spec.powerScale ?? 1,
    costScale: spec.costScale ?? 1,
    contactHooks: spec.contactHooks ?? [],
    grantTags: spec.grantTags ?? [],
    blockedByTags: spec.blockedByTags ?? [],
    statModifiers: spec.statModifiers ?? [],
    slotCapacity: spec.slotCapacity ?? 4,
  };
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
  const defaultLoadout = compileLoadout(baseActions, []);
  const entityLoadouts = new Map<number, CompiledLoadout>();
  const dedup = makeHitDedupPool(cap);
  const pool = makeActivePool(cap);

  function resolveAction(entity: EntityId, actionId: string): CompiledAction | undefined {
    const loadout = entityLoadouts.get(entity) ?? defaultLoadout;
    return loadout.has(actionId) ? loadout.action(actionId) : undefined;
  }

  return {
    defaultLoadout,
    setLoadout(entity, loadout): void {
      if (loadout === undefined) {
        entityLoadouts.delete(entity);
        return;
      }
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot set loadout on dead entity ${String(entity)}`);
      }
      entityLoadouts.set(entity, loadout);
    },
    loadoutOf: (entity) => entityLoadouts.get(entity) ?? defaultLoadout,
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
        detachPoolAction(pool, dedup, hooks, entity, tick);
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
      detachPoolAction(pool, dedup, hooks, entity, tick);
    },
    advance(tick): void {
      advanceActivePool(pool, dedup, hooks, tick);
    },
    isActive: (entity) => pool.slotByEntity.has(entity),
    activeAction(entity): string | undefined {
      const slot = pool.slotByEntity.get(entity);
      return slot === undefined ? undefined : pool.actionRefs[slot]?.id;
    },
    recordWindowHit(entity, windowIndex, target): boolean {
      const slot = pool.slotByEntity.get(entity);
      if (slot === undefined) return false;
      const win = pool.actionRefs[slot]?.windows[windowIndex];
      if (win === undefined) return false;
      const bit = (1 << windowIndex) >>> 0;
      const isOpen = ((pool.enteredMaskArr[slot] ?? 0) & bit) !== 0 && ((pool.exitedMaskArr[slot] ?? 0) & bit) === 0;
      return isOpen && dedup.record(entity, windowIndex, target, win.maxHitsPerTarget);
    },
    hashState: (h, entities, count, scratch) => hashActivePool(pool, dedup, entityLoadouts, h, entities, count, scratch),
  };
}
