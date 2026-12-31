// Internal unified ECS store: dense entities, 32-component presence bitmasks (unsigned bit 31 safe!),
// 4-slot nested query ring + stale-view guard, strict component identity, typed FieldHandle columns, full StateHash.

import { entityId, type EntityId } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import {
  FNV_OFFSET_BASIS,
  fnvMixString,
  fnvMixU32,
  fnvMixU53,
  hashSnapshotViews,
  readonlyNumericView,
  type ReadonlyNumericView,
  type ReadonlySnapshot,
} from "../protocol/snapshot.ts";
import {
  allocateTypedArray,
  clearSlot,
  copySlot,
  growNumericArray,
  growU32,
  makeLiveReadColumn,
  makeLiveWriteColumn,
  type LiveColumnBacking,
} from "./_storage.ts";
import type { TagLeasePool } from "./_window_leases.ts";
import type { ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import {
  denseSlot,
  Transform,
  type AnyComponentDef,
  type FieldHandle,
  type ReadonlyNumericColumn,
  type WriteNumericColumn,
} from "./columns.ts";
import type { IntentScheduler } from "./intents.ts";
import type { SpatialIndex, TransformAccess } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type { EntityQuerySpec, EntityQueryView, TickEvents, TickIntentView } from "./system.ts";
import type { RefTagSet } from "./tags.ts";

export interface ColumnEntry {
  readonly backing: LiveColumnBacking;
  readonly readView: ReadonlyNumericColumn;
  readonly writeView: WriteNumericColumn;
}

export interface EcsStore {
  capacity: number;
  count: number;
  nextEntity: number;
  entities: Uint32Array<ArrayBuffer>;
  presence: Uint32Array<ArrayBuffer>;
  queryArena: Uint32Array<ArrayBuffer>;
  queryTop: number;
  queryEpoch: number;
  readonly slotByEntity: Map<number, number>;
  readonly compBitByName: Map<string, number>;
  readonly compDefByName: Map<string, AnyComponentDef>;
  readonly columnsByKey: Map<string, ColumnEntry>;
  readonly allColumns: ColumnEntry[];
  readonly statScratch: Map<string, Float64Array<ArrayBuffer>>;
  readonly hashScratch: DataView;
  readonly events: TickEvents;
  readonly transformAccess: TransformAccess;
}

function makeGuardedQueryView(store: EcsStore, start: number, count: number, expectedEpoch: number): EntityQueryView {
  const check = (index: number): number => {
    if (store.queryEpoch !== expectedEpoch) throw new RangeError("Stale EntityQueryView accessed after world.step()");
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw new RangeError(`EntityQueryView index out of bounds: ${String(index)}`);
    }
    return start + index;
  };
  return {
    get count(): number {
      if (store.queryEpoch !== expectedEpoch) throw new RangeError("Stale EntityQueryView accessed after world.step()");
      return count;
    },
    slotAt: (index) => denseSlot(store.queryArena[check(index)] ?? 0),
    entityAt: (index) => entityId(store.entities[store.queryArena[check(index)] ?? 0] ?? 0),
  };
}

export function resetEcsQueryArena(s: EcsStore): void {
  s.queryTop = 0;
  s.queryEpoch = (s.queryEpoch + 1) >>> 0;
}

export function makeEcsStore(capacity: number): EcsStore {
  const entities = new Uint32Array(capacity);
  const slotByEntity = new Map<number, number>();
  const columnsByKey = new Map<string, ColumnEntry>();

  const store: EcsStore = {
    capacity,
    count: 0,
    nextEntity: 1,
    entities,
    presence: new Uint32Array(capacity),
    queryArena: new Uint32Array(Math.max(256, capacity * 4)),
    queryTop: 0,
    queryEpoch: 0,
    slotByEntity,
    compBitByName: new Map<string, number>(),
    compDefByName: new Map<string, AnyComponentDef>(),
    columnsByKey,
    allColumns: [],
    statScratch: new Map<string, Float64Array<ArrayBuffer>>(),
    hashScratch: new DataView(new ArrayBuffer(8)),
    events: {
      spawned: new Uint32Array(capacity),
      spawnedCount: 0,
      despawned: new Uint32Array(capacity),
      despawnedCount: 0,
    },
    transformAccess: {
      get entityCount(): number {
        return store.count;
      },
      entityAtSlot: (slot) => entityId(store.entities[slot] ?? 0),
      slotOfEntity: (entity) => store.slotByEntity.get(entity),
      readX: (slot) => store.columnsByKey.get(Transform.fields.x.key)?.backing.data[slot] ?? 0,
      readY: (slot) => store.columnsByKey.get(Transform.fields.y.key)?.backing.data[slot] ?? 0,
      readZ: (slot) => store.columnsByKey.get(Transform.fields.z.key)?.backing.data[slot] ?? 0,
      readYaw: (slot) => store.columnsByKey.get(Transform.fields.yaw.key)?.backing.data[slot] ?? 0,
    },
  };
  registerEcsComponent(store, Transform);
  return store;
}

