// kairos/sim/world — 1 synchronous World holding all 7 SoA primitives with zero per-tick allocations.

import type { CueBinding, CueEmission, CueTrigger } from "../protocol/cue.ts";
import {
  entityId,
  isControllerId,
  simTick,
  type ControllerId,
  type EntityId,
  type SimTick,
  type SocketId,
} from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import {
  hashSnapshotViews,
  readonlyNumericView,
  type ReadonlyNumericView,
  type ReadonlySnapshot,
} from "../protocol/snapshot.ts";
import type { SpatialVolume } from "../protocol/volume.ts";
import {
  compileActionGraph,
  defineAction,
  makeActionRuntime,
  type ActionDef,
  type ActionRuntime,
  type WindowHooks,
} from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import {
  allocateTypedArray,
  clearSlot,
  copySlot,
  denseSlot,
  growTypedArray,
  makeLiveWriteColumn,
  type ColDef,
  type ComponentDef,
  type DenseSlot,
  type LiveColumnBacking,
  type WriteNumericColumn,
} from "./columns.ts";
import {
  compileSequenceGraph,
  makeIntentScheduler,
  type IntentScheduler,
} from "./intents.ts";
import {
  makeSpatialFrame,
  validateContactBufferCount,
  type ContactBuffer,
  type ContactFilter,
  type SpatialFrame,
} from "./spatial.ts";
import {
  compileStatGraph,
  makeStatStore,
  type Conversion,
  type StatDef,
  type StatEdge,
  type StatModifier,
  type StatStore,
} from "./stats.ts";
import {
  canAddTag,
  compileTagGraph,
  makeRefTagSet,
  type InteractionRule,
  type RefTagSet,
  type TagGraph,
  type TagLease,
} from "./tags.ts";

export type ValidateDisjoint<Owns extends string, Reads extends string> = Extract<Owns, Reads> extends never
  ? true
  : never;

export interface SystemDef {
  readonly id: string;
  readonly phase: number;
  readonly owns: ReadonlyArray<string>;
  readonly reads: ReadonlyArray<string>;
  readonly run: (world: World) => void;
}

export const System = {
  define<const Owns extends string, const Reads extends string>(spec: {
    readonly id: string;
    readonly phase: number;
    readonly owns: ReadonlyArray<Owns>;
    readonly reads: ReadonlyArray<Reads>;
    readonly run: (world: World) => void;
  } & (NoInfer<ValidateDisjoint<Owns, Reads>> extends never ? never : object)): SystemDef {
    if (spec.id.trim().length === 0) {
      throw new RangeError(`Invalid system id: "${spec.id}"`);
    }
    if (!Number.isInteger(spec.phase)) {
      throw new RangeError(`Invalid system phase: ${String(spec.phase)}`);
    }
    return spec;
  },
};

export function permuteSamePhase(systems: ReadonlyArray<SystemDef>, seed: number): SystemDef[] {
  const phases = new Map<number, SystemDef[]>();
  for (const system of systems) {
    const bucket = phases.get(system.phase);
    if (bucket === undefined) {
      phases.set(system.phase, [system]);
    } else {
      bucket.push(system);
    }
  }
  const phaseIds = Array.from(phases.keys()).sort((a, b) => a - b);
  const ordered: SystemDef[] = [];
  let state = seed >>> 0;
  if (state === 0) {
    state = 0x9e3779b9;
  }
  for (const phase of phaseIds) {
    const bucket = phases.get(phase) ?? [];
    for (let i = bucket.length - 1; i > 0; i -= 1) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const j = state % (i + 1);
      const tmp = bucket[i];
      const swap = bucket[j];
      if (tmp !== undefined && swap !== undefined) {
        bucket[i] = swap;
        bucket[j] = tmp;
      }
    }
    for (const system of bucket) {
      ordered.push(system);
    }
  }
  return ordered;
}

