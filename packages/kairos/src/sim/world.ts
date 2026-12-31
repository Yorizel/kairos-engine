// kairos/sim/world — 1 synchronous World over unified ECS store, plugin-only composition, runtime-enforced scoped SystemView, and full StateHash.

import { entityId, isControllerId, type ControllerId, type EntityId } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { SpatialVolume, VolumeShape } from "../protocol/volume.ts";
import { makeCueQueue, type CueEmitSpec, type CueQueue } from "./_cues.ts";
import {
  makeTagLeasePool,
  makeWindowEventBuffer,
  type WindowEventPhase,
  type WindowEventView,
} from "./_window_leases.ts";
import {
  attachEcsComponent, buildEcsSnapshot, detachEcsComponent, hasEcsComponent, makeEcsStore,
  makeTickIntentBuffer, registerEcsComponent, requireColumnEntry, resetEcsQueryArena, runEcsQuery, spawnEcsEntity,
  swapRemoveEcsEntity, type EcsStore,
} from "./_world_ecs.ts";
import { mergePlugins, validateOrderedSystems, validateSystemAccess, validateWorldTags } from "./_world_merge.ts";
import { makeActionRuntime, type ActionRuntime, type ActiveWindow, type CompiledAction, type WindowHooks } from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import { denseSlot, Transform, type AnyComponentDef, type DenseSlot, type FieldHandle, type ReadonlyNumericColumn, type WriteNumericColumn } from "./columns.ts";
import { compileSequenceGraph, makeIntentScheduler, type IntentScheduler } from "./intents.ts";
import type { PluginDef } from "./plugin.ts";
import { makeSpatialIndex, type ContactFilter, type ContactView, type SpatialIndex } from "./spatial.ts";
import { compileStatGraph, makeStatStore, type StatStore } from "./stats.ts";
import type { EntityQuerySpec, EntityQueryView, SystemDef, SystemView, TickEvents, TickIntentView } from "./system.ts";
import { canAddTag, compileTagGraph, makeRefTagSet, type InteractionRule, type RefTagSet, type TagGraph, type TagLease } from "./tags.ts";

export type { CueEmitSpec, CueQueue, WindowEventPhase, WindowEventView };

export interface WorldOptions {
  readonly plugins?: ReadonlyArray<PluginDef>;
  readonly capacity?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
}

export interface World {
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tags: RefTagSet;
  readonly tagGraph: TagGraph;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly events: TickEvents;
  readonly windowEvents: WindowEventView;
  readonly tickIntents: TickIntentView;
  readonly cues: CueQueue;
  readonly entityCount: number;
  readonly capacity: number;
  spawn(): EntityId;
  despawn(entity: EntityId): void;
  attach(entity: EntityId, component: AnyComponentDef): void;
  detach(entity: EntityId, component: AnyComponentDef): void;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  query(spec: EntityQuerySpec): EntityQueryView;
  read<K extends string>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends string>(field: FieldHandle<K>): WriteNumericColumn;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  lockRemaining(entity: EntityId, actionId: string): number;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  setSystems(ordered: ReadonlyArray<SystemDef>): void;
  systems(): ReadonlyArray<SystemDef>;
  addTag(entity: EntityId, tag: string): TagLease | undefined;
  possess(controller: ControllerId, entity: EntityId): void;
  step(): void;
  snapshot(): ReadonlySnapshot;
}

const ACTION_LEASE_SCOPE = -1;

interface WorldInternals {
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly store: EcsStore;
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tagGraph: TagGraph;
  readonly tags: RefTagSet;
  readonly stats: StatStore;
  readonly intents: IntentScheduler;
  readonly actions: ActionRuntime;
  readonly systemsById: Map<string, SystemDef>;
  readonly systems: SystemDef[];
  readonly scopedViews: Map<string, SystemView>;
  readonly locks: Map<number, Map<string, number>>;
  readonly winBuf: ReturnType<typeof makeWindowEventBuffer>;
  readonly leasePool: ReturnType<typeof makeTagLeasePool>;
  readonly intentBuf: ReturnType<typeof makeTickIntentBuffer>;
  readonly cues: CueQueue;
  readonly isAlive: (entity: EntityId) => boolean;
}

function canStartAction(w: WorldInternals, entity: EntityId, action: CompiledAction): boolean {
  for (const blocker of action.blockedByTags) {
    if (w.tags.has(entity, blocker)) return false;
  }
  if (w.clock.tick < (w.locks.get(entity)?.get(action.id) ?? 0)) return false;
  const current = w.actions.activeAction(entity);
  if (current === undefined) return true;
  if (current === action.id) return false;
  if (w.intents.sequences.has(current) && w.intents.sequences.has(action.id)) {
    return w.intents.sequences.canFollow(current, action.id);
  }
  return true;
}

