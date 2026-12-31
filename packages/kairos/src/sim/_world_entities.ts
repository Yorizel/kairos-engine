// Internal ECS entity table, column store, and tick intent buffer for World (keeps world.ts <= 300 lines).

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
  makeLiveWriteColumn,
  type LiveColumnBacking,
} from "./_storage.ts";
import type { ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import { denseSlot, type ColDef, type ComponentDef, type WriteNumericColumn } from "./columns.ts";
import type { IntentScheduler } from "./intents.ts";
import type { SpatialFrame } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type { RefTagSet } from "./tags.ts";
import type { TickEvents, TickIntentView } from "./world.ts";

export interface ColumnStore {
  readonly backing: LiveColumnBacking;
  readonly qualifiedName: string;
  readonly view: WriteNumericColumn;
}

export interface EntityTable {
  capacity: number;
  count: number;
  nextEntity: number;
  entities: Uint32Array<ArrayBuffer>;
  readonly slotByEntity: Map<number, number>;
  readonly columnsByComponent: Map<string, Map<string, ColumnStore>>;
  readonly allColumns: ColumnStore[];
  readonly components: Map<string, ComponentDef>;
  readonly statScratch: Map<string, Float64Array<ArrayBuffer>>;
  readonly hashScratch: DataView;
  readonly events: TickEvents;
}

export function makeEntityTable(capacity: number, wakeCapacity: number): EntityTable {
  return {
    capacity,
    count: 0,
    nextEntity: 1,
    entities: new Uint32Array(capacity),
    slotByEntity: new Map<number, number>(),
    columnsByComponent: new Map<string, Map<string, ColumnStore>>(),
    allColumns: [],
    components: new Map<string, ComponentDef>(),
    statScratch: new Map<string, Float64Array<ArrayBuffer>>(),
    hashScratch: new DataView(new ArrayBuffer(8)),
    events: {
      spawned: new Uint32Array(capacity),
      spawnedCount: 0,
      despawned: new Uint32Array(capacity),
      despawnedCount: 0,
      woken: new Uint32Array(wakeCapacity),
      wokenCount: 0,
    },
  };
}

export function registerComponentDef(t: EntityTable, def: ComponentDef): void {
  if (def.name === "stat") throw new RangeError('Component name "stat" is reserved');
  if (t.components.has(def.name)) throw new RangeError(`Duplicate component "${def.name}"`);
  t.components.set(def.name, def);
  let compMap = t.columnsByComponent.get(def.name);
  if (compMap === undefined) {
    compMap = new Map<string, ColumnStore>();
    t.columnsByComponent.set(def.name, compMap);
  }
  const getCount = (): number => t.count;
  for (const colDef of def.columns) {
    registerCol(t, compMap, def.name, colDef, getCount);
  }
}

function registerCol(
  t: EntityTable,
  compMap: Map<string, ColumnStore>,
  component: string,
  def: ColDef,
  getCount: () => number,
): void {
  if (compMap.has(def.name)) throw new RangeError(`Duplicate column "${component}.${def.name}"`);
  const backing: LiveColumnBacking = { def, data: allocateTypedArray(def.kind, t.capacity * def.stride) };
  const store: ColumnStore = { backing, qualifiedName: `${component}.${def.name}`, view: makeLiveWriteColumn(backing, getCount) };
  compMap.set(def.name, store);
  t.allColumns.push(store);
}

export function spawnInTable(t: EntityTable, spatial: SpatialFrame, stats: StatStore): EntityId {
  if (t.count >= t.capacity) {
    const grown = t.capacity * 2;
    t.entities = growU32(t.entities, grown);
    for (const store of t.allColumns) {
      store.backing.data = growNumericArray(store.backing.data, grown * store.backing.def.stride);
    }
    t.capacity = grown;
  }
  const id = entityId(t.nextEntity);
  t.nextEntity += 1;
  const slot = t.count;
  t.entities[slot] = id;
  t.slotByEntity.set(id, slot);
  t.count += 1;
  spatial.ensure(id);
  if (stats.graph.names.length > 0) stats.ensure(id);
  if (t.events.spawnedCount >= t.events.spawned.length) {
    t.events.spawned = growU32(t.events.spawned, t.events.spawned.length * 2);
  }
  t.events.spawned[t.events.spawnedCount] = id;
  t.events.spawnedCount += 1;
  return id;
}

export function swapRemoveEntity(t: EntityTable, entity: EntityId, slot: number): void {
  const last = t.count - 1;
  if (slot !== last) {
    const moved = t.entities[last] ?? 0;
    t.entities[slot] = moved;
    t.slotByEntity.set(moved, slot);
    const fromSlot = denseSlot(last);
    const toSlot = denseSlot(slot);
    for (const store of t.allColumns) copySlot(store.backing.data, store.backing.def.stride, fromSlot, toSlot);
  }
  t.entities[last] = 0;
  const clearTarget = denseSlot(last);
  for (const store of t.allColumns) clearSlot(store.backing.data, store.backing.def.stride, clearTarget);
  t.slotByEntity.delete(entity);
  t.count -= 1;
  if (t.events.despawnedCount >= t.events.despawned.length) {
    t.events.despawned = growU32(t.events.despawned, t.events.despawned.length * 2);
  }
  t.events.despawned[t.events.despawnedCount] = entity;
  t.events.despawnedCount += 1;
}

function hashCooldowns(
  h: number,
  entities: Uint32Array,
  count: number,
  cooldowns: ReadonlyMap<number, ReadonlyMap<string, number>>,
  nowTick: number,
): number {
  let acc = h;
  for (let i = 0; i < count; i += 1) {
    const id = entities[i] ?? 0;
    const perAction = cooldowns.get(id);
    if (perAction === undefined || perAction.size === 0) {
      acc = fnvMixU32(acc, 0);
      continue;
    }
    const activeNames = Array.from(perAction.keys())
      .filter((name) => (perAction.get(name) ?? 0) > nowTick)
      .toSorted();
    acc = fnvMixU32(acc, activeNames.length);
    for (const name of activeNames) {
      acc = fnvMixString(acc, name);
      acc = fnvMixU53(acc, perAction.get(name) ?? 0);
    }
  }
  return acc;
}

export function snapshotTable(
  t: EntityTable,
  clock: SimClock,
  spatial: SpatialFrame,
  tags: RefTagSet,
  stats: StatStore,
  actions: ActionRuntime,
  intents: IntentScheduler,
  cooldowns: ReadonlyMap<number, ReadonlyMap<string, number>>,
): ReadonlySnapshot {
  const views: Record<string, ReadonlyNumericView> = {};
  const entityView = readonlyNumericView(t.entities, t.count);
  for (const store of t.allColumns) {
    views[store.qualifiedName] = readonlyNumericView(store.backing.data, t.count * store.backing.def.stride);
  }
  for (let s = 0; s < stats.graph.names.length; s += 1) {
    const statName = stats.graph.names[s];
    if (statName === undefined) continue;
    let data = t.statScratch.get(statName);
    if (data === undefined || data.length < t.count) {
      data = new Float64Array(Math.max(t.capacity, t.count));
      t.statScratch.set(statName, data);
    }
    for (let slot = 0; slot < t.count; slot += 1) {
      const id = t.entities[slot] ?? 0;
      data[slot] = id === 0 ? 0 : stats.getByIndex(entityId(id), s);
    }
    views[`stat.${statName}`] = readonlyNumericView(data, t.count);
  }
  let extraHash = FNV_OFFSET_BASIS;
  extraHash = fnvMixU32(extraHash, t.nextEntity);
  extraHash = clock.hashState(extraHash, t.hashScratch);
  extraHash = spatial.hashState(extraHash, t.entities, t.count, t.hashScratch);
  extraHash = tags.hashState(extraHash, t.entities, t.count);
  extraHash = actions.hashState(extraHash, t.entities, t.count, t.hashScratch);
  extraHash = intents.possession.hashState(extraHash);
  extraHash = hashCooldowns(extraHash, t.entities, t.count, cooldowns, clock.tick);
  return {
    tick: clock.tick,
    stateHash: hashSnapshotViews(clock.tick, t.count, entityView, views, extraHash),
    entityCount: t.count,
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

  const checkIdx = (index: number): number => {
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
        const env = envelopes[checkIdx(index)];
        if (env === undefined) throw new RangeError(`Missing intent at index ${String(index)}`);
        return env;
      },
      startedAt: (index) => started[checkIdx(index)] ?? false,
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
