// Internal unified ECS store: dense entities, 64-component presence bitmasks (2 x u32, zero heap alloc),
// arena/owned query views + stale-view guard, direct Transform refs, typed FieldHandle columns, lazy memoized StateHash.

import { entityId, type EntityId, type SimTick, type StateHash } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { SavedEcsState } from "../protocol/state.ts";
import {
  FNV_OFFSET_BASIS,
  fnvMixU32,
  hashSnapshotColumns,
  readonlyNumericView,
  type ColumnHashEntry,
  type ReadonlyNumericView,
  type ReadonlySnapshot,
} from "../protocol/snapshot.ts";
import {
  allocateTypedArray,
  clearSlot,
  copySlot,
  growNumericArray,
  growU32,
  LiveReadColumn,
  LiveWriteColumn,
  type LiveColumnBacking,
} from "./_storage.ts";
import type { TagLeasePool, TimedTagPool, WindowEventBuffer } from "./_window_leases.ts";
import type { ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import {
  denseSlot,
  Transform,
  type AnyComponentDef,
  type DenseSlot,
  type FieldHandle,
  type ReadonlyNumericColumn,
  type WriteNumericColumn,
} from "./columns.ts";
import type { EventStore } from "./events.ts";
import type { IntentScheduler } from "./intents.ts";
import type { CommandQueue } from "./prefab.ts";
import type { SpatialIndex, SpatialTransform } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type { EntityQuerySpec, EntityQueryView, TickIntentView } from "./system.ts";
import type { RefTagSet } from "./tags.ts";

export interface ColumnEntry {
  readonly maskLo: number;
  readonly maskHi: number;
  readonly backing: LiveColumnBacking;
  readonly readView: ReadonlyNumericColumn;
  readonly writeView: WriteNumericColumn;
}

export const MAX_ECS_COMPONENTS = 64;

export interface EcsStore {
  capacity: number;
  count: number;
  nextEntity: number;
  stepping: boolean;
  poisoned: boolean;
  entities: Uint32Array<ArrayBuffer>;
  presenceLo: Uint32Array<ArrayBuffer>;
  presenceHi: Uint32Array<ArrayBuffer>;
  queryArena: Uint32Array<ArrayBuffer>;
  queryTop: number;
  queryEpoch: number;
  readonly transform: SpatialTransform;
  readonly slotByEntity: Map<number, number>;
  readonly compBitByName: Map<string, number>;
  readonly compDefByName: Map<string, AnyComponentDef>;
  readonly columnsByKey: Map<string, ColumnEntry>;
  readonly allColumns: ColumnEntry[];
  readonly statScratch: Array<Float64Array<ArrayBuffer> | undefined>;
  readonly hashScratch: DataView;
}

class GuardedQueryView implements EntityQueryView {
  private readonly store: EcsStore;
  private readonly slots: Uint32Array<ArrayBuffer>;
  private readonly start: number;
  private readonly len: number;
  private readonly expectedEpoch: number;

  constructor(store: EcsStore, slots: Uint32Array<ArrayBuffer>, start: number, len: number) {
    this.store = store;
    this.slots = slots;
    this.start = start;
    this.len = len;
    this.expectedEpoch = store.queryEpoch;
  }

  get count(): number {
    if (this.store.queryEpoch !== this.expectedEpoch) {
      throw new RangeError("Stale EntityQueryView accessed after world.step() or despawn()");
    }
    return this.len;
  }

  private slotIndexAt(index: number): number {
    if ((index >>> 0) !== index || index >= this.count) {
      throw new RangeError(`EntityQueryView index out of bounds: ${String(index)}`);
    }
    return this.slots[this.start + index] ?? 0;
  }

  slotAt(index: number): DenseSlot {
    return denseSlot(this.slotIndexAt(index));
  }

  entityAt(index: number): EntityId {
    return entityId(this.store.entities[this.slotIndexAt(index)] ?? 0);
  }
}

export function resetEcsQueryArena(s: EcsStore): void {
  s.queryTop = 0;
  s.queryEpoch = (s.queryEpoch + 1) >>> 0;
}

function requireF64Backing(s: EcsStore, field: FieldHandle): Float64Array<ArrayBuffer> {
  const data = s.columnsByKey.get(field.key)?.backing.data;
  if (!(data instanceof Float64Array)) {
    throw new RangeError(`Expected Float64Array backing for "${field.key}"`);
  }
  return data;
}

function refreshTransformRefs(s: EcsStore): void {
  s.transform.x = requireF64Backing(s, Transform.fields.x);
  s.transform.y = requireF64Backing(s, Transform.fields.y);
  s.transform.z = requireF64Backing(s, Transform.fields.z);
  s.transform.yaw = requireF64Backing(s, Transform.fields.yaw);
}

export function makeEcsStore(capacity: number): EcsStore {
  const emptyF64 = new Float64Array(0);
  const store: EcsStore = {
    capacity,
    count: 0,
    nextEntity: 1,
    stepping: false,
    poisoned: false,
    entities: new Uint32Array(capacity),
    presenceLo: new Uint32Array(capacity),
    presenceHi: new Uint32Array(capacity),
    queryArena: new Uint32Array(Math.max(256, capacity * 4)),
    queryTop: 0,
    queryEpoch: 0,
    transform: { x: emptyF64, y: emptyF64, z: emptyF64, yaw: emptyF64 },
    slotByEntity: new Map<number, number>(),
    compBitByName: new Map<string, number>(),
    compDefByName: new Map<string, AnyComponentDef>(),
    columnsByKey: new Map<string, ColumnEntry>(),
    allColumns: [],
    statScratch: [],
    hashScratch: new DataView(new ArrayBuffer(8)),
  };
  registerEcsComponent(store, Transform);
  refreshTransformRefs(store);
  return store;
}

export function registerEcsComponent(s: EcsStore, def: AnyComponentDef): void {
  const existing = s.compDefByName.get(def.name);
  if (existing !== undefined) {
    if (existing === def) return;
    throw new RangeError(`Duplicate component "${def.name}"`);
  }
  const bit = s.compBitByName.size;
  if (bit >= MAX_ECS_COMPONENTS) throw new RangeError(`ECS supports up to ${String(MAX_ECS_COMPONENTS)} components per World`);
  const maskLo = bit < 32 ? (1 << bit) >>> 0 : 0;
  const maskHi = bit >= 32 ? (1 << (bit - 32)) >>> 0 : 0;
  s.compBitByName.set(def.name, bit);
  s.compDefByName.set(def.name, def);
  for (const field of def.fieldList) {
    if (s.columnsByKey.has(field.key)) throw new RangeError(`Duplicate field "${field.key}"`);
    const backing: LiveColumnBacking = { field, data: allocateTypedArray(field.kind, s.capacity) };
    const entry: ColumnEntry = {
      maskLo,
      maskHi,
      backing,
      readView: new LiveReadColumn(backing, s),
      writeView: new LiveWriteColumn(backing, s),
    };
    s.columnsByKey.set(field.key, entry);
    s.allColumns.push(entry);
  }
}

function componentBitIndex(s: EcsStore, def: AnyComponentDef): number {
  const registered = s.compDefByName.get(def.name);
  const bit = s.compBitByName.get(def.name);
  if (bit === undefined || registered !== def) throw new RangeError(`Unregistered component "${def.name}"`);
  return bit;
}

function growEcsStoreTo(s: EcsStore, minCap: number): void {
  if (minCap <= s.capacity) return;
  const target = { cap: s.capacity };
  while (target.cap < minCap) target.cap *= 2;
  s.entities = growU32(s.entities, target.cap);
  s.presenceLo = growU32(s.presenceLo, target.cap);
  s.presenceHi = growU32(s.presenceHi, target.cap);
  for (const entry of s.allColumns) {
    entry.backing.data = growNumericArray(entry.backing.data, target.cap);
  }
  s.capacity = target.cap;
  refreshTransformRefs(s);
}

export function saveEcsStore(s: EcsStore): SavedEcsState {
  const columns: Record<string, number[]> = {};
  for (const entry of s.allColumns) {
    const data = entry.backing.data;
    let nonZero = false;
    for (let i = 0; i < s.count; i += 1) {
      if ((data[i] ?? 0) !== 0) { nonZero = true; break; }
    }
    if (nonZero) columns[entry.backing.field.key] = Array.from(data.subarray(0, s.count));
  }
  return {
    nextEntity: s.nextEntity,
    entities: Array.from(s.entities.subarray(0, s.count)),
    presenceLo: Array.from(s.presenceLo.subarray(0, s.count)),
    presenceHi: Array.from(s.presenceHi.subarray(0, s.count)),
    columns,
  };
}

function validateSavedEcs(s: EcsStore, saved: SavedEcsState): void {
  const n = saved.entities.length;
  if (saved.presenceLo.length !== n || saved.presenceHi.length !== n) {
    throw new RangeError("Corrupt SavedEcsState presence lengths");
  }
  for (const [key, vals] of Object.entries(saved.columns)) {
    if (!s.columnsByKey.has(key)) throw new RangeError(`Unknown ECS column "${key}" in WorldState`);
    if (vals.length !== n) throw new RangeError(`Mismatched ECS column "${key}" length in WorldState`);
  }
}

export function loadEcsStore(s: EcsStore, saved: SavedEcsState): void {
  validateSavedEcs(s, saved);
  const n = saved.entities.length;
  growEcsStoreTo(s, n);
  const oldCount = s.count;
  s.slotByEntity.clear();
  for (let i = 0; i < n; i += 1) {
    const ent = saved.entities[i] ?? 0;
    s.entities[i] = ent;
    s.presenceLo[i] = saved.presenceLo[i] ?? 0;
    s.presenceHi[i] = saved.presenceHi[i] ?? 0;
    s.slotByEntity.set(ent, i);
  }
  for (const entry of s.allColumns) {
    const vals = saved.columns[entry.backing.field.key];
    const clearEnd = Math.max(n, oldCount);
    if (vals === undefined) {
      for (let i = 0; i < clearEnd; i += 1) clearSlot(entry.backing.data, denseSlot(i));
      continue;
    }
    for (let i = 0; i < n; i += 1) entry.backing.data[i] = vals[i] ?? 0;
    for (let i = n; i < oldCount; i += 1) clearSlot(entry.backing.data, denseSlot(i));
  }
  for (let i = n; i < oldCount; i += 1) { s.entities[i] = 0; s.presenceLo[i] = 0; s.presenceHi[i] = 0; }
  s.count = n;
  s.nextEntity = saved.nextEntity;
  s.queryTop = 0;
  s.queryEpoch = (s.queryEpoch + 1) >>> 0;
  refreshTransformRefs(s);
}

export function spawnEcsEntity(s: EcsStore, stats: StatStore, withTransform = true): EntityId {
  if (s.count >= s.capacity) growEcsStoreTo(s, s.capacity * 2);
  const id = entityId(s.nextEntity);
  s.nextEntity += 1;
  const slot = s.count;
  s.entities[slot] = id;
  s.presenceLo[slot] = withTransform ? 1 : 0;
  s.presenceHi[slot] = 0;
  s.slotByEntity.set(id, slot);
  s.count += 1;
  if (stats.graph.names.length > 0) stats.ensure(id);
  return id;
}

export function attachEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): void {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot attach "${def.name}" to dead entity ${String(entity)}`);
  const bit = componentBitIndex(s, def);
  const arr = bit < 32 ? s.presenceLo : s.presenceHi;
  const mask = (1 << (bit & 31)) >>> 0;
  const cur = arr[slot] ?? 0;
  if (((cur & mask) >>> 0) !== 0) return;
  arr[slot] = (cur | mask) >>> 0;
  const ds = denseSlot(slot);
  for (const field of def.fieldList) {
    const entry = s.columnsByKey.get(field.key);
    if (entry !== undefined) clearSlot(entry.backing.data, ds);
  }
}

export function detachEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): void {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot detach "${def.name}" from dead entity ${String(entity)}`);
  const bit = componentBitIndex(s, def);
  const arr = bit < 32 ? s.presenceLo : s.presenceHi;
  const mask = (1 << (bit & 31)) >>> 0;
  arr[slot] = ((arr[slot] ?? 0) & ~mask) >>> 0;
  const ds = denseSlot(slot);
  for (const field of def.fieldList) {
    const entry = s.columnsByKey.get(field.key);
    if (entry !== undefined) clearSlot(entry.backing.data, ds);
  }
}

