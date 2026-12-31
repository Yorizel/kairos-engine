// Internal SoA ActionRuntime active pool & per-window target hit deduplication.

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import type { CompiledAction, CompiledLoadout } from "./_action_patch.ts";
import { growF64, growU32 } from "./_storage.ts";
import type { WindowHooks } from "./actions.ts";

export interface HitDedupPool {
  record(entity: EntityId, winIdx: number, target: EntityId, maxHits: number): boolean;
  clearWindow(entity: EntityId, winIdx: number): void;
  clearEntity(entity: EntityId): void;
  hashState(h: number): number;
}

export function makeHitDedupPool(initialCap = 64): HitDedupPool {
  let cap = Math.max(16, initialCap);
  let count = 0;
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let winIdxArr: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let targets: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let hits: Uint32Array<ArrayBuffer> = new Uint32Array(cap);

  function swapRemove(i: number): void {
    const last = count - 1;
    if (i !== last) {
      entities[i] = entities[last] ?? 0;
      winIdxArr[i] = winIdxArr[last] ?? 0;
      targets[i] = targets[last] ?? 0;
      hits[i] = hits[last] ?? 0;
    }
    count -= 1;
  }

  return {
    record(entity, winIdx, target, maxHits): boolean {
      if (!Number.isInteger(maxHits) || maxHits <= 0) return false;
      for (let i = 0; i < count; i += 1) {
        if (entities[i] === entity && winIdxArr[i] === winIdx && targets[i] === target) {
          const cur = hits[i] ?? 0;
          if (cur >= maxHits) return false;
          hits[i] = cur + 1;
          return true;
        }
      }
      if (count >= cap) {
        cap *= 2;
        entities = growU32(entities, cap);
        winIdxArr = growU32(winIdxArr, cap);
        targets = growU32(targets, cap);
        hits = growU32(hits, cap);
      }
      entities[count] = entity;
      winIdxArr[count] = winIdx;
      targets[count] = target;
      hits[count] = 1;
      count += 1;
      return true;
    },
    clearWindow(entity, winIdx): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity && winIdxArr[i] === winIdx) swapRemove(i);
      }
    },
    clearEntity(entity): void {
      for (let i = count - 1; i >= 0; i -= 1) {
        if (entities[i] === entity) swapRemove(i);
      }
    },
    hashState(h: number): number {
      let acc = fnvMixU32(h, count);
      if (count === 0) return acc;
      const order: number[] = [];
      for (let i = 0; i < count; i += 1) order.push(i);
      order.sort((a, b) => {
        const de = (entities[a] ?? 0) - (entities[b] ?? 0);
        if (de !== 0) return de;
        const dw = (winIdxArr[a] ?? 0) - (winIdxArr[b] ?? 0);
        return dw === 0 ? (targets[a] ?? 0) - (targets[b] ?? 0) : dw;
      });
      for (const i of order) {
        acc = fnvMixU32(acc, entities[i] ?? 0);
        acc = fnvMixU32(acc, winIdxArr[i] ?? 0);
        acc = fnvMixU32(acc, targets[i] ?? 0);
        acc = fnvMixU32(acc, hits[i] ?? 0);
      }
      return acc;
    },
  };
}

export interface ActivePool {
  capacity: number;
  count: number;
  nextGen: number;
  entityArr: Uint32Array<ArrayBuffer>;
  startTickArr: Float64Array<ArrayBuffer>;
  durationArr: Uint32Array<ArrayBuffer>;
  enteredMaskArr: Uint32Array<ArrayBuffer>;
  exitedMaskArr: Uint32Array<ArrayBuffer>;
  genArr: Uint32Array<ArrayBuffer>;
  readonly actionRefs: Array<CompiledAction | undefined>;
  iterEntities: Uint32Array<ArrayBuffer>;
  iterGens: Uint32Array<ArrayBuffer>;
  readonly slotByEntity: Map<number, number>;
}

export function makeActivePool(cap: number): ActivePool {
  return {
    capacity: cap,
    count: 0,
    nextGen: 1,
    entityArr: new Uint32Array(cap),
    startTickArr: new Float64Array(cap),
    durationArr: new Uint32Array(cap),
    enteredMaskArr: new Uint32Array(cap),
    exitedMaskArr: new Uint32Array(cap),
    genArr: new Uint32Array(cap),
    actionRefs: new Array<CompiledAction | undefined>(cap).fill(undefined),
    iterEntities: new Uint32Array(cap),
    iterGens: new Uint32Array(cap),
    slotByEntity: new Map<number, number>(),
  };
}

