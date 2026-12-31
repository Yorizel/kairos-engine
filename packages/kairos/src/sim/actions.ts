// kairos/sim/actions — Minimal 100% genre-agnostic ActionDef, generic path-based ActionPatch, and zero-alloc SoA ActionRuntime.

import type { EntityId, SimTick } from "../protocol/ids.ts";
import { isValidVolumeShape } from "../protocol/volume.ts";
import {
  compileProfile,
  validateActionDef,
  validateActionPatch,
  validateProfileTags,
  type ActionDef,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowInput,
  type CompiledProfile,
  type PatchOp,
  type PatchOpKind,
} from "./_action_patch.ts";
import {
  advanceActivePool,
  detachPoolAction,
  growActivePool,
  hashActivePool,
  makeActivePool,
  type WindowHooks,
} from "./_action_pool.ts";
import { validateEffectOp, type EffectOp } from "./effects.ts";
import type { StatModifier } from "./stats.ts";
import type { TagQuery } from "./tags.ts";

export {
  compileProfile,
  validateActionDef,
  validateProfileTags,
  type ActionDef,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowInput,
  type CompiledProfile,
  type PatchOp,
  type PatchOpKind,
  type WindowHooks,
};

export const MAX_ACTION_WINDOWS = 32;

export interface ActionInput {
  readonly id: string;
  readonly duration: number;
  readonly gate?: TagQuery;
  readonly grantTags?: ReadonlyArray<string>;
  readonly params?: Readonly<Record<string, number>>;
  readonly windows: ReadonlyArray<ActiveWindowInput>;
  readonly effects?: ReadonlyArray<EffectOp>;
  readonly statModifiers?: ReadonlyArray<StatModifier>;
}

export interface ActionRuntime {
  readonly defaultProfile: CompiledProfile;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  profileOf(entity: EntityId): CompiledProfile;
  compiledAction(entity: EntityId, actionId: string): ActionDef | undefined;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  activeDef(entity: EntityId): ActionDef | undefined;
  activeGen(entity: EntityId): number;
  recordWindowTarget(entity: EntityId, windowIndex: number, target: EntityId): boolean;
  hashState(h: number, entities: Uint32Array, scratch: DataView): number;
}

function checkWindowBounds(w: ActiveWindowInput, duration: number): void {
  if (w.key.trim().length === 0) throw new RangeError("Invalid ActiveWindow key");
  if (!Number.isInteger(w.fromTick) || !Number.isInteger(w.toTick) || w.fromTick < 0 || w.toTick < w.fromTick || w.toTick > duration) {
    throw new RangeError(`Invalid ActiveWindow bounds on "${w.key}"`);
  }
}

function validateOneWindow(w: ActiveWindowInput, duration: number): ActiveWindow {
  checkWindowBounds(w, duration);
  const lim = w.limitPerTarget ?? 1;
  if (!Number.isInteger(lim) || lim <= 0) throw new RangeError(`Invalid limitPerTarget on "${w.key}"`);
  if (w.volume !== undefined && !isValidVolumeShape(w.volume)) throw new RangeError(`Invalid window volume on "${w.key}"`);
  for (const ef of w.effects ?? []) validateEffectOp(ef);
  return {
    key: w.key,
    fromTick: w.fromTick,
    toTick: w.toTick,
    grantTags: w.grantTags ?? [],
    ...(w.volume === undefined ? {} : { volume: w.volume }),
    limitPerTarget: lim,
    effects: w.effects ?? [],
  };
}

function validateWindows(windows: ReadonlyArray<ActiveWindowInput>, duration: number, id: string): ActiveWindow[] {
  if (windows.length > MAX_ACTION_WINDOWS) {
    throw new RangeError(`Action "${id}" exceeds max ${String(MAX_ACTION_WINDOWS)} windows`);
  }
  return windows.map((w) => validateOneWindow(w, duration));
}

export function defineAction(spec: ActionInput): ActionDef {
  if (spec.id.trim().length === 0) throw new RangeError(`Invalid action id: "${spec.id}"`);
  if (!Number.isInteger(spec.duration) || spec.duration <= 0) throw new RangeError(`Invalid action duration: ${String(spec.duration)}`);
  const params: Record<string, number> = {};
  for (const [k, v] of Object.entries(spec.params ?? {})) {
    if (k.trim().length === 0 || !Number.isFinite(v)) throw new RangeError(`Invalid action param "${k}" on "${spec.id}"`);
    params[k] = v;
  }
  for (const ef of spec.effects ?? []) validateEffectOp(ef);
  return {
    id: spec.id,
    duration: spec.duration,
    ...(spec.gate === undefined ? {} : { gate: spec.gate }),
    grantTags: spec.grantTags ?? [],
    params,
    windows: validateWindows(spec.windows, spec.duration, spec.id),
    effects: spec.effects ?? [],
    statModifiers: spec.statModifiers ?? [],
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
  const defaultProfile = compileProfile(baseActions, []);
  const profiles = new Map<number, CompiledProfile>();
  const pool = makeActivePool(cap, hooks);

  function resolveAction(entity: EntityId, actionId: string): ActionDef | undefined {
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
    activeDef(entity): ActionDef | undefined {
      const slot = pool.slotByEntity.get(entity);
      return slot === undefined ? undefined : pool.actionRefs[slot];
    },
    activeGen(entity): number {
      const slot = pool.slotByEntity.get(entity);
      return slot === undefined ? 0 : (pool.genArr[slot] ?? 0);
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