export function hasEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): boolean {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) return false;
  const bit = componentBitIndex(s, def);
  const arr = bit < 32 ? s.presenceLo : s.presenceHi;
  return (((arr[slot] ?? 0) & ((1 << (bit & 31)) >>> 0)) >>> 0) !== 0;
}

function reserveQuerySlots(s: EcsStore): Uint32Array<ArrayBuffer> {
  const needed = s.queryTop + s.count;
  if (needed > s.queryArena.length) s.queryArena = growU32(s.queryArena, Math.max(needed, s.queryArena.length * 2));
  return s.queryArena;
}

function componentMasks(s: EcsStore, defs: ReadonlyArray<AnyComponentDef>): { readonly lo: number; readonly hi: number } {
  const acc = { lo: 0, hi: 0 };
  for (const def of defs) {
    const bit = componentBitIndex(s, def);
    if (bit < 32) acc.lo = (acc.lo | (1 << bit)) >>> 0;
    else acc.hi = (acc.hi | (1 << (bit - 32))) >>> 0;
  }
  return acc;
}

export function runEcsQuery(s: EcsStore, spec: EntityQuerySpec): EntityQueryView {
  const allM = componentMasks(s, spec.all);
  const noneM = spec.none === undefined ? { lo: 0, hi: 0 } : componentMasks(s, spec.none);
  const slots = s.stepping ? reserveQuerySlots(s) : new Uint32Array(s.count);
  const start = s.stepping ? s.queryTop : 0;
  const { presenceLo, presenceHi, count } = s;
  const found = { count: 0 };
  for (let slot = 0; slot < count; slot += 1) {
    const lo = presenceLo[slot] ?? 0;
    const hi = presenceHi[slot] ?? 0;
    if (((lo & allM.lo) >>> 0) !== allM.lo || ((hi & allM.hi) >>> 0) !== allM.hi) continue;
    if ((lo & noneM.lo) !== 0 || (hi & noneM.hi) !== 0) continue;
    slots[start + found.count] = slot;
    found.count += 1;
  }
  if (s.stepping) s.queryTop = start + found.count;
  return new GuardedQueryView(s, slots, start, found.count);
}