export function growActivePool(p: ActivePool): void {
  const prev = p.capacity;
  const next = p.capacity * 2;
  p.entityArr = growU32(p.entityArr, next);
  p.startTickArr = growF64(p.startTickArr, next);
  p.durationArr = growU32(p.durationArr, next);
  p.enteredMaskArr = growU32(p.enteredMaskArr, next);
  p.exitedMaskArr = growU32(p.exitedMaskArr, next);
  p.genArr = growU32(p.genArr, next);
  p.iterEntities = growU32(p.iterEntities, next);
  p.iterGens = growU32(p.iterGens, next);
  for (let i = prev; i < next; i += 1) p.actionRefs.push(undefined);
  p.capacity = next;
}

function swapRemovePoolSlot(p: ActivePool, entity: EntityId, slot: number): void {
  const last = p.count - 1;
  if (slot !== last) {
    const moved = p.entityArr[last] ?? 0;
    p.entityArr[slot] = moved;
    p.startTickArr[slot] = p.startTickArr[last] ?? 0;
    p.durationArr[slot] = p.durationArr[last] ?? 0;
    p.enteredMaskArr[slot] = p.enteredMaskArr[last] ?? 0;
    p.exitedMaskArr[slot] = p.exitedMaskArr[last] ?? 0;
    p.genArr[slot] = p.genArr[last] ?? 0;
    p.actionRefs[slot] = p.actionRefs[last];
    p.slotByEntity.set(moved, slot);
  }
  p.entityArr[last] = 0;
  p.genArr[last] = 0;
  p.actionRefs[last] = undefined;
  p.slotByEntity.delete(entity);
  p.count -= 1;
}

export function detachPoolAction(p: ActivePool, dedup: HitDedupPool, hooks: WindowHooks, entity: EntityId, tick: SimTick): void {
  const slot = p.slotByEntity.get(entity);
  if (slot === undefined) return;
  const action = p.actionRefs[slot];
  const entered = p.enteredMaskArr[slot] ?? 0;
  const exited = p.exitedMaskArr[slot] ?? 0;
  swapRemovePoolSlot(p, entity, slot);
  dedup.clearEntity(entity);

  if (action === undefined) return;
  let pending = (entered & ~exited) >>> 0;
  for (let i = 0; i < action.windows.length && pending !== 0; i += 1) {
    const bit = (1 << i) >>> 0;
    if ((pending & bit) === 0) continue;
    pending = (pending & ~bit) >>> 0;
    const w = action.windows[i];
    if (w !== undefined) hooks.onExit(entity, action.id, w, i, tick);
  }
  // Only revoke action-level leases if onExit did NOT re-entrantly start a replacement action!
  if (!p.slotByEntity.has(entity)) {
    hooks.onActionEnd(entity, action, tick);
  }
}

function isSameGen(p: ActivePool, entity: EntityId, expectedGen: number): number | undefined {
  const slot = p.slotByEntity.get(entity);
  return slot !== undefined && p.genArr[slot] === expectedGen ? slot : undefined;
}

function maybeEnterWindow(
  p: ActivePool,
  dedup: HitDedupPool,
  hooks: WindowHooks,
  entity: EntityId,
  expectedGen: number,
  action: CompiledAction,
  w: NonNullable<CompiledAction["windows"][number]>,
  bit: number,
  i: number,
  local: number,
  tick: SimTick,
  slot: number,
): number | undefined {
  if (local < w.fromTick || ((p.enteredMaskArr[slot] ?? 0) & bit) !== 0) return slot;
  p.enteredMaskArr[slot] = ((p.enteredMaskArr[slot] ?? 0) | bit) >>> 0;
  dedup.clearWindow(entity, i);
  hooks.onEnter(entity, action.id, w, i, tick);
  return isSameGen(p, entity, expectedGen);
}