export interface TickEvents {
  spawned: Uint32Array<ArrayBuffer>;
  spawnedCount: number;
  despawned: Uint32Array<ArrayBuffer>;
  despawnedCount: number;
  woken: Uint32Array<ArrayBuffer>;
  wokenCount: number;
}

export interface Outbox {
  readonly keys: ReadonlyArray<string>;
  readonly entities: Uint32Array;
  readonly count: number;
  push(key: string, entity: EntityId): void;
  clear(): void;
}

export interface CueQueue {
  readonly count: number;
  emit(
    binding: CueBinding,
    source: EntityId,
    target: EntityId | 0,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    tick: SimTick,
    key?: string,
  ): void;
  emitFromContacts(
    binding: CueBinding,
    source: EntityId,
    tick: SimTick,
    contacts: ContactBuffer,
    key?: string,
  ): number;
  read(index: number): CueEmission;
  clear(): void;
}

interface ColumnStore extends LiveColumnBacking {
  readonly qualifiedName: string;
  readonly view: WriteNumericColumn;
}

export interface WorldOptions {
  readonly capacity?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
  readonly rewindTicks?: number;
  readonly tags?: ReadonlyArray<string>;
  readonly tagEdges?: ReadonlyArray<readonly [string, string]>;
  readonly stats?: ReadonlyArray<StatDef>;
  readonly statEdges?: ReadonlyArray<StatEdge>;
  readonly conversions?: ReadonlyArray<Conversion>;
  readonly actions?: ReadonlyArray<ActionDef>;
  readonly actionEdges?: ReadonlyArray<readonly [string, string]>;
  readonly sequences?: ReadonlyArray<string>;
  readonly sequenceEdges?: ReadonlyArray<readonly [string, string]>;
  readonly interactionRules?: ReadonlyArray<InteractionRule>;
  readonly shuffleSeed?: number;
}

export interface World {
  readonly clock: SimClock;
  readonly spatial: SpatialFrame;
  readonly tags: RefTagSet;
  readonly tagGraph: TagGraph;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly events: TickEvents;
  readonly outbox: Outbox;
  readonly cues: CueQueue;
  readonly entityCount: number;
  readonly capacity: number;
  spawn(): EntityId;
  despawn(entity: EntityId): void;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  column(component: string, column: string): WriteNumericColumn;
  queryContacts(
    volume: SpatialVolume,
    phaseMask: PhaseMask,
    out: ContactBuffer,
    filter?: ContactFilter,
  ): number;
  hasComponent(name: string): boolean;
  hasSystem(id: string): boolean;
  addComponent(def: ComponentDef): void;
  addSystem(system: SystemDef): void;
  systems(): ReadonlyArray<SystemDef>;
  shuffleSystems(seed: number): void;
  addTag(entity: EntityId, tag: string): TagLease | undefined;
  addModifier(entity: EntityId, modifier: StatModifier): void;
  pushIntent(envelope: IntentEnvelope): void;
  possess(controller: ControllerId, entity: EntityId): void;
  step(): void;
  snapshot(): ReadonlySnapshot;
}

const DEFAULT_TAGS = ["active", "bound"];
const DEFAULT_STATS: ReadonlyArray<StatDef> = [
  { name: "rate", base: 1 },
  { name: "mass", base: 1 },
];
const DEFAULT_ACTIONS: ReadonlyArray<ActionDef> = [
  defineAction("idle", 4, [{ key: "idle_window", fromTick: 0, toTick: 2 }]),
];

function growU32(source: Uint32Array<ArrayBuffer>, next: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(next);
  out.set(source);
  return out;
}

function growF64(source: Float64Array<ArrayBuffer>, next: number): Float64Array<ArrayBuffer> {
  const out = new Float64Array(next);
  out.set(source);
  return out;
}