export function findEcsSingleton(s: EcsStore, def: AnyComponentDef): DenseSlot {
  const bit = componentBitIndex(s, def);
  const arr = bit < 32 ? s.presenceLo : s.presenceHi;
  const mask = (1 << (bit & 31)) >>> 0;
  const found = { slot: -1 };
  for (let slot = 0; slot < s.count; slot += 1) {
    if (((arr[slot] ?? 0) & mask) === 0) continue;
    if (found.slot !== -1) throw new RangeError(`Expected singleton component "${def.name}", found multiple entities`);
    found.slot = slot;
  }
  if (found.slot === -1) throw new RangeError(`Expected singleton component "${def.name}", found none`);
  return denseSlot(found.slot);
}

export function swapRemoveEcsEntity(s: EcsStore, entity: EntityId, slot: number): void {
  const last = s.count - 1;
  if (slot !== last) {
    const moved = s.entities[last] ?? 0;
    s.entities[slot] = moved;
    s.presenceLo[slot] = s.presenceLo[last] ?? 0;
    s.presenceHi[slot] = s.presenceHi[last] ?? 0;
    s.slotByEntity.set(moved, slot);
    const fromSlot = denseSlot(last);
    const toSlot = denseSlot(slot);
    for (const entry of s.allColumns) copySlot(entry.backing.data, fromSlot, toSlot);
  }
  s.entities[last] = 0;
  s.presenceLo[last] = 0;
  s.presenceHi[last] = 0;
  const clearTarget = denseSlot(last);
  for (const entry of s.allColumns) clearSlot(entry.backing.data, clearTarget);
  s.slotByEntity.delete(entity);
  s.count -= 1;
  s.queryEpoch = (s.queryEpoch + 1) >>> 0;
}

