// kairos/sim/actions — Minimal 100% genre-agnostic ActionDef, pure typed ActionPatch, and zero-alloc SoA ActionRuntime.

import type { EntityId, SimTick } from "../protocol/ids.ts";
import type { SavedActionsState } from "../protocol/state.ts";
import {
  assertCompiledProfile,
  compileProfile,
  validateActionDef,
  validateActionPatch,
  type ActionDef,
  type ActionGate,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowInput,
  type CompiledProfile,
  type FieldGate,
  type ProfilePassives,
} from "./_action_patch.ts";
import {
  advanceActivePool,
  detachPoolAction,
  expireActivePool,
  growActivePool,
  hashActivePool,
  loadActivePool,
  makeActivePool,
  saveActivePool,
  type WindowHooks,
} from "./_action_pool.ts";
import type { EffectOp } from "./effects.ts";
import type { StatModifier } from "./stats.ts";

export {
  compileProfile,
  type ActionDef,
  type ActionGate,
  type ActionPatch,
  type ActiveWindow,
  type ActiveWindowInput,
  type CompiledProfile,
  type FieldGate,
  type ProfilePassives,
  type WindowHooks,
};

export interface ActionInput {
  readonly id: string;
  readonly duration: number;
  readonly gate?: ActionGate;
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
  expire(tick: SimTick): void;
  advance(tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  activeDef(entity: EntityId): ActionDef | undefined;
  activeGen(entity: EntityId): number;
  localTick(entity: EntityId): number | undefined;
  recordWindowTarget(entity: EntityId, windowIndex: number, target: EntityId): boolean;
  save(scratch: DataView): SavedActionsState;
  load(
    saved: SavedActionsState,
    resolveProfile: (contentHash: number) => CompiledProfile | undefined,
    resolveAction: (actionId: string, actionHash: number) => ActionDef | undefined,
  ): void;
  hashState(h: number, entities: Uint32Array, scratch: DataView): number;
}

export function defineAction(spec: ActionInput): ActionDef {
  const action: ActionDef = {
    id: spec.id,
    duration: spec.duration,
    ...(spec.gate === undefined ? {} : { gate: spec.gate }),
    grantTags: spec.grantTags ?? [],
    params: { ...spec.params },
    windows: spec.windows.map((w) => ({
      key: w.key,
      fromTick: w.fromTick,
      toTick: w.toTick,
      grantTags: w.grantTags ?? [],
      ...(w.volume === undefined ? {} : { volume: w.volume }),
      limitPerTarget: w.limitPerTarget ?? 1,
      effects: w.effects ?? [],
    })),
    effects: spec.effects ?? [],
    statModifiers: spec.statModifiers ?? [],
  };
  validateActionDef(action);
  return action;
}

export function defineActionPatch(patch: ActionPatch): ActionPatch {
  return validateActionPatch(patch);
}

export function makeActionRuntime(
  baseActions: ReadonlyArray<ActionDef>,
  hooks: WindowHooks,
  initialCapacity = 64,
  isAlive?: (entity: EntityId) => boolean,
  getTick?: () => number,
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
      if (profile === undefined || profile === defaultProfile) {
        profiles.delete(entity);
        return;
      }
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot set profile on dead entity ${String(entity)}`);
      }
      assertCompiledProfile(profile);
      profiles.set(entity, profile);
    },
    profileOf: (entity) => profiles.get(entity) ?? defaultProfile,
    compiledAction: resolveAction,
    start(entity, actionId, tick): void {
      if (isAlive !== undefined && !isAlive(entity)) {
        throw new RangeError(`Cannot start action "${actionId}" on dead entity ${String(entity)}`);
      }
      if (pool.closing === entity) throw new RangeError(`onExit cannot start action "${actionId}" on the entity whose action is ending`);
      const action = resolveAction(entity, actionId);
      if (action === undefined) throw new RangeError(`Unknown action "${actionId}"`);
      for (let guard = 0; pool.slotByEntity.has(entity); guard += 1) {
        if (guard === 16) throw new RangeError(`Re-entrant ActionRuntime.start() loop on entity ${String(entity)}`);
        detachPoolAction(pool, entity, tick);
      }
      if (pool.count >= pool.capacity) growActivePool(pool);
      const slot = pool.count;
      const gen = pool.nextGen;
      pool.nextGen = pool.nextGen === 0xffff_ffff ? 1 : pool.nextGen + 1;
      pool.entityArr[slot] = entity;
      pool.startTickArr[slot] = tick <= pool.lastAdvancedTick ? tick + 1 : tick;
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
    expire(tick): void {
      expireActivePool(pool, tick);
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
    localTick(entity): number | undefined {
      const slot = pool.slotByEntity.get(entity);
      if (slot === undefined) return undefined;
      const now = getTick === undefined ? Math.max(0, pool.lastAdvancedTick) : getTick();
      return Math.max(0, now - (pool.startTickArr[slot] ?? 0));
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
    save: (scratch) => saveActivePool(pool, profiles, scratch),
    load(saved, resolveProfile, lookupAction): void {
      loadActivePool(pool, profiles, saved, resolveProfile, lookupAction);
    },
    hashState: (h, entities, scratch) => hashActivePool(pool, profiles, entities, h, scratch),
  };
}
