// kairos/sim/world — 1 synchronous World composing all 7 SoA primitives (declarative Plugins, phased loadouts, grantTags, cooldowns, full StateHash).

import {
  entityId,
  isControllerId,
  type ControllerId,
  type EntityId,
} from "../protocol/ids.ts";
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
  makeEntityTable,
  makeTickIntentBuffer,
  registerComponentDef,
  snapshotTable,
  spawnInTable,
  swapRemoveEntity,
} from "./_world_entities.ts";
import {
  mergeWorldOptions,
  registerInitialSystems,
  validateOrderedSystems,
  validateSamePhaseOwns,
  validateWorldTags,
} from "./_world_merge.ts";
import {
  makeActionRuntime,
  type ActionDef,
  type ActionRuntime,
  type ActiveWindow,
  type CompiledAction,
  type WindowHooks,
} from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import { denseSlot, type ComponentDef, type DenseSlot, type WriteNumericColumn } from "./columns.ts";
import { compileSequenceGraph, makeIntentScheduler, type IntentScheduler } from "./intents.ts";
import type { PluginDef } from "./plugin.ts";
import { makeSpatialFrame, type ContactFilter, type ContactView, type SpatialFrame } from "./spatial.ts";
import { compileStatGraph, makeStatStore, type Conversion, type StatDef, type StatEdge, type StatStore } from "./stats.ts";
import { canAddTag, compileTagGraph, makeRefTagSet, type InteractionRule, type RefTagSet, type TagGraph, type TagLease } from "./tags.ts";

export type { CueEmitSpec, CueQueue, WindowEventPhase, WindowEventView };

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
    if (spec.id.trim().length === 0) throw new RangeError(`Invalid system id: "${spec.id}"`);
    if (!Number.isInteger(spec.phase)) throw new RangeError(`Invalid system phase: ${String(spec.phase)}`);
    return spec;
  },
};

export interface TickEvents {
  spawned: Uint32Array<ArrayBuffer>;
  spawnedCount: number;
  despawned: Uint32Array<ArrayBuffer>;
  despawnedCount: number;
  woken: Uint32Array<ArrayBuffer>;
  wokenCount: number;
}

export interface TickIntentView {
  readonly count: number;
  at(index: number): IntentEnvelope;
  startedAt(index: number): boolean;
}