export function requireColumnEntry(s: EcsStore, field: FieldHandle): ColumnEntry {
  const entry = s.columnsByKey.get(field.key);
  if (entry === undefined) throw new RangeError(`Unknown field "${field.key}"`);
  return entry;
}

export interface SnapshotInputs {
  readonly store: EcsStore;
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tags: RefTagSet;
  readonly leasePool: TagLeasePool;
  readonly timedTags: TimedTagPool;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly commands: CommandQueue;
  readonly windowEvents: WindowEventBuffer;
  readonly events: EventStore;
  readonly extraHash: (h: number) => number;
}

function computeEcsStateHash(
  inp: SnapshotInputs,
  tick: SimTick,
  entityCount: number,
  hashCols: ReadonlyArray<ColumnHashEntry>,
): StateHash {
  const s = inp.store;
  const acc = { h: fnvMixU32(FNV_OFFSET_BASIS, s.nextEntity) };
  for (let slot = 0; slot < entityCount; slot += 1) {
    acc.h = fnvMixU32(fnvMixU32(acc.h, s.presenceLo[slot] ?? 0), s.presenceHi[slot] ?? 0);
  }
  acc.h = inp.clock.hashState(acc.h, s.hashScratch);
  acc.h = inp.spatial.hashState(acc.h);
  acc.h = inp.tags.hashState(acc.h, s.entities, entityCount);
  acc.h = inp.leasePool.hashState(acc.h, inp.tags);
  acc.h = inp.timedTags.hashState(acc.h, inp.tags);
  acc.h = inp.stats.hashState(acc.h, s.entities, entityCount, s.hashScratch);
  acc.h = inp.actions.hashState(acc.h, s.entities.subarray(0, entityCount), s.hashScratch);
  acc.h = inp.intents.hashState(acc.h, s.hashScratch);
  acc.h = inp.commands.hashState(acc.h, s.hashScratch);
  acc.h = inp.windowEvents.hashState(acc.h);
  acc.h = inp.events.hashState(acc.h, s.hashScratch);
  acc.h = inp.extraHash(acc.h);
  return hashSnapshotColumns(tick, entityCount, s.entities, hashCols, acc.h);
}

