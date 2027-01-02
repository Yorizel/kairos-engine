// Internal World helpers (not publicly exported): private Symbol bridges for shuffleSchedule & profileSystems,
// declarative PluginInputBindings (holds/axes), and scoped SystemView facade builders.

import { entityId, type ControllerId, type EntityId, type SimTick } from "../protocol/ids.ts";
import { FNV_OFFSET_BASIS, fnvMixString, fnvMixU32, mixUnordered } from "../protocol/snapshot.ts";
import type { SavedHoldEntry } from "../protocol/state.ts";
import type { CueQueue } from "./_cues.ts";
import type { WindowEventBuffer } from "./_window_leases.ts";
import { findEcsSingleton, hasEcsComponent, requireColumnEntry, runEcsQuery, type EcsStore } from "./_world_ecs.ts";
import type { ActionDef, ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import {
  denseSlot,
  type CatalogKey,
  type ComponentShape,
  type DenseSlot,
  type FieldHandle,
  type ReadonlyNumericColumn,
  type TableKey,
  type WriteNumericColumn,
} from "../protocol/columns.ts";
import type { EffectOp } from "./effects.ts";
import type { EventDef, EventStore, EventView } from "./events.ts";
import type { IntentScheduler } from "./intents.ts";
import type { AxisInputRule, HoldInputRule, ProjectWorldView, ReadonlyActionsView, ReadonlyCueQueue, RestoreWorldView } from "./plugin.ts";
import type { CommandQueue } from "./prefab.ts";
import type { ContactFilter, ContactView, SpatialIndex } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type {
  CueAtOptions,
  SystemActionsView,
  SystemClockView,
  SystemCommandsView,
  SystemDef,
  SystemIntentsView,
  SystemSpatialView,
  SystemStatsView,
  SystemTagsView,
  SystemView,
  TickIntentView,
} from "./system.ts";
import type { RefTagSet, TagGraph } from "./tags.ts";

const SET_GROUPS_SYM: unique symbol = Symbol("kairos.internal.setScheduleGroups");
const PROFILE_HOOK_SYM: unique symbol = Symbol("kairos.internal.profileHook");

export type SystemTimingHook = (sysId: string, run: () => void) => void;

export interface InternalWorldHooks {
  readonly [SET_GROUPS_SYM]: (groups: ReadonlyArray<ReadonlyArray<SystemDef>>) => void;
  readonly [PROFILE_HOOK_SYM]: (hook: SystemTimingHook | undefined) => void;
}

export function attachInternalWorldHooks<T extends object>(
  target: T,
  hooks: {
    readonly setGroups: (groups: ReadonlyArray<ReadonlyArray<SystemDef>>) => void;
    readonly setProfiler: (hook: SystemTimingHook | undefined) => void;
  },
): T {
  Object.defineProperty(target, SET_GROUPS_SYM, { value: hooks.setGroups, enumerable: false, configurable: false, writable: false });
  Object.defineProperty(target, PROFILE_HOOK_SYM, { value: hooks.setProfiler, enumerable: false, configurable: false, writable: false });
  return target;
}

function hasInternalHooks(obj: object): obj is InternalWorldHooks {
  return SET_GROUPS_SYM in obj && PROFILE_HOOK_SYM in obj;
}

export function internalSetWorldGroups(world: object, groups: ReadonlyArray<ReadonlyArray<SystemDef>>): void {
  if (!hasInternalHooks(world)) throw new RangeError("Unknown World instance in internalSetWorldGroups");
  world[SET_GROUPS_SYM](groups);
}

export function internalSetWorldProfiler(world: object, hook: SystemTimingHook | undefined): void {
  if (!hasInternalHooks(world)) throw new RangeError("Unknown World instance in internalSetWorldProfiler");
  world[PROFILE_HOOK_SYM](hook);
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
      let sum = 0;
      let count = 0;
      for (const item of active.values()) {
        if (!tags.isGenerationCurrent(item.entity, item.bit, item.gen)) continue;
        count += 1;
        const itemH = fnvMixU32(
          fnvMixU32(fnvMixString(fnvMixU32(FNV_OFFSET_BASIS, item.controller), item.key), item.entity),
          item.bit,
        );
        sum = mixUnordered(sum, itemH);
      }
      return fnvMixU32(fnvMixU32(h, count), sum);
    },
  };
}