function recordActionLock(w: WorldInternals, entity: EntityId, actionId: string, lockTicks: number): void {
  if (lockTicks <= 0) return;
  let perAction = w.locks.get(entity);
  if (perAction === undefined) {
    perAction = new Map<string, number>();
    w.locks.set(entity, perAction);
  }
  perAction.set(actionId, w.clock.tick + lockTicks);
}

function applyWorldIntent(w: WorldInternals, envelope: IntentEnvelope): void {
  let started = false;
  const possessed = w.intents.possession.entityOf(envelope.controller);
  if (possessed !== 0 && w.isAlive(possessed) && envelope.intent.kind === "discrete" && envelope.intent.pressed) {
    const compiled = w.actions.compiledAction(possessed, envelope.intent.actionId);
    if (compiled !== undefined && canStartAction(w, possessed, compiled)) {
      w.actions.start(possessed, compiled.id, w.clock.tick);
      recordActionLock(w, possessed, compiled.id, compiled.lockTicks);
      started = true;
    }
  }
  w.intentBuf.push(envelope, started);
}

function addTagWithRules(w: WorldInternals, entity: EntityId, tag: string): TagLease | undefined {
  if (!w.isAlive(entity)) throw new RangeError(`Cannot add tag "${tag}" to dead entity ${String(entity)}`);
  if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.rules)) return undefined;
  const lease = w.tags.add(entity, tag);
  w.tags.applyRules(entity, w.rules, (targetBit) => {
    if (w.leasePool.hasImplied(entity, targetBit, (b, t) => w.tagGraph.implies(b, t))) {
      w.actions.cancel(entity, w.clock.tick);
    }
  });
  return lease;
}

function requireTransformRead(sysId: string, readsSet: ReadonlySet<string>): void {
  for (const field of Transform.fieldList) {
    if (!readsSet.has(field.key)) {
      throw new RangeError(`System "${sysId}" must declare "${field.key}" in reads/owns to perform spatial queries`);
    }
  }
}

function makeScopedSpatial(spatial: SpatialIndex, sysId: string, readsSet: ReadonlySet<string>): SpatialIndex {
  return {
    setSocket: (entity, socket, offset) => { spatial.setSocket(entity, socket, offset); },
    worldPosition(entity, out): void {
      requireTransformRead(sysId, readsSet);
      spatial.worldPosition(entity, out);
    },
    socketPosition(entity, socket, out): void {
      requireTransformRead(sysId, readsSet);
      spatial.socketPosition(entity, socket, out);
    },
    setPhase: (entity, mask) => { spatial.setPhase(entity, mask); },
    phaseOf: (entity) => spatial.phaseOf(entity),
    remove: (entity) => { spatial.remove(entity); },
    resetContacts: () => { spatial.resetContacts(); },
    queryContacts(volume, phaseMask, filter, tags): ContactView {
      requireTransformRead(sysId, readsSet);
      return spatial.queryContacts(volume, phaseMask, filter, tags);
    },
    queryEntityContacts(originEntity, shape, phaseMask, filter, tags): ContactView {
      requireTransformRead(sysId, readsSet);
      return spatial.queryEntityContacts(originEntity, shape, phaseMask, filter, tags);
    },
    hashState: (h, scratch) => spatial.hashState(h, scratch),
  };
}

// Runtime-enforced scoped SystemView: throws immediately if a system tries to read/write any undeclared field (including Transform via spatial)!
function makeScopedSystemView(w: WorldInternals, sys: SystemDef): SystemView {
  const ownsSet = new Set<string>(sys.owns.map((f) => f.key));
  const readsSet = new Set<string>([...sys.owns.map((f) => f.key), ...sys.reads.map((f) => f.key)]);
  const scopedSpatial = makeScopedSpatial(w.spatial, sys.id, readsSet);
  return {
    clock: w.clock,
    spatial: scopedSpatial,
    tags: w.tags,
    tagGraph: w.tagGraph,
    stats: w.stats,
    actions: w.actions,
    intents: w.intents,
    events: w.store.events,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: w.cues,
    get entityCount(): number {
      return w.store.count;
    },
    read(field): ReadonlyNumericColumn {
      if (!readsSet.has(field.key)) {
        throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      }
      return requireColumnEntry(w.store, field).readView;
    },
    write(field): WriteNumericColumn {
      if (!ownsSet.has(field.key)) {
        throw new RangeError(`System "${sys.id}" cannot write undeclared field "${field.key}"`);
      }
      return requireColumnEntry(w.store, field).writeView;
    },
    query: (spec) => runEcsQuery(w.store, spec),
    slotOf(entity): DenseSlot | undefined {
      const slot = w.store.slotByEntity.get(entity);
      return slot === undefined ? undefined : denseSlot(slot);
    },
    entityAt(slot): EntityId {
      if (slot >= w.store.count) throw new RangeError(`DenseSlot out of bounds: ${String(slot)}`);
      return entityId(w.store.entities[slot] ?? 0);
    },
    isAlive: w.isAlive,
    has: (entity, comp) => hasEcsComponent(w.store, entity, comp),
    lockRemaining: (entity, actionId) => Math.max(0, (w.locks.get(entity)?.get(actionId) ?? 0) - w.clock.tick),
    queryContacts: (volume, mask, filter) => scopedSpatial.queryContacts(volume, mask, filter, w.tags),
    queryEntityContacts: (origin, shape, mask, filter) => scopedSpatial.queryEntityContacts(origin, shape, mask, filter, w.tags),
    addTag: (entity, tag) => addTagWithRules(w, entity, tag),
  };
}