export function computeWorldStateHash(inp: SnapshotInputs): StateHash {
  const s = inp.store;
  const entityCount = s.count;
  const hashCols: ColumnHashEntry[] = [];
  for (const entry of s.allColumns) {
    hashCols.push({ name: entry.backing.field.key, data: entry.backing.data, length: entityCount });
  }
  const statNames = inp.stats.graph.names;
  for (let idx = 0; idx < statNames.length; idx += 1) {
    const statName = statNames[idx];
    if (statName === undefined) continue;
    const reusable = s.statScratch[idx];
    const data = reusable !== undefined && reusable.length >= entityCount ? reusable : new Float64Array(Math.max(s.capacity, entityCount));
    s.statScratch[idx] = data;
    for (let slot = 0; slot < entityCount; slot += 1) {
      const id = s.entities[slot] ?? 0;
      data[slot] = id === 0 ? 0 : inp.stats.getByIndex(entityId(id), idx);
    }
    hashCols.push({ name: `stat.${statName}`, data, length: entityCount });
  }
  return computeEcsStateHash(inp, inp.clock.tick, entityCount, hashCols);
}

export function buildEcsSnapshot(inp: SnapshotInputs): ReadonlySnapshot {
  const s = inp.store;
  const snapshotEpoch = s.queryEpoch;
  const snapshotTick = inp.clock.tick;
  const snapshotNextEntity = s.nextEntity;
  const entityCount = s.count;
  const views: Record<string, ReadonlyNumericView> = {};
  const hashCols: ColumnHashEntry[] = [];
  const entityView = readonlyNumericView(s.entities, entityCount);

  for (const entry of s.allColumns) {
    const name = entry.backing.field.key;
    views[name] = readonlyNumericView(entry.backing.data, entityCount);
    hashCols.push({ name, data: entry.backing.data, length: entityCount });
  }

  const statNames = inp.stats.graph.names;
  for (let idx = 0; idx < statNames.length; idx += 1) {
    const statName = statNames[idx];
    if (statName === undefined) continue;
    const reusable = s.statScratch[idx];
    const data = reusable !== undefined && reusable.length >= entityCount ? reusable : new Float64Array(Math.max(s.capacity, entityCount));
    s.statScratch[idx] = data;
    for (let slot = 0; slot < entityCount; slot += 1) {
      const id = s.entities[slot] ?? 0;
      data[slot] = id === 0 ? 0 : inp.stats.getByIndex(entityId(id), idx);
    }
    const name = `stat.${statName}`;
    views[name] = readonlyNumericView(data, entityCount);
    hashCols.push({ name, data, length: entityCount });
  }

  const cache: { hash?: StateHash } = {};

  return {
    tick: snapshotTick,
    get stateHash(): StateHash {
      if (cache.hash !== undefined) return cache.hash;
      if (s.queryEpoch !== snapshotEpoch || s.nextEntity !== snapshotNextEntity || inp.clock.tick !== snapshotTick) {
        throw new RangeError("Cannot compute snapshot.stateHash after world.step(), spawn() or despawn()");
      }
      cache.hash = computeEcsStateHash(inp, snapshotTick, entityCount, hashCols);
      return cache.hash;
    },
    entityCount,
    entities: entityView,
    columns: views,
  };
}

export interface TickIntentBuffer {
  readonly view: TickIntentView;
  push(envelope: IntentEnvelope, started: boolean): void;
  clear(): void;
}

export function makeTickIntentBuffer(): TickIntentBuffer {
  const entries: Array<{ readonly envelope: IntentEnvelope; readonly started: boolean }> = [];
  const entryAt = (index: number): (typeof entries)[number] => {
    const entry = entries[index];
    if (entry === undefined) throw new RangeError(`TickIntentView index out of bounds: ${String(index)}`);
    return entry;
  };
  return {
    view: {
      get count(): number {
        return entries.length;
      },
      at: (index) => entryAt(index).envelope,
      startedAt: (index) => entryAt(index).started,
    },
    push(envelope, started): void {
      entries.push({ envelope, started });
    },
    clear(): void {
      entries.length = 0;
    },
  };
}