export interface AccessScope {
  readonly sysId: string;
  readonly stepIndex: number;
  readonly writesSet: ReadonlySet<string>;
  readonly readsSet: ReadonlySet<string>;
  readonly writesEventsSet: ReadonlySet<string>;
  readonly readsEventsSet: ReadonlySet<string>;
}

export interface SharedSystemFacades {
  readonly clock: SystemClockView;
  readonly tags: SystemTagsView;
  readonly stats: SystemStatsView;
  readonly intents: SystemIntentsView;
  readonly commands: SystemCommandsView;
  readonly spatial: SystemSpatialView;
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
  readonly emitCue: (id: string, at: CueAtOptions | undefined, scope: AccessScope) => void;
  readonly readLiveRef: (field: FieldHandle<string, "entity">, slot: DenseSlot) => EntityId | 0;
  readonly lookupTable: <T>(key: TableKey<T>) => Readonly<T>;
  readonly lookupCatalog: <T>(key: CatalogKey<T>) => Readonly<Record<string, Readonly<T>>>;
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
    stats: {
      get: (entity, stat) => w.stats.get(entity, stat),
      base: (entity, stat) => w.stats.base(entity, stat),
    },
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
      setStatBase: (entity, stat, value) => { w.commands.setStatBase(entity, stat, value); },
      setModifiers: (entity, owner, mods) => { w.commands.setModifiers(entity, owner, mods); },
    },
    spatial: {
      layersOf: (entity) => w.spatial.layersOf(entity),
    },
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

const EMPTY_CATALOG: Readonly<Record<string, never>> = Object.freeze({});

export function lookupCatalog<T>(token: object, key: CatalogKey<T>): Readonly<Record<string, Readonly<T>>> {
  return key.readFrom(token) ?? EMPTY_CATALOG;
}

export function requireTransformRead(sysId: string, readsSet: ReadonlySet<string>, transformFields: ReadonlyArray<FieldHandle>): void {
  for (const field of transformFields) {
    if (!readsSet.has(field.key)) {
      throw new RangeError(`System "${sysId}" must declare "${field.key}" in reads/writes to perform spatial reads`);
    }
  }
}

export function makeRestoreWorldView(w: RestoreWorldView): RestoreWorldView {
  const view: RestoreWorldView = {
    clock: Object.freeze({
      get tick(): SimTick { return w.clock.tick; },
      get fixedDt(): number { return w.clock.fixedDt; },
      get seed(): number { return w.clock.seed; },
    }),
    tags: Object.freeze<SystemTagsView>({
      has: (e, tag) => w.tags.has(e, tag),
      ticksLeft: (e, tag) => w.tags.ticksLeft(e, tag),
      matches: (e, q) => w.tags.matches(e, q),
      count: (e, tag) => w.tags.count(e, tag),
    }),
    stats: Object.freeze<SystemStatsView>({
      get: (e, stat) => w.stats.get(e, stat),
      base: (e, stat) => w.stats.base(e, stat),
    }),
    get entityCount(): number { return w.entityCount; },
    query: (spec) => w.query(spec),
    read: (field) => w.read(field),
    get: (entity, field) => w.get(entity, field),
    ref: (field, slot) => w.ref(field, slot),
    single: (comp) => w.single(comp),
    table: (key) => w.table(key),
    catalog: (key) => w.catalog(key),
    slotOf: (entity) => w.slotOf(entity),
    entityAt: (slot) => w.entityAt(slot),
    isAlive: (entity) => w.isAlive(entity),
    has: (entity, comp) => w.has(entity, comp),
  };
  return Object.freeze(view);
}

