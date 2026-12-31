// Internal World helpers (not publicly exported in package.json): private Symbol setSystems bridge for testing/shuffle,
// declarative PluginInputBindings (holds/axes), and scoped SystemView facade builders.

import { entityId, type ControllerId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixString, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedHoldEntry } from "../protocol/state.ts";
import type { ActionDef, ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import type { CueQueue } from "./_cues.ts";
import type { WindowEventBuffer } from "./_window_leases.ts";
import type { EcsStore } from "./_world_ecs.ts";
import { findEcsSingleton, hasEcsComponent, requireColumnEntry, runEcsQuery } from "./_world_ecs.ts";
import { denseSlot, type ComponentShape, type DenseSlot, type FieldHandle, type ReadonlyNumericColumn, type TableKey, type WriteNumericColumn } from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { EventDef, EventStore, EventView } from "./events.ts";
import type { IntentScheduler } from "./intents.ts";
import type { AxisInputRule, HoldInputRule } from "./plugin.ts";
import type { CommandQueue } from "./prefab.ts";
import type { ContactFilter, ContactView, SpatialIndex } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type {
  SystemActionsView, SystemClockView, SystemCommandsView, SystemCuesView, SystemDef,
  SystemIntentsView, SystemSpatialView, SystemStatsView, SystemTagsView, SystemView, TickIntentView,
} from "./system.ts";
import type { RefTagSet, TagGraph } from "./tags.ts";

const SET_SYSTEMS_SYM: unique symbol = Symbol("kairos.internal.setSystems");

export interface InternalSystemsHost {
  readonly [SET_SYSTEMS_SYM]: (ordered: ReadonlyArray<SystemDef>) => void;
}

export function attachInternalSystemSetter<T extends object>(
  target: T,
  setter: (ordered: ReadonlyArray<SystemDef>) => void,
): T {
  Object.defineProperty(target, SET_SYSTEMS_SYM, { value: setter, enumerable: false, configurable: false, writable: false });
  return target;
}

function hasSystemSetter(obj: object): obj is InternalSystemsHost {
  return SET_SYSTEMS_SYM in obj;
}

export function internalSetWorldSystems(world: object, ordered: ReadonlyArray<SystemDef>): void {
  if (!hasSystemSetter(world)) throw new RangeError("Unknown World instance in internalSetWorldSystems");
  world[SET_SYSTEMS_SYM](ordered);
}

export interface CompiledInputs {
  readonly holdsByAction: ReadonlyMap<string, ReadonlyArray<HoldInputRule>>;
  readonly axesById: ReadonlyMap<string, ReadonlyArray<AxisInputRule>>;
  readonly allAxisFields: ReadonlyArray<FieldHandle>;
}

export function compilePluginInputs(
  holds: ReadonlyArray<HoldInputRule>,
  axes: ReadonlyArray<AxisInputRule>,
): CompiledInputs {
  const holdsByAction = new Map<string, HoldInputRule[]>();
  for (const h of holds) {
    const list = holdsByAction.get(h.action);
    if (list === undefined) holdsByAction.set(h.action, [h]);
    else list.push(h);
  }
  const axesById = new Map<string, AxisInputRule[]>();
  const axisFieldMap = new Map<string, FieldHandle>();
  for (const a of axes) {
    const list = axesById.get(a.axisId);
    if (list === undefined) axesById.set(a.axisId, [a]);
    else list.push(a);
    axisFieldMap.set(a.x.key, a.x);
    if (a.y !== undefined) axisFieldMap.set(a.y.key, a.y);
    if (a.magnitude !== undefined) axisFieldMap.set(a.magnitude.key, a.magnitude);
  }
  return { holdsByAction, axesById, allAxisFields: Array.from(axisFieldMap.values()) };
}

interface ActiveHold {
  readonly controller: ControllerId;
  readonly key: string;
  readonly entity: EntityId;
  readonly bit: number;
  readonly gen: number;
}

export interface HoldPressSpec {
  readonly controller: ControllerId;
  readonly action: string;
  readonly entity: EntityId;
  readonly tag: string;
  readonly acquire: (e: EntityId, t: string) => number;
  readonly graph: TagGraph;
  readonly tags: RefTagSet;
}

export interface HoldTracker {
  press(spec: HoldPressSpec): void;
  release(controller: ControllerId, action: string, tags: RefTagSet): void;
  releaseController(controller: ControllerId, tags: RefTagSet): void;
  releaseEntity(entity: EntityId, tags: RefTagSet): void;
  save(): ReadonlyArray<SavedHoldEntry>;
  load(entries: ReadonlyArray<SavedHoldEntry>): void;
  hashState(h: number, tags: RefTagSet): number;
}

const holdKey = (c: ControllerId, action: string, bit: number): string => `${String(c)}\u0000${action}\u0000${String(bit)}`;

export function makeHoldTracker(): HoldTracker {
  const active = new Map<string, ActiveHold>();

  function drop(k: string, item: ActiveHold, tags: RefTagSet): void {
    active.delete(k);
    tags.releaseBit(item.entity, item.bit, item.gen);
  }

  return {
    press(spec): void {
      const bit = spec.graph.bitOf(spec.tag);
      const k = holdKey(spec.controller, spec.action, bit);
      const existing = active.get(k);
      if (existing !== undefined) {
        if (existing.entity === spec.entity && spec.tags.isGenerationCurrent(existing.entity, existing.bit, existing.gen)) return;
        drop(k, existing, spec.tags);
      }
      const gen = spec.acquire(spec.entity, spec.tag);
      if (gen === -1) return;
      active.set(k, { controller: spec.controller, key: spec.action, entity: spec.entity, bit, gen });
    },
    release(controller, action, tags): void {
      for (const [k, item] of Array.from(active.entries())) {
        if (item.controller === controller && item.key === action) drop(k, item, tags);
      }
    },
    releaseController(controller, tags): void {
      for (const [k, item] of Array.from(active.entries())) {
        if (item.controller === controller) drop(k, item, tags);
      }
    },
    releaseEntity(entity, tags): void {
      for (const [k, item] of Array.from(active.entries())) {
        if (item.entity === entity) drop(k, item, tags);
      }
    },
    save(): ReadonlyArray<SavedHoldEntry> {
      return Array.from(active.values()).map((item) => ({
        controller: item.controller, key: item.key, entity: item.entity, bit: item.bit, gen: item.gen,
      }));
    },
    load(entries): void {
      active.clear();
      for (const item of entries) active.set(holdKey(item.controller, item.key, item.bit), { ...item });
    },
    hashState(h, tags): number {
      const acc = { sum: 0, count: 0 };
      for (const item of active.values()) {
        if (!tags.isGenerationCurrent(item.entity, item.bit, item.gen)) continue;
        acc.count += 1;
        const itemH = fnvMixU32(
          fnvMixU32(fnvMixString(fnvMixU32(FNV_OFFSET_BASIS, item.controller), item.key), item.entity),
          item.bit,
        );
        acc.sum = mixUnordered(acc.sum, itemH);
      }
      return fnvMixU32(fnvMixU32(h, acc.count), acc.sum);
    },
  };
}

export interface AccessScope {
  readonly sysId: string;
  readonly phase: number;
  readonly ownsSet: ReadonlySet<string>;
  readonly readsSet: ReadonlySet<string>;
  readonly ownsEventsSet: ReadonlySet<string>;
  readonly readsEventsSet: ReadonlySet<string>;
}

export interface SharedSystemFacades {
  readonly clock: SystemClockView;
  readonly tags: SystemTagsView;
  readonly stats: SystemStatsView;
  readonly intents: SystemIntentsView;
  readonly commands: SystemCommandsView;
  readonly cues: SystemCuesView;
}

export interface ScopedViewHost {
  readonly store: EcsStore;
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tagGraph: TagGraph;
  readonly tags: RefTagSet;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly commands: CommandQueue;
  readonly cues: CueQueue;
  readonly events: EventStore;
  readonly winBuf: WindowEventBuffer;
  readonly intentBuf: { readonly view: TickIntentView };
  readonly tableToken: object;
  readonly isAlive: (entity: EntityId) => boolean;
  readonly canStart: (entity: EntityId, actionId: string) => boolean;
  readonly tryStart: (entity: EntityId, actionId: string, tick: SimTick, scope: AccessScope) => boolean;
  readonly checkEffects: (effects: ReadonlyArray<EffectOp>, scope: AccessScope) => void;
  readonly applyEffects: (source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>, extraTags: ReadonlyArray<string> | undefined, scope: AccessScope) => void;
  readonly emitWindowContacts: (entity: EntityId, windowIndex: number, mask: number, filter: ContactFilter | undefined, scope: AccessScope) => ContactView;
  readonly readLiveRef: (field: FieldHandle<string, "entity">, slot: DenseSlot) => EntityId | 0;
  readonly lookupTable: <T>(key: TableKey<T>) => Readonly<T>;
  readonly requireTransformRead: (sysId: string, readsSet: ReadonlySet<string>) => void;
}

export function makeSharedSystemFacades(w: ScopedViewHost): SharedSystemFacades {
  return {
    clock: {
      get tick(): SimTick { return w.clock.tick; },
      get fixedDt(): number { return w.clock.fixedDt; },
      get seed(): number { return w.clock.seed; },
      stream: (name) => w.clock.stream(name),
    },
    tags: {
      has: (entity, tag) => w.tags.has(entity, tag),
      ticksLeft: (entity, tag) => w.tags.ticksLeft(entity, tag),
      matches: (entity, query) => w.tags.matches(entity, query),
      count: (entity, tag) => w.tags.count(entity, tag),
    },
    stats: { get: (entity, stat) => w.stats.get(entity, stat) },
    intents: {
      possession: {
        entityOf: (controller) => w.intents.possession.entityOf(controller),
        controllerOf: (entity) => w.intents.possession.controllerOf(entity),
      },
      push: (envelope) => { w.intents.push(envelope); },
    },
    commands: {
      spawn: (prefabId, opts) => { w.commands.spawn(prefabId, opts); },
      despawn: (entity) => { w.commands.despawn(entity); },
      attach: (entity, component) => { w.commands.attach(entity, component); },
      detach: (entity, component) => { w.commands.detach(entity, component); },
      addTag: (entity, tag, opts) => { w.commands.addTag(entity, tag, opts); },
      removeTag: (entity, tag) => { w.commands.removeTag(entity, tag); },
      setProfile: (entity, profile) => { w.commands.setProfile(entity, profile); },
    },
    cues: {
      get count(): number { return w.cues.count; },
      emit: (spec) => { w.cues.emit(spec); },
      emitContactAt: (binding, source, contacts, contactIndex, key) => { w.cues.emitContactAt(binding, source, contacts, contactIndex, key); },
      cueIdAt: (index) => w.cues.cueIdAt(index),
      sourceAt: (index) => w.cues.sourceAt(index),
      targetAt: (index) => w.cues.targetAt(index),
    },
  };
}

function makeScopedSpatial(w: ScopedViewHost): SystemSpatialView {
  return {
    phaseOf: (entity) => w.spatial.phaseOf(entity),
  };
}

function makeScopedActions(w: ScopedViewHost, scope: AccessScope): SystemActionsView {
  return {
    profileOf: (entity) => w.actions.profileOf(entity),
    compiledAction: (entity, actionId): ActionDef | undefined => w.actions.compiledAction(entity, actionId),
    canStart: (entity, actionId) => w.canStart(entity, actionId),
    tryStart: (entity, actionId, tick) => w.tryStart(entity, actionId, tick ?? w.clock.tick, scope),
    start(entity, actionId, tick): void {
      w.checkEffects(w.actions.compiledAction(entity, actionId)?.effects ?? [], scope);
      w.actions.start(entity, actionId, tick);
    },
    cancel: (entity, tick) => { w.actions.cancel(entity, tick); },
    isActive: (entity) => w.actions.isActive(entity),
    activeAction: (entity) => w.actions.activeAction(entity),
    activeDef: (entity) => w.actions.activeDef(entity),
    activeGen: (entity) => w.actions.activeGen(entity),
    localTick: (entity) => w.actions.localTick(entity),
    recordWindowTarget: (entity, windowIndex, target) => w.actions.recordWindowTarget(entity, windowIndex, target),
  };
}

export function lookupTable<T>(token: object, key: TableKey<T>): Readonly<T> {
  const found = key.readFrom(token);
  if (found === undefined) throw new RangeError(`Unknown static table "${key.id}"`);
  return found;
}

export function requireTransformRead(sysId: string, readsSet: ReadonlySet<string>, transformFields: ReadonlyArray<FieldHandle>): void {
  for (const field of transformFields) {
    if (!readsSet.has(field.key)) {
      throw new RangeError(`System "${sysId}" must declare "${field.key}" in reads/owns to perform spatial reads`);
    }
  }
}

export function makeScopedSystemView(w: ScopedViewHost, sys: SystemDef, scope: AccessScope, shared: SharedSystemFacades): SystemView {
  const { ownsSet, readsSet, ownsEventsSet, readsEventsSet } = scope;
  const scopedSpatial = makeScopedSpatial(w);
  const scopedActions = makeScopedActions(w, scope);
  return {
    clock: shared.clock, spatial: scopedSpatial, tags: shared.tags, tagGraph: w.tagGraph,
    stats: shared.stats, actions: scopedActions, intents: shared.intents, commands: shared.commands,
    windowEvents: w.winBuf.view, tickIntents: w.intentBuf.view, cues: shared.cues,
    get entityCount(): number { return w.store.count; },
    read(field): ReadonlyNumericColumn {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).readView;
    },
    write(field): WriteNumericColumn {
      if (!ownsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot write undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).writeView;
    },
    ref(field, slot): EntityId | 0 {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return w.readLiveRef(field, slot);
    },
    single: (comp) => findEcsSingleton(w.store, comp),
    emit(event, payload): void {
      if (!ownsEventsSet.has(event.name)) throw new RangeError(`System "${sys.id}" cannot emit undeclared event "${event.name}"`);
      w.events.emit(event, payload, scope.phase);
    },
    events<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape> {
      if (!readsEventsSet.has(event.name)) throw new RangeError(`System "${sys.id}" cannot read undeclared event "${event.name}"`);
      return w.events.read(event);
    },
    table: (key) => w.lookupTable(key),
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
    queryEntityContacts(origin, shape, mask, filter): ContactView {
      w.requireTransformRead(sys.id, readsSet);
      return w.spatial.queryEntityContacts(origin, shape, mask, filter, w.tags);
    },
    applyEffects(source, target, effects, extraTargetTags): void {
      w.applyEffects(source, target, effects, extraTargetTags, scope);
    },
    emitWindowContacts(entity, windowIndex, mask, filter): ContactView {
      w.requireTransformRead(sys.id, readsSet);
      return w.emitWindowContacts(entity, windowIndex, mask, filter, scope);
    },
  };
}