function stepSingleWindow(
  p: ActivePool,
  dedup: HitDedupPool,
  hooks: WindowHooks,
  entity: EntityId,
  expectedGen: number,
  action: CompiledAction,
  local: number,
  tick: SimTick,
  i: number,
): boolean {
  const w = action.windows[i];
  if (w === undefined) return true;
  const bit = (1 << i) >>> 0;
  let slot = isSameGen(p, entity, expectedGen);
  if (slot === undefined) return false;

  slot = maybeEnterWindow(p, dedup, hooks, entity, expectedGen, action, w, bit, i, local, tick, slot);
  if (slot === undefined) return false;

  const isOpen = ((p.enteredMaskArr[slot] ?? 0) & bit) !== 0 && ((p.exitedMaskArr[slot] ?? 0) & bit) === 0;
  if (!isOpen) return true;

  // For zero-length windows (fromTick === toTick), stay open during tick === toTick so systems can record hits & see grantTags, exiting at local > toTick!
  const exitThreshold = w.fromTick === w.toTick ? w.toTick + 1 : w.toTick;
  if (local < exitThreshold) {
    hooks.onActive(entity, action.id, w, i, tick);
    slot = isSameGen(p, entity, expectedGen);
    if (slot === undefined) return false;
  }
  if (local >= exitThreshold) {
    p.exitedMaskArr[slot] = ((p.exitedMaskArr[slot] ?? 0) | bit) >>> 0;
    dedup.clearWindow(entity, i);
    hooks.onExit(entity, action.id, w, i, tick);
    return isSameGen(p, entity, expectedGen) !== undefined;
  }
  return true;
}

function advanceEntityWindows(
  p: ActivePool,
  dedup: HitDedupPool,
  hooks: WindowHooks,
  entity: EntityId,
  expectedGen: number,
  action: CompiledAction,
  local: number,
  tick: SimTick,
): boolean {
  for (let i = 0; i < action.windows.length; i += 1) {
    if (!stepSingleWindow(p, dedup, hooks, entity, expectedGen, action, local, tick, i)) return false;
  }
  return true;
}

export function advanceActivePool(p: ActivePool, dedup: HitDedupPool, hooks: WindowHooks, tick: SimTick): void {
  const iterCount = p.count;
  if (iterCount === 0) return;
  for (let i = 0; i < iterCount; i += 1) {
    p.iterEntities[i] = p.entityArr[i] ?? 0;
    p.iterGens[i] = p.genArr[i] ?? 0;
  }
  for (let idx = 0; idx < iterCount; idx += 1) {
    const raw = p.iterEntities[idx] ?? 0;
    const expectedGen = p.iterGens[idx] ?? 0;
    const slot = isSameGen(p, entityId(raw), expectedGen);
    if (slot === undefined) continue;
    const action = p.actionRefs[slot];
    if (action === undefined) continue;
    const entity = entityId(raw);
    const local = tick - (p.startTickArr[slot] ?? 0);
    const duration = p.durationArr[slot] ?? 0;
    if (advanceEntityWindows(p, dedup, hooks, entity, expectedGen, action, local, tick) && local >= duration) {
      detachPoolAction(p, dedup, hooks, entity, tick);
    }
  }
}

export function hashActivePool(
  p: ActivePool,
  dedup: HitDedupPool,
  entityLoadouts: ReadonlyMap<number, CompiledLoadout>,
  h: number,
  worldEntities: Uint32Array,
  worldEntityCount: number,
  scratch: DataView,
): number {
  let acc = fnvMixU32(h, p.count);
  for (let i = 0; i < worldEntityCount; i += 1) {
    const id = worldEntities[i] ?? 0;
    const slot = p.slotByEntity.get(id);
    if (slot === undefined) {
      acc = fnvMixU32(acc, 0);
    } else {
      acc = fnvMixU32(acc, id);
      acc = fnvMixString(acc, p.actionRefs[slot]?.id ?? "");
      acc = fnvMixF64(acc, p.startTickArr[slot] ?? 0, scratch);
      acc = fnvMixU32(acc, p.durationArr[slot] ?? 0);
      acc = fnvMixU32(acc, p.enteredMaskArr[slot] ?? 0);
      acc = fnvMixU32(acc, p.exitedMaskArr[slot] ?? 0);
    }
    const loadout = entityLoadouts.get(id);
    acc = fnvMixU32(acc, loadout?.appliedPatchIds.length ?? 0);
    for (const pid of loadout?.appliedPatchIds ?? []) acc = fnvMixString(acc, pid);
  }
  return dedup.hashState(acc);
}