export interface ProjectWorldSource extends RestoreWorldView {
  readonly actions: ActionRuntime;
  readonly cues: CueQueue;
  readonly intents: { readonly possession: { entityOf(controller: ControllerId): EntityId | 0; controllerOf(entity: EntityId): ControllerId | 0 } };
  events<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape>;
}

export function makeProjectWorldView(w: ProjectWorldSource): ProjectWorldView {
  const actions: ReadonlyActionsView = Object.freeze({
    isActive: (e) => w.actions.isActive(e),
    activeAction: (e) => w.actions.activeAction(e),
    activeDef: (e) => w.actions.activeDef(e),
    activeGen: (e) => w.actions.activeGen(e),
    localTick: (e) => w.actions.localTick(e),
    profileOf: (e) => w.actions.profileOf(e),
    compiledAction: (e, actionId) => w.actions.compiledAction(e, actionId),
  });
  const cues: ReadonlyCueQueue = Object.freeze({
    get count(): number { return w.cues.count; },
    cueIdAt: (i) => w.cues.cueIdAt(i),
    keyAt: (i) => w.cues.keyAt(i),
    sourceAt: (i) => w.cues.sourceAt(i),
    targetAt: (i) => w.cues.targetAt(i),
    tickAt: (i) => w.cues.tickAt(i),
    pointXAt: (i) => w.cues.pointXAt(i),
    pointYAt: (i) => w.cues.pointYAt(i),
    pointZAt: (i) => w.cues.pointZAt(i),
    normalXAt: (i) => w.cues.normalXAt(i),
    normalYAt: (i) => w.cues.normalYAt(i),
    normalZAt: (i) => w.cues.normalZAt(i),
    read: (i) => w.cues.read(i),
  });
  const view: ProjectWorldView = {
    ...makeRestoreWorldView(w),
    get entityCount(): number { return w.entityCount; },
    actions,
    cues,
    events: (ev) => w.events(ev),
    entityOf: (ctrl) => w.intents.possession.entityOf(ctrl),
    controllerOf: (ent) => w.intents.possession.controllerOf(ent),
  };
  return Object.freeze(view);
}

export function makeScopedSystemView(w: ScopedViewHost, sys: SystemDef, scope: AccessScope, shared: SharedSystemFacades): SystemView {
  const { writesSet, readsSet, writesEventsSet, readsEventsSet } = scope;
  const scopedActions = makeScopedActions(w, scope);
  return {
    clock: shared.clock, spatial: shared.spatial, tags: shared.tags, tagGraph: w.tagGraph,
    stats: shared.stats, actions: scopedActions, intents: shared.intents, commands: shared.commands,
    windowEvents: w.winBuf.view, tickIntents: w.intentBuf.view,
    get entityCount(): number { return w.store.count; },
    read(field): ReadonlyNumericColumn {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).readView;
    },
    write(field): WriteNumericColumn {
      if (!writesSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot write undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).writeView;
    },
    ref(field, slot): EntityId | 0 {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return w.readLiveRef(field, slot);
    },
    single: (comp) => findEcsSingleton(w.store, comp),
    emit(event, payload): void {
      if (!writesEventsSet.has(event.name)) throw new RangeError(`System "${sys.id}" cannot emit undeclared event "${event.name}"`);
      w.events.emit(event, payload, scope.stepIndex);
    },
    events<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape> {
      if (!readsEventsSet.has(event.name)) throw new RangeError(`System "${sys.id}" cannot read undeclared event "${event.name}"`);
      return w.events.read(event);
    },
    table: (key) => w.lookupTable(key),
    catalog: (key) => w.lookupCatalog(key),
    cue(id, at): void { w.emitCue(id, at, scope); },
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