function makeWorldHooks(
  tags: RefTagSet,
  tagGraph: TagGraph,
  rules: ReadonlyArray<InteractionRule>,
  leasePool: ReturnType<typeof makeTagLeasePool>,
  winBuf: ReturnType<typeof makeWindowEventBuffer>,
): WindowHooks {
  const grantScoped = (entity: EntityId, scopeId: number, grantList: ReadonlyArray<string>): void => {
    if (grantList.length === 0) return;
    leasePool.revokeScope(entity, scopeId, tags);
    for (const tag of grantList) {
      if (!canAddTag(tags, tagGraph, entity, tag, rules)) continue;
      const bit = tagGraph.bitOf(tag);
      const gen = tags.acquireBit(entity, bit);
      tags.applyRules(entity, rules);
      if (tags.has(entity, tag)) leasePool.push(entity, scopeId, bit, gen);
    }
  };
  return {
    onActionStart(entity, action): void {
      grantScoped(entity, ACTION_LEASE_SCOPE, action.grantTags);
    },
    onActionEnd(entity): void {
      leasePool.revokeScope(entity, ACTION_LEASE_SCOPE, tags);
    },
    onEnter(entity, actionId, window: ActiveWindow, windowIndex): void {
      grantScoped(entity, windowIndex, window.grantTags);
      winBuf.push(entity, actionId, window.key, windowIndex, "enter");
    },
    onActive(entity, actionId, window: ActiveWindow, windowIndex): void {
      winBuf.push(entity, actionId, window.key, windowIndex, "active");
    },
    onExit(entity, actionId, window: ActiveWindow, windowIndex): void {
      leasePool.revokeScope(entity, windowIndex, tags);
      winBuf.push(entity, actionId, window.key, windowIndex, "exit");
    },
  };
}