export function registerEcsComponent(s: EcsStore, def: AnyComponentDef): void {
  const existing = s.compDefByName.get(def.name);
  if (existing !== undefined) {
    if (existing === def) return;
    throw new RangeError(`Duplicate component "${def.name}"`);
  }
  const bit = s.compBitByName.size;
  if (bit >= 32) throw new RangeError("ECS supports up to 32 components per World");
  s.compBitByName.set(def.name, bit);
  s.compDefByName.set(def.name, def);
  const getCount = (): number => s.count;
  for (const field of def.fieldList) {
    if (s.columnsByKey.has(field.key)) throw new RangeError(`Duplicate field "${field.key}"`);
    const backing: LiveColumnBacking = { field, data: allocateTypedArray(field.kind, s.capacity * field.stride) };
    const entry: ColumnEntry = {
      backing,
      readView: makeLiveReadColumn(backing, getCount),
      writeView: makeLiveWriteColumn(backing, getCount),
    };
    s.columnsByKey.set(field.key, entry);
    s.allColumns.push(entry);
  }
}

function componentBit(s: EcsStore, def: AnyComponentDef): number {
  const registered = s.compDefByName.get(def.name);
  const bit = s.compBitByName.get(def.name);
  if (bit === undefined || registered !== def) throw new RangeError(`Unregistered component "${def.name}"`);
  return (1 << bit) >>> 0;
}

export function spawnEcsEntity(s: EcsStore, stats: StatStore): EntityId {
  if (s.count >= s.capacity) {
    const grown = s.capacity * 2;
    s.entities = growU32(s.entities, grown);
    s.presence = growU32(s.presence, grown);
    for (const entry of s.allColumns) {
      entry.backing.data = growNumericArray(entry.backing.data, grown * entry.backing.field.stride);
    }
    s.capacity = grown;
  }
  const id = entityId(s.nextEntity);
  s.nextEntity += 1;
  const slot = s.count;
  s.entities[slot] = id;
  s.presence[slot] = 1;
  s.slotByEntity.set(id, slot);
  s.count += 1;
  if (stats.graph.names.length > 0) stats.ensure(id);
  if (s.events.spawnedCount >= s.events.spawned.length) {
    s.events.spawned = growU32(s.events.spawned, s.events.spawned.length * 2);
  }
  s.events.spawned[s.events.spawnedCount] = id;
  s.events.spawnedCount += 1;
  return id;
}

export function attachEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): void {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot attach "${def.name}" to dead entity ${String(entity)}`);
  const mask = componentBit(s, def);
  const cur = s.presence[slot] ?? 0;
  if (((cur & mask) >>> 0) !== 0) return;
  s.presence[slot] = (cur | mask) >>> 0;
  const ds = denseSlot(slot);
  for (const field of def.fieldList) {
    const entry = s.columnsByKey.get(field.key);
    if (entry !== undefined) clearSlot(entry.backing.data, field.stride, ds);
  }
}

export function detachEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): void {
  if (def === Transform || def.name === Transform.name) {
    throw new RangeError("Cannot detach built-in Transform component");
  }
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot detach "${def.name}" from dead entity ${String(entity)}`);
  const mask = componentBit(s, def);
  s.presence[slot] = ((s.presence[slot] ?? 0) & ~mask) >>> 0;
  const ds = denseSlot(slot);
  for (const field of def.fieldList) {
    const entry = s.columnsByKey.get(field.key);
    if (entry !== undefined) clearSlot(entry.backing.data, field.stride, ds);
  }
}

export function hasEcsComponent(s: EcsStore, entity: EntityId, def: AnyComponentDef): boolean {
  const slot = s.slotByEntity.get(entity);
  if (slot === undefined) return false;
  return (((s.presence[slot] ?? 0) & componentBit(s, def)) >>> 0) !== 0;
}

export function runEcsQuery(s: EcsStore, spec: EntityQuerySpec): EntityQueryView {
  let allMask = 0;
  for (const def of spec.all) allMask = (allMask | componentBit(s, def)) >>> 0;
  let noneMask = 0;
  if (spec.none !== undefined) {
    for (const def of spec.none) noneMask = (noneMask | componentBit(s, def)) >>> 0;
  }

  const start = s.queryTop;
  const needed = start + s.count;
  if (needed > s.queryArena.length) {
    let nextLen = s.queryArena.length;
    while (nextLen < needed) nextLen *= 2;
    s.queryArena = growU32(s.queryArena, nextLen);
  }

  let found = 0;
  for (let slot = 0; slot < s.count; slot += 1) {
    const bits = s.presence[slot] ?? 0;
    // Unsigned >>> 0 guarantees bit 31 (32nd component) matches identically!
    if (((bits & allMask) >>> 0) === allMask && ((bits & noneMask) >>> 0) === 0) {
      s.queryArena[start + found] = slot;
      found += 1;
    }
  }
  s.queryTop = start + found;
  return makeGuardedQueryView(s, start, found, s.queryEpoch);
}

