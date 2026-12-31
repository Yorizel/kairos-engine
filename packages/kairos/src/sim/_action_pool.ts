// Internal SoA ActionRuntime active pool & per-window target emission limiter (strictly <= 5 params, zero cycle!).

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixU32 } from "../protocol/snapshot.ts";
import { hashActionDef, type ActionDef, type ActiveWindow, type CompiledProfile } from "./_action_patch.ts";
import { growF64, growU32 } from "./_storage.ts";

export interface WindowHooks {
  onActionStart(entity: EntityId, action: ActionDef, tick: SimTick): void;
  onActionEnd(entity: EntityId, action: ActionDef, tick: SimTick): void;
  onEnter(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onActive(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onExit(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
}

export interface TargetLimitPool {
  record(entity: EntityId, winIdx: number, target: EntityId, maxCount: number): boolean;
  clearWindow(entity: EntityId, winIdx: number): void;
  clearEntity(entity: EntityId): void;
  hashState(h: number): number;
}

export function makeTargetLimitPool(initialCap = 64): TargetLimitPool {
  let cap = Math.max(16, initialCap);
  let count = 0;
  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let winIdxArr: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let targets: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let counts: Uint32Array<ArrayBuffer> = new Uint32Array(cap);

  function swapRemove(i: number): void {
    const last = count - 1;
    if (i !== last) {
      entities[i] = entities[last] ?? 0;
      winIdxArr[i] = winIdxArr[last] ?? 0;
      targets[i] = targets[last] ?? 0;
      counts[i] = counts[last] ?? 0;
    }
    count -= 1;
  }

  return {
    record(entity, winIdx, target, maxCount): boolean {
      if (!Number.isInteger(maxCount) || maxCount <= 0) return false;
      for (let i = 0; i < count; i += 1) {
        if (entities[i] === entity && winIdxArr[i] === winIdx && targets[i] === target) {
          const cur = counts[i] ?? 0;
          if (cur >= maxCount) return false;
          counts[i] = cur + 1;
          return true;
        }
      }
      if (count >= cap) {
        cap *= 2;
        entities = growU32(entities, cap);
        winIdxArr = growU32(winIdxArr, cap);
        targets = growU32(targets, cap);
        counts = growU32(counts, cap);
      }
      entities[count] = entity;
      winIdxArr[count] = winIdx;
      targets[count] = target;
      counts[count] = 1;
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
        acc = fnvMixU32(acc, counts[i] ?? 0);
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
  readonly actionRefs: Array<ActionDef | undefined>;
  iterEntities: Uint32Array<ArrayBuffer>;
  iterGens: Uint32Array<ArrayBuffer>;
  readonly slotByEntity: Map<number, number>;
  readonly dedup: TargetLimitPool;
  readonly hooks: WindowHooks;
}

export function makeActivePool(cap: number, hooks: WindowHooks): ActivePool {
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
    actionRefs: new Array<ActionDef | undefined>(cap).fill(undefined),
    iterEntities: new Uint32Array(cap),
    iterGens: new Uint32Array(cap),
    slotByEntity: new Map<number, number>(),
    dedup: makeTargetLimitPool(cap),
    hooks,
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

function swapRemoveSlot(p: ActivePool, entity: EntityId, slot: number): void {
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

export function detachPoolAction(p: ActivePool, entity: EntityId, tick: SimTick): void {
  const slot = p.slotByEntity.get(entity);
  if (slot === undefined) return;
  const action = p.actionRefs[slot];
  const entered = p.enteredMaskArr[slot] ?? 0;
  const exited = p.exitedMaskArr[slot] ?? 0;
  swapRemoveSlot(p, entity, slot);
  p.dedup.clearEntity(entity);

  if (action === undefined) return;
  let pending = (entered & ~exited) >>> 0;
  for (let i = 0; i < action.windows.length && pending !== 0; i += 1) {
    const bit = (1 << i) >>> 0;
    if ((pending & bit) === 0) continue;
    pending = (pending & ~bit) >>> 0;
    const w = action.windows[i];
    if (w !== undefined) p.hooks.onExit(entity, action.id, w, i, tick);
  }
  if (!p.slotByEntity.has(entity)) p.hooks.onActionEnd(entity, action, tick);
}

function sameGenSlot(p: ActivePool, entity: EntityId, expectedGen: number): number | undefined {
  const slot = p.slotByEntity.get(entity);
  return slot !== undefined && p.genArr[slot] === expectedGen ? slot : undefined;
}

interface StepTarget {
  readonly entity: EntityId;
  readonly expectedGen: number;
  readonly action: ActionDef;
  readonly local: number;
  readonly tick: SimTick;
}

function hasBit(arr: Uint32Array, slot: number, bit: number): boolean {
  return ((arr[slot] ?? 0) & bit) !== 0;
}

function setBit(arr: Uint32Array, slot: number, bit: number): void {
  arr[slot] = ((arr[slot] ?? 0) | bit) >>> 0;
}

function stepWindow(p: ActivePool, t: StepTarget, i: number): boolean {
  const w = t.action.windows[i];
  if (w === undefined) return true;
  const bit = (1 << i) >>> 0;
  let slot = sameGenSlot(p, t.entity, t.expectedGen);
  if (slot === undefined) return false;

  if (t.local >= w.fromTick && !hasBit(p.enteredMaskArr, slot, bit)) {
    setBit(p.enteredMaskArr, slot, bit);
    p.dedup.clearWindow(t.entity, i);
    p.hooks.onEnter(t.entity, t.action.id, w, i, t.tick);
    slot = sameGenSlot(p, t.entity, t.expectedGen);
    if (slot === undefined) return false;
  }
  if (!hasBit(p.enteredMaskArr, slot, bit) || hasBit(p.exitedMaskArr, slot, bit)) return true;

  const exitAt = w.fromTick === w.toTick ? w.toTick + 1 : w.toTick;
  if (t.local < exitAt) {
    p.hooks.onActive(t.entity, t.action.id, w, i, t.tick);
    return sameGenSlot(p, t.entity, t.expectedGen) !== undefined;
  }
  setBit(p.exitedMaskArr, slot, bit);
  p.dedup.clearWindow(t.entity, i);
  p.hooks.onExit(t.entity, t.action.id, w, i, t.tick);
  return sameGenSlot(p, t.entity, t.expectedGen) !== undefined;
}

function advanceOneEntity(p: ActivePool, entity: EntityId, expectedGen: number, tick: SimTick): void {
  const slot = sameGenSlot(p, entity, expectedGen);
  if (slot === undefined) return;
  const action = p.actionRefs[slot];
  if (action === undefined) return;
  const local = tick - (p.startTickArr[slot] ?? 0);
  const duration = p.durationArr[slot] ?? 0;
  const target: StepTarget = { entity, expectedGen, action, local, tick };
  let alive = true;
  for (let i = 0; i < action.windows.length && alive; i += 1) alive = stepWindow(p, target, i);
  if (alive && local >= duration) detachPoolAction(p, entity, tick);
}

export function advanceActivePool(p: ActivePool, tick: SimTick): void {
  const iterCount = p.count;
  if (iterCount === 0) return;
  for (let i = 0; i < iterCount; i += 1) {
    p.iterEntities[i] = p.entityArr[i] ?? 0;
    p.iterGens[i] = p.genArr[i] ?? 0;
  }
  for (let idx = 0; idx < iterCount; idx += 1) {
    advanceOneEntity(p, entityId(p.iterEntities[idx] ?? 0), p.iterGens[idx] ?? 0, tick);
  }
}

function hashEntitySlot(p: ActivePool, id: number, h: number, scratch: DataView): number {
  const slot = p.slotByEntity.get(id);
  if (slot === undefined) return fnvMixU32(h, 0);
  const action = p.actionRefs[slot];
  let acc = fnvMixU32(h, id);
  acc = action === undefined ? fnvMixU32(acc, 0) : hashActionDef(acc, action, scratch);
  acc = fnvMixF64(acc, p.startTickArr[slot] ?? 0, scratch);
  acc = fnvMixU32(acc, p.durationArr[slot] ?? 0);
  acc = fnvMixU32(acc, p.enteredMaskArr[slot] ?? 0);
  return fnvMixU32(acc, p.exitedMaskArr[slot] ?? 0);
}

export function hashActivePool(
  p: ActivePool,
  profiles: ReadonlyMap<number, CompiledProfile>,
  worldEntities: Uint32Array,
  h: number,
  scratch: DataView,
): number {
  let acc = fnvMixU32(h, p.count);
  for (let i = 0; i < worldEntities.length; i += 1) {
    const id = worldEntities[i] ?? 0;
    if (id === 0) break;
    acc = hashEntitySlot(p, id, acc, scratch);
    const profile = profiles.get(id);
    acc = fnvMixU32(acc, profile === undefined ? 0 : profile.contentHash);
  }
  return p.dedup.hashState(acc);
}
