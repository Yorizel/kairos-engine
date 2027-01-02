// Internal SoA ActionRuntime active pool & per-entity intrusive TargetLimitPool (strictly <= 5 params, zero cycle!).

import { entityId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedActionsState, SavedActiveAction, SavedDedupEntry } from "../protocol/state.ts";
import { assertCompiledProfile, hashActionDef, type ActionDef, type ActiveWindow, type CompiledProfile } from "./_action_patch.ts";
import { growF64, growI32, growU32 } from "./_storage.ts";

export interface WindowHooks {
  onActionStart(entity: EntityId, action: ActionDef, tick: SimTick): void;
  onActionEnd(entity: EntityId, action: ActionDef, tick: SimTick): void;
  onEnter(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onActive(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
  onExit(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number, tick: SimTick): void;
}

interface TargetLimitPool {
  record(entity: EntityId, winIdx: number, target: EntityId, maxCount: number): boolean;
  clearWindow(entity: EntityId, winIdx: number): void;
  clearEntity(entity: EntityId): void;
  save(): ReadonlyArray<SavedDedupEntry>;
  load(entries: ReadonlyArray<SavedDedupEntry>): void;
  hashState(h: number): number;
}

function makeTargetLimitPool(initialCap = 64): TargetLimitPool {
  const cap = Math.max(16, initialCap);
  const st = {
    cap,
    allocated: 0,
    freeHead: -1,
    entities: new Uint32Array(cap),
    winIdxArr: new Uint32Array(cap),
    targets: new Uint32Array(cap),
    counts: new Uint32Array(cap),
    nextIdx: new Int32Array(cap),
  };
  const headByEntity = new Map<number, number>();

  function allocNode(): number {
    if (st.freeHead !== -1) {
      const idx = st.freeHead;
      st.freeHead = st.nextIdx[idx] ?? -1;
      return idx;
    }
    if (st.allocated >= st.cap) {
      st.cap *= 2;
      st.entities = growU32(st.entities, st.cap);
      st.winIdxArr = growU32(st.winIdxArr, st.cap);
      st.targets = growU32(st.targets, st.cap);
      st.counts = growU32(st.counts, st.cap);
      st.nextIdx = growI32(st.nextIdx, st.cap);
    }
    const idx = st.allocated;
    st.allocated += 1;
    return idx;
  }

  function freeNode(idx: number): void {
    st.entities[idx] = 0;
    st.nextIdx[idx] = st.freeHead;
    st.freeHead = idx;
  }

  return {
    record(entity, winIdx, target, maxCount): boolean {
      if (!Number.isInteger(maxCount) || maxCount <= 0) return false;
      const head = headByEntity.get(entity);
      for (let cur = head ?? -1; cur !== -1; cur = st.nextIdx[cur] ?? -1) {
        if (st.winIdxArr[cur] !== winIdx || st.targets[cur] !== target) continue;
        const curCount = st.counts[cur] ?? 0;
        if (curCount >= maxCount) return false;
        st.counts[cur] = curCount + 1;
        return true;
      }
      const idx = allocNode();
      st.entities[idx] = entity;
      st.winIdxArr[idx] = winIdx;
      st.targets[idx] = target;
      st.counts[idx] = 1;
      st.nextIdx[idx] = head ?? -1;
      headByEntity.set(entity, idx);
      return true;
    },
    clearWindow(entity, winIdx): void {
      for (let cur = headByEntity.get(entity) ?? -1, prev = -1, nxt = -1; cur !== -1; cur = nxt) {
        nxt = st.nextIdx[cur] ?? -1;
        if (st.winIdxArr[cur] !== winIdx) {
          prev = cur;
          continue;
        }
        if (prev !== -1) st.nextIdx[prev] = nxt;
        else if (nxt === -1) headByEntity.delete(entity);
        else headByEntity.set(entity, nxt);
        freeNode(cur);
      }
    },
    clearEntity(entity): void {
      const head = headByEntity.get(entity);
      if (head === undefined) return;
      headByEntity.delete(entity);
      for (let cur = head, nxt = -1; cur !== -1; cur = nxt) {
        nxt = st.nextIdx[cur] ?? -1;
        freeNode(cur);
      }
    },
    save(): ReadonlyArray<SavedDedupEntry> {
      const out: SavedDedupEntry[] = [];
      for (const head of headByEntity.values()) {
        for (let cur = head; cur !== -1; cur = st.nextIdx[cur] ?? -1) {
          out.push({ entity: st.entities[cur] ?? 0, winIdx: st.winIdxArr[cur] ?? 0, target: st.targets[cur] ?? 0, count: st.counts[cur] ?? 0 });
        }
      }
      return out;
    },
    load(entries): void {
      st.allocated = 0;
      st.freeHead = -1;
      headByEntity.clear();
      for (const e of entries) {
        const idx = allocNode();
        st.entities[idx] = e.entity;
        st.winIdxArr[idx] = e.winIdx;
        st.targets[idx] = e.target;
        st.counts[idx] = e.count;
        const head = headByEntity.get(e.entity);
        st.nextIdx[idx] = head === undefined ? -1 : head;
        headByEntity.set(e.entity, idx);
      }
    },
    hashState(h: number): number {
      for (let i = 0, sum = 0, live = 0; ; i += 1) {
        if (i === st.allocated) return fnvMixU32(fnvMixU32(h, live), sum);
        const raw = st.entities[i] ?? 0;
        if (raw === 0) continue;
        live += 1;
        const item = fnvMixU32(fnvMixU32(fnvMixU32(FNV_OFFSET_BASIS, raw), st.winIdxArr[i] ?? 0), st.targets[i] ?? 0);
        sum = mixUnordered(sum, fnvMixU32(item, st.counts[i] ?? 0));
      }
    },
  };
}

export interface ActivePool {
  capacity: number;
  count: number;
  nextGen: number;
  lastAdvancedTick: number;
  /** Entity whose action is closing its windows, or 0. */
  closing: number;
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
    lastAdvancedTick: -1,
    closing: 0,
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
  const open = entered & ~exited;
  const outer = p.closing;
  p.closing = entity;
  try {
    for (let i = 0; i < action.windows.length; i += 1) {
      const w = action.windows[i];
      if (w !== undefined && (open & (1 << i)) !== 0) p.hooks.onExit(entity, action.id, w, i, tick);
    }
  } finally {
    p.closing = outer;
  }
  p.hooks.onActionEnd(entity, action, tick);
}

function sameGenSlot(p: ActivePool, entity: EntityId, expectedGen: number): number | undefined {
  const slot = p.slotByEntity.get(entity);
  return slot !== undefined && p.genArr[slot] === expectedGen ? slot : undefined;
}

function hasBit(arr: Uint32Array, slot: number, bit: number): boolean {
  return ((arr[slot] ?? 0) & bit) !== 0;
}

function setBit(arr: Uint32Array, slot: number, bit: number): void {
  arr[slot] = ((arr[slot] ?? 0) | bit) >>> 0;
}

function shellPass(entities: Uint32Array, gens: Uint32Array, count: number, gap: number): void {
  for (let i = gap; i < count; i += 1) {
    const e = entities[i] ?? 0;
    const g = gens[i] ?? 0;
    for (let j = i; ; j -= gap) {
      const prev = j >= gap ? (entities[j - gap] ?? 0) : 0;
      if (prev <= e) {
        entities[j] = e;
        gens[j] = g;
        break;
      }
      entities[j] = prev;
      gens[j] = gens[j - gap] ?? 0;
    }
  }
}

const shellGap = (count: number, gap = 1): number => (gap * 3 + 1 < count ? shellGap(count, gap * 3 + 1) : gap);

function sortIterPairs(entities: Uint32Array, gens: Uint32Array, count: number): void {
  for (let gap = shellGap(count); gap > 0; gap = Math.floor(gap / 3)) shellPass(entities, gens, count, gap);
}

function stepWindow(p: ActivePool, entity: EntityId, expectedGen: number, tick: SimTick, i: number): boolean {
  const entrySlot = sameGenSlot(p, entity, expectedGen);
  if (entrySlot === undefined) return false;
  const action = p.actionRefs[entrySlot];
  const w = action?.windows[i];
  if (action === undefined || w === undefined) return true;
  const local = tick - (p.startTickArr[entrySlot] ?? 0);
  const bit = (1 << i) >>> 0;

  if (local >= w.fromTick && !hasBit(p.enteredMaskArr, entrySlot, bit)) {
    setBit(p.enteredMaskArr, entrySlot, bit);
    p.dedup.clearWindow(entity, i);
    p.hooks.onEnter(entity, action.id, w, i, tick);
  }
  // onEnter may have cancelled, restarted or moved the action.
  const slot = sameGenSlot(p, entity, expectedGen);
  if (slot === undefined) return false;
  if (!hasBit(p.enteredMaskArr, slot, bit) || hasBit(p.exitedMaskArr, slot, bit)) return true;

  const exitAt = w.fromTick === w.toTick ? w.toTick + 1 : w.toTick;
  if (local < exitAt) {
    p.hooks.onActive(entity, action.id, w, i, tick);
    return sameGenSlot(p, entity, expectedGen) !== undefined;
  }
  setBit(p.exitedMaskArr, slot, bit);
  p.dedup.clearWindow(entity, i);
  p.hooks.onExit(entity, action.id, w, i, tick);
  return sameGenSlot(p, entity, expectedGen) !== undefined;
}

function advanceOneEntity(p: ActivePool, entity: EntityId, expectedGen: number, tick: SimTick): void {
  const slot = sameGenSlot(p, entity, expectedGen);
  if (slot === undefined) return;
  const action = p.actionRefs[slot];
  if (action === undefined) return;
  const local = tick - (p.startTickArr[slot] ?? 0);
  if (local < 0) return;
  const duration = p.durationArr[slot] ?? 0;
  for (let i = 0; i < action.windows.length; i += 1) {
    if (!stepWindow(p, entity, expectedGen, tick, i)) return;
  }
  if (local >= duration) detachPoolAction(p, entity, tick);
}

// Snapshots the actions to step first: hooks may start, cancel or swap slots while they run.
function stepActions(p: ActivePool, tick: SimTick, expiredOnly: boolean): void {
  const iter = { count: 0 };
  for (let i = 0; i < p.count; i += 1) {
    if (expiredOnly && tick - (p.startTickArr[i] ?? 0) < (p.durationArr[i] ?? 0)) continue;
    p.iterEntities[iter.count] = p.entityArr[i] ?? 0;
    p.iterGens[iter.count] = p.genArr[i] ?? 0;
    iter.count += 1;
  }
  sortIterPairs(p.iterEntities, p.iterGens, iter.count);
  for (let i = 0; i < iter.count; i += 1) {
    advanceOneEntity(p, entityId(p.iterEntities[i] ?? 0), p.iterGens[i] ?? 0, tick);
  }
}

export function expireActivePool(p: ActivePool, tick: SimTick): void {
  stepActions(p, tick, true);
}

export function advanceActivePool(p: ActivePool, tick: SimTick): void {
  p.lastAdvancedTick = tick;
  stepActions(p, tick, false);
}

function hashEntitySlot(p: ActivePool, id: number, h: number, scratch: DataView): number {
  const slot = p.slotByEntity.get(id);
  if (slot === undefined) return fnvMixU32(h, 0);
  const action = p.actionRefs[slot];
  const base = fnvMixU32(h, id);
  const def = action === undefined ? fnvMixU32(base, 0) : hashActionDef(base, action, scratch);
  const timing = fnvMixU32(fnvMixF64(def, p.startTickArr[slot] ?? 0, scratch), p.durationArr[slot] ?? 0);
  return fnvMixU32(fnvMixU32(timing, p.enteredMaskArr[slot] ?? 0), p.exitedMaskArr[slot] ?? 0);
}

export function saveActivePool(
  p: ActivePool,
  profiles: ReadonlyMap<number, CompiledProfile>,
  scratch: DataView,
): SavedActionsState {
  const active: SavedActiveAction[] = [];
  for (let i = 0; i < p.count; i += 1) {
    const action = p.actionRefs[i];
    if (action === undefined) continue;
    active.push({
      entity: p.entityArr[i] ?? 0,
      actionId: action.id,
      actionHash: hashActionDef(FNV_OFFSET_BASIS, action, scratch),
      startTick: p.startTickArr[i] ?? 0,
      enteredMask: p.enteredMaskArr[i] ?? 0,
      exitedMask: p.exitedMaskArr[i] ?? 0,
      gen: p.genArr[i] ?? 1,
    });
  }
  const savedProfiles: Array<readonly [number, number]> = [];
  for (const [ent, prof] of profiles) savedProfiles.push([ent, prof.contentHash]);
  return {
    nextGen: p.nextGen,
    lastAdvancedTick: p.lastAdvancedTick,
    active,
    dedup: p.dedup.save(),
    profiles: savedProfiles,
  };
}

export function loadActivePool(
  p: ActivePool,
  profiles: Map<number, CompiledProfile>,
  saved: SavedActionsState,
  resolveProfile: (contentHash: number) => CompiledProfile | undefined,
  resolveAction: (actionId: string, actionHash: number) => ActionDef | undefined,
): void {
  profiles.clear();
  for (const [ent, ch] of saved.profiles) {
    const prof = resolveProfile(ch);
    if (prof === undefined) throw new RangeError(`Cannot restore unregistered CompiledProfile (hash ${String(ch)})`);
    assertCompiledProfile(prof);
    profiles.set(ent, prof);
  }
  p.count = 0;
  p.closing = 0;
  p.slotByEntity.clear();
  p.nextGen = saved.nextGen;
  p.lastAdvancedTick = saved.lastAdvancedTick;
  for (const item of saved.active) {
    const action = resolveAction(item.actionId, item.actionHash);
    if (action === undefined) {
      throw new RangeError(`Cannot restore unregistered active action "${item.actionId}" (hash ${String(item.actionHash)})`);
    }
    if (p.count >= p.capacity) growActivePool(p);
    const slot = p.count;
    p.entityArr[slot] = item.entity;
    p.startTickArr[slot] = item.startTick;
    p.durationArr[slot] = action.duration;
    p.enteredMaskArr[slot] = item.enteredMask;
    p.exitedMaskArr[slot] = item.exitedMask;
    p.genArr[slot] = item.gen;
    p.actionRefs[slot] = action;
    p.slotByEntity.set(item.entity, slot);
    p.count += 1;
  }
  p.dedup.load(saved.dedup);
}

export function hashActivePool(
  p: ActivePool,
  profiles: ReadonlyMap<number, CompiledProfile>,
  worldEntities: Uint32Array,
  h: number,
  scratch: DataView,
): number {
  for (let i = 0, acc = fnvMixF64(fnvMixU32(h, p.count), p.lastAdvancedTick, scratch); ; i += 1) {
    if (i === worldEntities.length) return p.dedup.hashState(acc);
    const id = worldEntities[i] ?? 0;
    acc = fnvMixU32(hashEntitySlot(p, id, acc, scratch), profiles.get(id)?.contentHash ?? 0);
  }
}