function makeCueQueue(initialCapacity = 64): CueQueue {
  let cap = Math.max(16, initialCapacity);
  let count = 0;
  const cueIds: string[] = new Array<string>(cap).fill("");
  const triggers: CueTrigger[] = new Array<CueTrigger>(cap).fill("on_event");
  const sockets: Array<SocketId | undefined> = new Array<SocketId | undefined>(cap).fill(undefined);
  const keys: string[] = new Array<string>(cap).fill("");
  let sources: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let targets: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let ticks: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let pxArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let pyArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let pzArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let nxArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let nyArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let nzArr: Float64Array<ArrayBuffer> = new Float64Array(cap);
  let batchStarts: Uint32Array<ArrayBuffer> = new Uint32Array(cap);
  let batchCounts: Uint32Array<ArrayBuffer> = new Uint32Array(cap);

  function grow(): void {
    const prev = cap;
    const next = cap * 2;
    for (let i = prev; i < next; i += 1) {
      cueIds.push("");
      triggers.push("on_event");
      sockets.push(undefined);
      keys.push("");
    }
    sources = growU32(sources, next);
    targets = growU32(targets, next);
    ticks = growF64(ticks, next);
    pxArr = growF64(pxArr, next);
    pyArr = growF64(pyArr, next);
    pzArr = growF64(pzArr, next);
    nxArr = growF64(nxArr, next);
    nyArr = growF64(nyArr, next);
    nzArr = growF64(nzArr, next);
    batchStarts = growU32(batchStarts, next);
    batchCounts = growU32(batchCounts, next);
    cap = next;
  }

  function validateCueArgs(
    binding: CueBinding,
    resolvedKey: string,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
  ): void {
    if (binding.cueId.trim().length === 0) {
      throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
    }
    if (resolvedKey.trim().length === 0) {
      throw new RangeError(`Invalid Cue key: "${resolvedKey}"`);
    }
    if (
      !Number.isFinite(px) ||
      !Number.isFinite(py) ||
      !Number.isFinite(pz) ||
      !Number.isFinite(nx) ||
      !Number.isFinite(ny) ||
      !Number.isFinite(nz)
    ) {
      throw new RangeError("Cue coordinates and normal must be finite");
    }
  }

  function pushRaw(
    binding: CueBinding,
    source: EntityId,
    target: EntityId | 0,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
    key: string,
    tick: SimTick,
    batchStart: number,
    batchCount: number,
  ): void {
    if (count >= cap) {
      grow();
    }
    cueIds[count] = binding.cueId;
    triggers[count] = binding.trigger;
    sockets[count] = binding.socket;
    keys[count] = key;
    sources[count] = source;
    targets[count] = target;
    ticks[count] = tick;
    pxArr[count] = Object.is(px, -0) ? 0 : px;
    pyArr[count] = Object.is(py, -0) ? 0 : py;
    pzArr[count] = Object.is(pz, -0) ? 0 : pz;
    nxArr[count] = Object.is(nx, -0) ? 0 : nx;
    nyArr[count] = Object.is(ny, -0) ? 0 : ny;
    nzArr[count] = Object.is(nz, -0) ? 0 : nz;
    batchStarts[count] = batchStart;
    batchCounts[count] = batchCount;
    count += 1;
  }

  return {
    get count(): number {
      return count;
    },
    emit(binding, source, target, px, py, pz, nx, ny, nz, tick, key = binding.key): void {
      validateCueArgs(binding, key, px, py, pz, nx, ny, nz);
      pushRaw(binding, source, target, px, py, pz, nx, ny, nz, key, tick, count, target === 0 ? 0 : 1);
    },
    emitFromContacts(binding, source, tick, contacts, key = binding.key): number {
      if (binding.cueId.trim().length === 0) {
        throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      }
      if (key.trim().length === 0) {
        throw new RangeError(`Invalid Cue key: "${key}"`);
      }
      const n = validateContactBufferCount(contacts);
      if (n === 0) {
        return 0;
      }
      // Validate upfront before mutating count so a bad entry never leaves a partial batch
      for (let i = 0; i < n; i += 1) {
        if ((contacts.targets[i] ?? 0) === 0) {
          continue;
        }
        validateCueArgs(
          binding,
          key,
          contacts.pointX[i] ?? 0,
          contacts.pointY[i] ?? 0,
          contacts.pointZ[i] ?? 0,
          contacts.normalX[i] ?? 0,
          contacts.normalY[i] ?? 1,
          contacts.normalZ[i] ?? 0,
        );
      }
      const start = count;
      for (let i = 0; i < n; i += 1) {
        const rawTarget = contacts.targets[i] ?? 0;
        if (rawTarget === 0) {
          continue;
        }
        pushRaw(
          binding,
          source,
          entityId(rawTarget),
          contacts.pointX[i] ?? 0,
          contacts.pointY[i] ?? 0,
          contacts.pointZ[i] ?? 0,
          contacts.normalX[i] ?? 0,
          contacts.normalY[i] ?? 1,
          contacts.normalZ[i] ?? 0,
          key,
          tick,
          start,
          0,
        );
      }
      const emitted = count - start;
      for (let i = start; i < count; i += 1) {
        batchCounts[i] = emitted;
      }
      return emitted;
    },
    read(index: number): CueEmission {
      if (!Number.isInteger(index) || index < 0 || index >= count) {
        throw new RangeError(`CueQueue index out of bounds: ${String(index)} (count ${String(count)})`);
      }
      const cueId = cueIds[index] ?? "";
      const trigger = triggers[index] ?? "on_event";
      const socket = sockets[index];
      const key = keys[index] ?? "";
      const source = entityId(sources[index] ?? 0);
      const rawTarget = targets[index] ?? 0;
      const tick = simTick(ticks[index] ?? 0);
      const bStart = batchStarts[index] ?? index;
      const bCount = batchCounts[index] ?? 0;
      const batchTargets: EntityId[] = [];
      for (let i = 0; i < bCount; i += 1) {
        const t = targets[bStart + i] ?? 0;
        if (t !== 0) {
          batchTargets.push(entityId(t));
        }
      }
      const payload = {
        source,
        ...(rawTarget === 0 ? {} : { target: entityId(rawTarget) }),
        ...(batchTargets.length === 0 ? {} : { targets: batchTargets }),
        point: { x: pxArr[index] ?? 0, y: pyArr[index] ?? 0, z: pzArr[index] ?? 0 },
        normal: { x: nxArr[index] ?? 0, y: nyArr[index] ?? 1, z: nzArr[index] ?? 0 },
        key,
        tick,
      };
      return socket === undefined
        ? { cueId, trigger, payload }
        : { cueId, trigger, socket, payload };
    },
    clear(): void {
      count = 0;
    },
  };
}