export function swapRemoveEcsEntity(s: EcsStore, entity: EntityId, slot: number): void {
  const last = s.count - 1;
  if (slot !== last) {
    const moved = s.entities[last] ?? 0;
    s.entities[slot] = moved;
    s.presence[slot] = s.presence[last] ?? 0;
    s.slotByEntity.set(moved, slot);
    const fromSlot = denseSlot(last);
    const toSlot = denseSlot(slot);
    for (const entry of s.allColumns) copySlot(entry.backing.data, entry.backing.field.stride, fromSlot, toSlot);
  }
  s.entities[last] = 0;
  s.presence[last] = 0;
  const clearTarget = denseSlot(last);
  for (const entry of s.allColumns) clearSlot(entry.backing.data, entry.backing.field.stride, clearTarget);
  s.slotByEntity.delete(entity);
  s.count -= 1;
  if (s.events.despawnedCount >= s.events.despawned.length) {
    s.events.despawned = growU32(s.events.despawned, s.events.despawned.length * 2);
  }
  s.events.despawned[s.events.despawnedCount] = entity;
  s.events.despawnedCount += 1;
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
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly locks: ReadonlyMap<number, ReadonlyMap<string, number>>;
}

const compareStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function hashLocks(
  h: number,
  entities: Uint32Array,
  count: number,
  locks: ReadonlyMap<number, ReadonlyMap<string, number>>,
  nowTick: number,
): number {
  let acc = h;
  for (let i = 0; i < count; i += 1) {
    const perAction = locks.get(entities[i] ?? 0);
    if (perAction === undefined || perAction.size === 0) {
      acc = fnvMixU32(acc, 0);
      continue;
    }
    const activeNames = Array.from(perAction.keys())
      .filter((name) => (perAction.get(name) ?? 0) > nowTick)
      .toSorted(compareStr);
    acc = fnvMixU32(acc, activeNames.length);
    for (const name of activeNames) {
      acc = fnvMixU53(fnvMixString(acc, name), perAction.get(name) ?? 0);
    }
  }
  return acc;
}

export function buildEcsSnapshot(inp: SnapshotInputs): ReadonlySnapshot {
  const s = inp.store;
  const views: Record<string, ReadonlyNumericView> = {};
  const entityView = readonlyNumericView(s.entities, s.count);
  for (const entry of s.allColumns) {
    views[entry.backing.field.key] = readonlyNumericView(entry.backing.data, s.count * entry.backing.field.stride);
  }
  for (let idx = 0; idx < inp.stats.graph.names.length; idx += 1) {
    const statName = inp.stats.graph.names[idx];
    if (statName === undefined) continue;
    let data = s.statScratch.get(statName);
    if (data === undefined || data.length < s.count) {
      data = new Float64Array(Math.max(s.capacity, s.count));
      s.statScratch.set(statName, data);
    }
    for (let slot = 0; slot < s.count; slot += 1) {
      const id = s.entities[slot] ?? 0;
      data[slot] = id === 0 ? 0 : inp.stats.getByIndex(entityId(id), idx);
    }
    views[`stat.${statName}`] = readonlyNumericView(data, s.count);
  }
  let extraHash = fnvMixU32(FNV_OFFSET_BASIS, s.nextEntity);
  for (let slot = 0; slot < s.count; slot += 1) extraHash = fnvMixU32(extraHash, s.presence[slot] ?? 0);
  extraHash = inp.clock.hashState(extraHash, s.hashScratch);
  extraHash = inp.spatial.hashState(extraHash, s.hashScratch);
  extraHash = inp.tags.hashState(extraHash, s.entities, s.count);
  extraHash = inp.leasePool.hashState(extraHash, inp.tags);
  extraHash = inp.stats.hashState(extraHash, s.entities, s.count, s.hashScratch);
  extraHash = inp.actions.hashState(extraHash, s.entities.subarray(0, s.count), s.hashScratch);
  extraHash = inp.intents.hashState(extraHash, s.hashScratch);
  extraHash = hashLocks(extraHash, s.entities, s.count, inp.locks, inp.clock.tick);
  return {
    tick: inp.clock.tick,
    stateHash: hashSnapshotViews(inp.clock.tick, s.count, entityView, views, extraHash),
    entityCount: s.count,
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
  const envelopes: IntentEnvelope[] = [];
  const started: boolean[] = [];
  let count = 0;
  const check = (index: number): number => {
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      throw new RangeError(`TickIntentView index out of bounds: ${String(index)}`);
    }
    return index;
  };
  return {
    view: {
      get count(): number {
        return count;
      },
      at(index: number): IntentEnvelope {
        const env = envelopes[check(index)];
        if (env === undefined) throw new RangeError(`Missing intent at index ${String(index)}`);
        return env;
      },
      startedAt: (index) => started[check(index)] ?? false,
    },
    push(envelope: IntentEnvelope, didStart: boolean): void {
      if (count < envelopes.length) {
        envelopes[count] = envelope;
        started[count] = didStart;
      } else {
        envelopes.push(envelope);
        started.push(didStart);
      }
      count += 1;
    },
    clear(): void {
      count = 0;
    },
  };
}