export interface WorldOptions {
  readonly capacity?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
  readonly plugins?: ReadonlyArray<PluginDef>;
  readonly tags?: ReadonlyArray<string>;
  readonly tagEdges?: ReadonlyArray<readonly [string, string]>;
  readonly interactionRules?: ReadonlyArray<InteractionRule>;
  readonly stats?: ReadonlyArray<StatDef>;
  readonly statEdges?: ReadonlyArray<StatEdge>;
  readonly conversions?: ReadonlyArray<Conversion>;
  readonly actions?: ReadonlyArray<ActionDef>;
  readonly sequences?: ReadonlyArray<string>;
  readonly sequenceEdges?: ReadonlyArray<readonly [string, string]>;
  readonly components?: ReadonlyArray<ComponentDef>;
  readonly systems?: ReadonlyArray<SystemDef>;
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
  readonly windowEvents: WindowEventView;
  readonly tickIntents: TickIntentView;
  readonly cues: CueQueue;
  readonly entityCount: number;
  readonly capacity: number;
  spawn(): EntityId;
  despawn(entity: EntityId): void;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  column(component: string, column: string): WriteNumericColumn;
  cooldownRemaining(entity: EntityId, actionId: string): number;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryShapeContacts(shape: VolumeShape, originEntity: EntityId, yaw: number, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  hasComponent(name: string): boolean;
  hasSystem(id: string): boolean;
  addComponent(def: ComponentDef): void;
  addSystem(system: SystemDef): void;
  setSystems(ordered: ReadonlyArray<SystemDef>): void;
  systems(): ReadonlyArray<SystemDef>;
  addTag(entity: EntityId, tag: string): TagLease | undefined;
  possess(controller: ControllerId, entity: EntityId): void;
  step(): void;
  snapshot(): ReadonlySnapshot;
}

const ACTION_LEASE_SCOPE = -1;

function canStartAction(
  tags: RefTagSet,
  actions: ActionRuntime,
  intents: IntentScheduler,
  cooldowns: ReadonlyMap<number, ReadonlyMap<string, number>>,
  tick: number,
  entity: EntityId,
  action: CompiledAction,
): boolean {
  for (const blocker of action.blockedByTags) {
    if (tags.has(entity, blocker)) return false;
  }
  const readyTick = cooldowns.get(entity)?.get(action.id) ?? 0;
  if (tick < readyTick) return false;
  const current = actions.activeAction(entity);
  if (current === undefined) return true;
  if (current === action.id) return false;
  if (intents.sequences.has(current) && intents.sequences.has(action.id)) {
    return intents.sequences.canFollow(current, action.id);
  }
  return true;
}

function makeWorldHooks(
  tags: RefTagSet,
  tagGraph: TagGraph,
  rules: ReadonlyArray<InteractionRule>,
  leasePool: ReturnType<typeof makeTagLeasePool>,
  winBuf: ReturnType<typeof makeWindowEventBuffer>,
  isEntityAlive: (e: EntityId) => boolean,
): WindowHooks {
  const grantScoped = (entity: EntityId, scopeId: number, grantList: ReadonlyArray<string>): void => {
    if (grantList.length === 0 || !isEntityAlive(entity)) return;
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

interface WorldInternals {
  readonly cfg: ReturnType<typeof mergeWorldOptions>;
  readonly table: ReturnType<typeof makeEntityTable>;
  readonly clock: SimClock;
  readonly spatial: SpatialFrame;
  readonly tagGraph: TagGraph;
  readonly tags: RefTagSet;
  readonly stats: StatStore;
  readonly intents: IntentScheduler;
  readonly actions: ActionRuntime;
  readonly systemsById: Map<string, SystemDef>;
  readonly systems: SystemDef[];
  readonly cooldowns: Map<number, Map<string, number>>;
  readonly winBuf: ReturnType<typeof makeWindowEventBuffer>;
  readonly leasePool: ReturnType<typeof makeTagLeasePool>;
  readonly intentBuf: ReturnType<typeof makeTickIntentBuffer>;
  readonly cues: CueQueue;
  readonly isAlive: (entity: EntityId) => boolean;
}

function despawnFromWorld(w: WorldInternals, entity: EntityId): void {
  const slot = w.table.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot despawn unknown entity ${String(entity)}`);
  w.actions.cancel(entity, w.clock.tick);
  w.actions.setLoadout(entity, undefined);
  w.leasePool.revokeAll(entity, w.tags);
  w.cooldowns.delete(entity);
  w.tags.clear(entity);
  w.stats.remove(entity);
  w.spatial.remove(entity);
  const owner = w.intents.possession.controllerOf(entity);
  if (owner !== 0) w.intents.possession.release(owner);
  swapRemoveEntity(w.table, entity, slot);
}

function recordCooldown(w: WorldInternals, entity: EntityId, actionId: string, cooldownTicks: number): void {
  if (cooldownTicks <= 0) return;
  let perAction = w.cooldowns.get(entity);
  if (perAction === undefined) {
    perAction = new Map<string, number>();
    w.cooldowns.set(entity, perAction);
  }
  perAction.set(actionId, w.clock.tick + cooldownTicks);
}

function applyWorldIntent(w: WorldInternals, envelope: IntentEnvelope): void {
  let started = false;
  const possessed = w.intents.possession.entityOf(envelope.controller);
  if (possessed !== 0 && w.isAlive(possessed) && envelope.intent.kind === "discrete" && envelope.intent.pressed) {
    const compiled = w.actions.compiledAction(possessed, envelope.intent.actionId);
    if (compiled !== undefined && canStartAction(w.tags, w.actions, w.intents, w.cooldowns, w.clock.tick, possessed, compiled)) {
      w.actions.start(possessed, compiled.id, w.clock.tick);
      recordCooldown(w, possessed, compiled.id, compiled.cooldownTicks);
      started = true;
    }
  }
  w.intentBuf.push(envelope, started);
}

function addTagWithRules(w: WorldInternals, entity: EntityId, tag: string): TagLease | undefined {
  if (!w.isAlive(entity)) throw new RangeError(`Cannot add tag "${tag}" to dead entity ${String(entity)}`);
  if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.cfg.rules)) return undefined;
  const lease = w.tags.add(entity, tag);
  w.tags.applyRules(entity, w.cfg.rules, (targetBit) => {
    if (w.leasePool.hasImplied(entity, targetBit, (b, t) => w.tagGraph.implies(b, t))) {
      w.actions.cancel(entity, w.clock.tick);
    }
  });
  return lease;
}

function assembleWorld(w: WorldInternals): World {
  const dispatchIntent = (envelope: IntentEnvelope): void => {
    applyWorldIntent(w, envelope);
  };
  const world: World = {
    clock: w.clock,
    spatial: w.spatial,
    tags: w.tags,
    tagGraph: w.tagGraph,
    stats: w.stats,
    actions: w.actions,
    intents: w.intents,
    events: w.table.events,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: w.cues,
    get entityCount(): number {
      return w.table.count;
    },
    get capacity(): number {
      return w.table.capacity;
    },
    spawn: () => spawnInTable(w.table, w.spatial, w.stats),
    despawn(entity): void {
      despawnFromWorld(w, entity);
    },
    slotOf(entity): DenseSlot | undefined {
      const slot = w.table.slotByEntity.get(entity);
      return slot === undefined ? undefined : denseSlot(slot);
    },
    entityAt(slot): EntityId {
      if (slot >= w.table.count) throw new RangeError(`DenseSlot out of bounds: ${String(slot)}`);
      return entityId(w.table.entities[slot] ?? 0);
    },
    isAlive: w.isAlive,
    column(component, columnName): WriteNumericColumn {
      const store = w.table.columnsByComponent.get(component)?.get(columnName);
      if (store === undefined) throw new RangeError(`Unknown column "${component}.${columnName}"`);
      return store.view;
    },
    cooldownRemaining: (entity, actionId) => Math.max(0, (w.cooldowns.get(entity)?.get(actionId) ?? 0) - w.clock.tick),
    queryContacts: (volume, phaseMask, filter) => w.spatial.queryContacts(volume, phaseMask, filter, w.tags),
    queryShapeContacts: (shape, originEntity, yaw, phaseMask, filter) =>
      w.spatial.queryShapeContacts(shape, originEntity, yaw, phaseMask, filter, w.tags),
    hasComponent: (name) => w.table.components.has(name),
    hasSystem: (id) => w.systemsById.has(id),
    addComponent(def): void {
      registerComponentDef(w.table, def);
    },
    addSystem(system): void {
      if (w.systemsById.has(system.id)) throw new RangeError(`Duplicate system "${system.id}"`);
      validateSamePhaseOwns([...w.systems, system]);
      w.systemsById.set(system.id, system);
      w.systems.push(system);
      w.systems.sort((a, b) => a.phase - b.phase);
    },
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
      w.table.events.spawnedCount = 0;
      w.table.events.despawnedCount = 0;
      w.table.events.wokenCount = w.clock.wakes.drainDue(w.clock.tick, w.table.events.woken);
      w.winBuf.clear();
      w.intentBuf.clear();
      w.cues.clear();
      w.intents.drainDue(w.clock.tick, dispatchIntent);
      w.actions.advance(w.clock.tick);
      w.winBuf.freezeForSystems();
      w.stats.evaluateAll(w.table.entities, w.table.count);
      for (const system of w.systems) system.run(world);
      w.clock.advance();
    },
    snapshot: () => snapshotTable(w.table, w.clock, w.spatial, w.tags, w.stats, w.actions, w.intents, w.cooldowns),
  };
  return world;
}

export function makeWorld(options: WorldOptions = {}): World {
  const capacity = options.capacity ?? 64;
  if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError(`Invalid World capacity: ${String(capacity)}`);

  const cfg = mergeWorldOptions(options);
  const wakeCapacity = Math.max(capacity, 256);
  const table = makeEntityTable(capacity, wakeCapacity);
  const isAlive = (entity: EntityId): boolean => table.slotByEntity.has(entity);

  const clock = makeSimClock({ fixedDt: options.fixedDt ?? 1 / 60, seed: options.seed ?? 1, wakeCapacity });
  const spatial = makeSpatialFrame(Math.max(capacity, 64));
  const tagGraph = compileTagGraph(cfg.tags, cfg.tagEdges);
  const tags = makeRefTagSet(tagGraph, isAlive);
  const stats = makeStatStore(compileStatGraph(cfg.stats, cfg.statEdges), cfg.stats, isAlive);
  for (const conv of cfg.conversions) stats.addConversion(conv);
  validateWorldTags(tagGraph, cfg.rules, cfg.actions);

  const intents = makeIntentScheduler(compileSequenceGraph(cfg.sequences, cfg.sequenceEdges));
  const winBuf = makeWindowEventBuffer(64);
  const leasePool = makeTagLeasePool(64);
  const hooks = makeWorldHooks(tags, tagGraph, cfg.rules, leasePool, winBuf, isAlive);
  const actions = makeActionRuntime(cfg.actions, hooks, capacity, isAlive);

  const systemsById = new Map<string, SystemDef>();
  const systems: SystemDef[] = [];
  for (const def of cfg.components) registerComponentDef(table, def);
  registerInitialSystems(cfg.systems, systemsById, systems);

  return assembleWorld({
    cfg,
    table,
    clock,
    spatial,
    tagGraph,
    tags,
    stats,
    intents,
    actions,
    systemsById,
    systems,
    cooldowns: new Map<number, Map<string, number>>(),
    winBuf,
    leasePool,
    intentBuf: makeTickIntentBuffer(),
    cues: makeCueQueue(() => clock.tick, capacity),
    isAlive,
  });
}