function despawnFromWorld(w: WorldInternals, entity: EntityId): void {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot despawn unknown entity ${String(entity)}`);
  w.actions.cancel(entity, w.clock.tick);
  w.actions.setProfile(entity, undefined);
  w.leasePool.revokeAll(entity, w.tags);
  w.locks.delete(entity);
  w.tags.clear(entity);
  w.stats.remove(entity);
  w.spatial.remove(entity);
  const owner = w.intents.possession.controllerOf(entity);
  if (owner !== 0) w.intents.possession.release(owner);
  swapRemoveEcsEntity(w.store, entity, slot);
}

function assembleWorld(w: WorldInternals): World {
  const dispatchIntent = (envelope: IntentEnvelope): void => {
    applyWorldIntent(w, envelope);
  };
  return {
    clock: w.clock,
    spatial: w.spatial,
    tags: w.tags,
    tagGraph: w.tagGraph,
    stats: w.stats,
    actions: w.actions,
    intents: w.intents,
    events: w.store.events,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: w.cues,
    get entityCount(): number {
      return w.store.count;
    },
    get capacity(): number {
      return w.store.capacity;
    },
    spawn: () => spawnEcsEntity(w.store, w.stats),
    despawn(entity): void {
      despawnFromWorld(w, entity);
    },
    attach(entity, comp): void {
      attachEcsComponent(w.store, entity, comp);
    },
    detach(entity, comp): void {
      detachEcsComponent(w.store, entity, comp);
    },
    has: (entity, comp) => hasEcsComponent(w.store, entity, comp),
    query: (spec) => runEcsQuery(w.store, spec),
    read: (field) => requireColumnEntry(w.store, field).readView,
    write: (field) => requireColumnEntry(w.store, field).writeView,
    slotOf(entity): DenseSlot | undefined {
      const slot = w.store.slotByEntity.get(entity);
      return slot === undefined ? undefined : denseSlot(slot);
    },
    entityAt(slot): EntityId {
      if (slot >= w.store.count) throw new RangeError(`DenseSlot out of bounds: ${String(slot)}`);
      return entityId(w.store.entities[slot] ?? 0);
    },
    isAlive: w.isAlive,
    lockRemaining: (entity, actionId) => Math.max(0, (w.locks.get(entity)?.get(actionId) ?? 0) - w.clock.tick),
    queryContacts: (volume, mask, filter) => w.spatial.queryContacts(volume, mask, filter, w.tags),
    queryEntityContacts: (origin, shape, mask, filter) => w.spatial.queryEntityContacts(origin, shape, mask, filter, w.tags),
    setSystems(ordered): void {
      validateOrderedSystems(w.systems, w.systemsById, ordered);
      w.systems.length = 0;
      w.systems.push(...ordered);
    },
    systems: () => w.systems.slice(),
    addTag: (entity, tag) => addTagWithRules(w, entity, tag),
    possess(controller, entity): void {
      if (!isControllerId(controller) || !w.isAlive(entity)) {
        throw new RangeError("possess requires a live entity and valid controller");
      }
      w.intents.possession.possess(controller, entity);
    },
    step(): void {
      resetEcsQueryArena(w.store);
      w.spatial.resetContacts();
      w.store.events.spawnedCount = 0;
      w.store.events.despawnedCount = 0;
      w.winBuf.clear();
      w.intentBuf.clear();
      w.cues.clear();
      w.intents.drainDue(w.clock.tick, dispatchIntent);
      w.actions.advance(w.clock.tick);
      w.winBuf.freezeForSystems();
      w.stats.evaluateAll(w.store.entities, w.store.count);
      for (const sys of w.systems) {
        const view = w.scopedViews.get(sys.id);
        if (view !== undefined) sys.run(view);
      }
      w.clock.advance();
    },
    snapshot: () =>
      buildEcsSnapshot({
        store: w.store,
        clock: w.clock,
        spatial: w.spatial,
        tags: w.tags,
        leasePool: w.leasePool,
        stats: w.stats,
        actions: w.actions,
        intents: w.intents,
        locks: w.locks,
      }),
  };
}

export function makeWorld(options: WorldOptions = {}): World {
  const capacity = options.capacity ?? 64;
  if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError(`Invalid World capacity: ${String(capacity)}`);

  const cfg = mergePlugins(options.plugins ?? []);
  const store = makeEcsStore(capacity);
  for (const def of cfg.components) registerEcsComponent(store, def);

  const isAlive = (entity: EntityId): boolean => store.slotByEntity.has(entity);
  const clock = makeSimClock({ fixedDt: options.fixedDt ?? 1 / 60, seed: options.seed ?? 1 });
  const spatial = makeSpatialIndex(store.transformAccess);
  const tagGraph = compileTagGraph(cfg.tags, cfg.tagEdges);
  const tags = makeRefTagSet(tagGraph, isAlive);
  const stats = makeStatStore(compileStatGraph(cfg.stats, cfg.statEdges), cfg.stats, isAlive);
  for (const conv of cfg.conversions) stats.addConversion(conv);
  validateWorldTags(tagGraph, cfg.rules, cfg.actions);

  const intents = makeIntentScheduler(compileSequenceGraph(cfg.sequences, cfg.sequenceEdges));
  const winBuf = makeWindowEventBuffer(64);
  const leasePool = makeTagLeasePool(64);
  const hooks = makeWorldHooks(tags, tagGraph, cfg.rules, leasePool, winBuf);
  const actions = makeActionRuntime(cfg.actions, hooks, capacity, isAlive);

  validateSystemAccess(cfg.systems, new Set(store.columnsByKey.keys()));
  const systemsById = new Map<string, SystemDef>();
  const systems: SystemDef[] = [];
  for (const sys of cfg.systems) {
    if (systemsById.has(sys.id)) throw new RangeError(`Duplicate system "${sys.id}"`);
    systemsById.set(sys.id, sys);
    systems.push(sys);
  }
  systems.sort((a, b) => a.phase - b.phase);

  const internals: WorldInternals = {
    rules: cfg.rules,
    store,
    clock,
    spatial,
    tagGraph,
    tags,
    stats,
    intents,
    actions,
    systemsById,
    systems,
    scopedViews: new Map<string, SystemView>(),
    locks: new Map<number, Map<string, number>>(),
    winBuf,
    leasePool,
    intentBuf: makeTickIntentBuffer(),
    cues: makeCueQueue(() => clock.tick, capacity),
    isAlive,
  };
  for (const sys of systems) internals.scopedViews.set(sys.id, makeScopedSystemView(internals, sys));
  return assembleWorld(internals);
}