export function makeWorld(options: WorldOptions = {}): World {
  let capacity = options.capacity ?? 64;
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid World capacity: ${String(capacity)}`);
  }

  const wakeCapacity = Math.max(capacity, 256);
  const clock = makeSimClock({
    fixedDt: options.fixedDt ?? 1 / 60,
    seed: options.seed ?? 1,
    wakeCapacity,
  });
  const spatial = makeSpatialFrame({
    maxEntities: Math.max(capacity, 256),
    ...(options.rewindTicks === undefined ? {} : { rewindTicks: options.rewindTicks }),
  });
  const tagGraph = compileTagGraph(
    options.tags ?? DEFAULT_TAGS,
    options.tagEdges ?? (options.tags === undefined ? [["bound", "active"]] : []),
  );
  const tags = makeRefTagSet(tagGraph);
  const statDefs = options.stats ?? DEFAULT_STATS;
  const statGraph = compileStatGraph(statDefs, options.statEdges ?? []);
  const stats = makeStatStore(statGraph, statDefs);
  for (const conversion of options.conversions ?? []) {
    stats.addConversion(conversion);
  }
  const actionGraph = compileActionGraph(options.actions ?? DEFAULT_ACTIONS, options.actionEdges ?? []);
  const intents = makeIntentScheduler(
    compileSequenceGraph(
      options.sequences ?? ["root", "follow"],
      options.sequenceEdges ?? (options.sequences === undefined ? [["root", "follow"]] : []),
    ),
  );
  const rules = options.interactionRules ?? [];

  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  const slotByEntity = new Map<number, number>();
  let entityCount = 0;
  let nextEntity = 1;

  // 2-level map eliminates `${component}.${column}` string allocation on world.column() in hot loops!
  const columnsByComponent = new Map<string, Map<string, ColumnStore>>();
  const allColumns: ColumnStore[] = [];
  const components = new Map<string, ComponentDef>();
  const systemIds = new Set<string>();
  const systems: SystemDef[] = [];
  const statScratch = new Map<string, Float64Array>();

  const events: TickEvents = {
    spawned: new Uint32Array(capacity),
    spawnedCount: 0,
    despawned: new Uint32Array(capacity),
    despawnedCount: 0,
    woken: new Uint32Array(wakeCapacity),
    wokenCount: 0,
  };

  // Pre-allocated SoA Outbox — ZERO object allocations on push()!
  let outboxCapacity = 64;
  const outboxKeys: string[] = new Array<string>(outboxCapacity).fill("");
  let outboxEntities: Uint32Array<ArrayBuffer> = new Uint32Array(outboxCapacity);
  let outboxCount = 0;

  const outbox: Outbox = {
    get keys(): ReadonlyArray<string> {
      return outboxKeys;
    },
    get entities(): Uint32Array {
      return outboxEntities;
    },
    get count(): number {
      return outboxCount;
    },
    push(key: string, entity: EntityId): void {
      if (outboxCount >= outboxCapacity) {
        outboxCapacity *= 2;
        outboxKeys.length = outboxCapacity;
        outboxEntities = growU32(outboxEntities, outboxCapacity);
      }
      outboxKeys[outboxCount] = key;
      outboxEntities[outboxCount] = entity;
      outboxCount += 1;
    },
    clear(): void {
      outboxCount = 0;
    },
  };

  const hooks: WindowHooks = {
    onEnter(entity, _actionId, key): void {
      outbox.push(key, entity);
    },
    onExit(entity, _actionId, exitKey): void {
      outbox.push(exitKey, entity);
    },
  };
  const cues = makeCueQueue(capacity);
  const actions = makeActionRuntime(actionGraph, hooks, capacity);

  const applyIntent = (envelope: IntentEnvelope): void => {
    const possessed = intents.possession.entityOf(envelope.controller);
    if (possessed === 0 || envelope.intent.kind !== "discrete" || !envelope.intent.pressed) {
      return;
    }
    if (!actions.graph.has(envelope.intent.actionId)) {
      return;
    }
    const current = actions.activeAction(possessed);
    if (current !== undefined && current !== envelope.intent.actionId) {
      // Allow immediate transition when SequenceGraph permits current -> next, or when not constrained
      if (intents.sequences.nodes.includes(current) && intents.sequences.nodes.includes(envelope.intent.actionId)) {
        if (!intents.sequences.canFollow(current, envelope.intent.actionId)) {
          return;
        }
      }
    }
    actions.start(possessed, envelope.intent.actionId, clock.tick);
  };

  const getEntityCount = (): number => entityCount;

  function growIfNeeded(): void {
    if (entityCount < capacity) {
      return;
    }
    const grown = capacity * 2;
    entities = growU32(entities, grown);
    for (let i = 0; i < allColumns.length; i += 1) {
      const store = allColumns[i];
      if (store !== undefined) {
        store.data = growTypedArray(store.data, grown * store.def.stride);
      }
    }
    capacity = grown;
  }

  function registerColumn(component: string, def: ColDef): void {
    let compMap = columnsByComponent.get(component);
    if (compMap === undefined) {
      compMap = new Map<string, ColumnStore>();
      columnsByComponent.set(component, compMap);
    }
    if (compMap.has(def.name)) {
      throw new RangeError(`Duplicate column "${component}.${def.name}"`);
    }
    const backing: LiveColumnBacking = {
      def,
      data: allocateTypedArray(def.kind, capacity * def.stride),
    };
    const store: ColumnStore = {
      def: backing.def,
      get data() {
        return backing.data;
      },
      set data(next) {
        backing.data = next;
      },
      qualifiedName: `${component}.${def.name}`,
      view: makeLiveWriteColumn(backing, getEntityCount),
    };
    compMap.set(def.name, store);
    allColumns.push(store);
  }

  const world: World = {
    clock,
    spatial,
    tags,
    tagGraph,
    stats,
    actions,
    intents,
    events,
    outbox,
    cues,
    get entityCount(): number {
      return entityCount;
    },
    get capacity(): number {
      return capacity;
    },
    spawn(): EntityId {
      growIfNeeded();
      const id = entityId(nextEntity);
      nextEntity += 1;
      const slot = entityCount;
      entities[slot] = id;
      slotByEntity.set(id, slot);
      entityCount += 1;
      spatial.ensure(id);
      stats.ensure(id);
      if (events.spawnedCount >= events.spawned.length) {
        events.spawned = growU32(events.spawned, events.spawned.length * 2);
      }
      events.spawned[events.spawnedCount] = id;
      events.spawnedCount += 1;
      return id;
    },
    despawn(entity: EntityId): void {
      const slot = slotByEntity.get(entity);
      if (slot === undefined) {
        throw new RangeError(`Cannot despawn unknown entity ${String(entity)}`);
      }
      actions.cancel(entity, clock.tick);
      tags.clear(entity);
      stats.remove(entity);
      spatial.remove(entity);
      const owner = intents.possession.controllerOf(entity);
      if (owner !== 0) {
        intents.possession.release(owner);
      }
      const last = entityCount - 1;
      if (slot !== last) {
        const moved = entities[last] ?? 0;
        entities[slot] = moved;
        slotByEntity.set(moved, slot);
        const fromSlot = denseSlot(last);
        const toSlot = denseSlot(slot);
        for (let i = 0; i < allColumns.length; i += 1) {
          const store = allColumns[i];
          if (store !== undefined) {
            copySlot(store.data, store.def.stride, fromSlot, toSlot);
          }
        }
      }
      entities[last] = 0;
      const clearTarget = denseSlot(last);
      for (let i = 0; i < allColumns.length; i += 1) {
        const store = allColumns[i];
        if (store !== undefined) {
          clearSlot(store.data, store.def.stride, clearTarget);
        }
      }
      slotByEntity.delete(entity);
      entityCount -= 1;
      if (events.despawnedCount >= events.despawned.length) {
        events.despawned = growU32(events.despawned, events.despawned.length * 2);
      }
      events.despawned[events.despawnedCount] = entity;
      events.despawnedCount += 1;
    },
    slotOf(entity: EntityId): DenseSlot | undefined {
      const slot = slotByEntity.get(entity);
      return slot === undefined ? undefined : denseSlot(slot);
    },
    entityAt(slot: DenseSlot): EntityId {
      if (slot >= entityCount) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)}`);
      }
      return entityId(entities[slot] ?? 0);
    },
    isAlive(entity: EntityId): boolean {
      return slotByEntity.has(entity);
    },
    column(component: string, columnName: string): WriteNumericColumn {
      const store = columnsByComponent.get(component)?.get(columnName);
      if (store === undefined) {
        throw new RangeError(`Unknown column "${component}.${columnName}"`);
      }
      return store.view;
    },
    queryContacts(
      volume: SpatialVolume,
      phaseMask: PhaseMask,
      out: ContactBuffer,
      filter?: ContactFilter,
    ): number {
      return spatial.queryContacts(volume, phaseMask, out, filter, tags);
    },
    hasComponent(name: string): boolean {
      return components.has(name);
    },
    hasSystem(id: string): boolean {
      return systemIds.has(id);
    },
    addComponent(def: ComponentDef): void {
      if (components.has(def.name)) {
        throw new RangeError(`Duplicate component "${def.name}"`);
      }
      components.set(def.name, def);
      for (const column of def.columns) {
        registerColumn(def.name, column);
      }
    },
    addSystem(system: SystemDef): void {
      if (systemIds.has(system.id)) {
        throw new RangeError(`Duplicate system "${system.id}"`);
      }
      systemIds.add(system.id);
      systems.push(system);
      if (options.shuffleSeed !== undefined) {
        world.shuffleSystems(options.shuffleSeed);
      } else {
        systems.sort((a, b) => a.phase - b.phase);
      }
    },
    systems(): ReadonlyArray<SystemDef> {
      return systems.slice();
    },
    shuffleSystems(seed: number): void {
      const ordered = permuteSamePhase(systems, seed);
      systems.length = 0;
      for (let i = 0; i < ordered.length; i += 1) {
        const sys = ordered[i];
        if (sys !== undefined) {
          systems.push(sys);
        }
      }
    },
    addTag(entity: EntityId, tag: string): TagLease | undefined {
      if (!canAddTag(tags, tagGraph, entity, tag, rules)) {
        return undefined;
      }
      const lease = tags.add(entity, tag);
      tags.applyRules(entity, rules);
      return lease;
    },
    addModifier(entity: EntityId, modifier: StatModifier): void {
      stats.addModifier(entity, modifier);
    },
    pushIntent(envelope: IntentEnvelope): void {
      intents.lanes.enqueue(envelope);
    },
    possess(controller: ControllerId, entity: EntityId): void {
      if (!isControllerId(controller) || !world.isAlive(entity)) {
        throw new RangeError("possess requires a live entity and valid controller");
      }
      intents.possession.possess(controller, entity);
    },
    step(): void {
      events.spawnedCount = 0;
      events.despawnedCount = 0;
      events.wokenCount = clock.wakes.drainDue(clock.tick, events.woken);
      outbox.clear();
      cues.clear();
      intents.lanes.drainDue(clock.tick, applyIntent);
      actions.advance(clock.tick);
      stats.evaluateAll(entities, entityCount);
      spatial.recordRewind(clock.tick);
      for (let i = 0; i < systems.length; i += 1) {
        const system = systems[i];
        if (system !== undefined) {
          system.run(world);
        }
      }
      clock.advance();
    },
    snapshot(): ReadonlySnapshot {
      const views: Record<string, ReadonlyNumericView> = {};
      const entityView = readonlyNumericView(entities, entityCount);
      views["entities"] = entityView;
      for (let i = 0; i < allColumns.length; i += 1) {
        const store = allColumns[i];
        if (store !== undefined) {
          views[store.qualifiedName] = readonlyNumericView(store.data, entityCount * store.def.stride);
        }
      }
      for (let s = 0; s < stats.graph.names.length; s += 1) {
        const statName = stats.graph.names[s];
        if (statName === undefined) {
          continue;
        }
        let data = statScratch.get(statName);
        if (data === undefined || data.length < entityCount) {
          data = new Float64Array(Math.max(capacity, entityCount));
          statScratch.set(statName, data);
        }
        for (let slot = 0; slot < entityCount; slot += 1) {
          const id = entities[slot] ?? 0;
          data[slot] = id === 0 ? 0 : stats.getByIndex(entityId(id), s);
        }
        views[`stat.${statName}`] = readonlyNumericView(data, entityCount);
      }
      return {
        tick: clock.tick,
        stateHash: hashSnapshotViews(clock.tick, entityCount, entityView, views),
        entityCount,
        entities: entityView,
        columns: views,
      };
    },
  };

  return world;
}
