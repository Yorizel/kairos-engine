// kairos/sim/world — 1 synchronous World: unified ECS, timed tags, minimal ActionDef, 5-op effects, Prefab, inter-phase CommandQueue, declarative cues & bufferTicks.

import { cueBinding } from "../protocol/cue.ts";
import { entityId, isControllerId, type ControllerId, type EntityId } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { SpatialVolume, Vec3, VolumeShape } from "../protocol/volume.ts";
import { makeCueQueue, type CueEmitSpec, type CueQueue } from "./_cues.ts";
import { saturateColumnValue } from "./_storage.ts";
import { makeTagLeasePool, makeTimedTagPool, makeWindowEventBuffer, type WindowEventPhase, type WindowEventView } from "./_window_leases.ts";
import {
  attachEcsComponent, buildEcsSnapshot, detachEcsComponent, hasEcsComponent, makeEcsStore,
  makeTickIntentBuffer, registerEcsComponent, requireColumnEntry, resetEcsQueryArena, runEcsQuery,
  spawnEcsEntity, swapRemoveEcsEntity, type EcsStore,
} from "./_world_ecs.ts";
import { mergePlugins, registerSystems, validateOrderedSystems, validateProfileRefs, validateWorldDefinitions, type WorldRefEnv } from "./_world_merge.ts";
import { makeActionRuntime, type ActionDef, type ActionRuntime, type ActiveWindow, type CompiledProfile, type WindowHooks } from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import { denseSlot, Transform, type AnyComponentDef, type DenseSlot, type FieldHandle, type ReadonlyNumericColumn, type WriteNumericColumn } from "./columns.ts";
import { evalLinearValue, type EffectOp } from "./effects.ts";
import { makeIntentScheduler, type IntentScheduler } from "./intents.ts";
import type { PluginCueRule, PluginDef } from "./plugin.ts";
import { makeCommandQueue, type CommandQueue, type PrefabDef, type SpawnOptions, type WorldCommand } from "./prefab.ts";
import { makeSpatialIndex, type ContactFilter, type ContactView, type SpatialIndex } from "./spatial.ts";
import { compileStatGraph, makeStatStore, type StatStore } from "./stats.ts";
import type { AddTagOptions, EntityQuerySpec, EntityQueryView, SystemDef, SystemView, TickEvents, TickIntentView } from "./system.ts";
import { canAddTag, compileTagGraph, makeRefTagSet, type InteractionRule, type RefTagSet, type TagGraph, type TagLease } from "./tags.ts";

export type { CueEmitSpec, CueQueue, WindowEventPhase, WindowEventView };

export interface WorldOptions {
  readonly plugins?: ReadonlyArray<PluginDef>;
  readonly capacity?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
  readonly defaultBufferTicks?: number;
}

export interface World {
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tags: RefTagSet;
  readonly tagGraph: TagGraph;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly commands: CommandQueue;
  readonly events: TickEvents;
  readonly windowEvents: WindowEventView;
  readonly tickIntents: TickIntentView;
  readonly cues: CueQueue;
  readonly entityCount: number;
  readonly capacity: number;
  spawn(): EntityId;
  spawnPrefab(prefabId: string, opts?: SpawnOptions): EntityId;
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
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  setSystems(ordered: ReadonlyArray<SystemDef>): void;
  systems(): ReadonlyArray<SystemDef>;
  addTag(entity: EntityId, tag: string, opts?: AddTagOptions): TagLease | undefined;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  applyEffects(source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>): void;
  emitWindowContacts(entity: EntityId, windowIndex: number, phaseMask: PhaseMask, filter?: ContactFilter): number;
  possess(controller: ControllerId, entity: EntityId): void;
  step(): void;
  snapshot(): ReadonlySnapshot;
}

const ACTION_LEASE_SCOPE = -1;
const PROFILE_LEASE_SCOPE = -2;

interface AccessScope {
  readonly sysId: string;
  readonly ownsSet: ReadonlySet<string>;
  readonly readsSet: ReadonlySet<string>;
}

interface WorldInternals {
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly cueRules: ReadonlyArray<PluginCueRule>;
  readonly prefabsById: ReadonlyMap<string, PrefabDef>;
  readonly refEnv: WorldRefEnv;
  readonly defaultBufferTicks: number;
  readonly store: EcsStore;
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tagGraph: TagGraph;
  readonly tags: RefTagSet;
  readonly stats: StatStore;
  readonly intents: IntentScheduler;
  readonly commands: CommandQueue;
  readonly actions: ActionRuntime;
  readonly systemsById: Map<string, SystemDef>;
  readonly systems: SystemDef[];
  readonly scopedViews: Map<string, SystemView>;
  readonly scopedMap: Map<string, AccessScope>;
  readonly profileModIds: Map<number, number[]>;
  readonly actionModIds: Map<number, number[]>;
  readonly winBuf: ReturnType<typeof makeWindowEventBuffer>;
  readonly leasePool: ReturnType<typeof makeTagLeasePool>;
  readonly timedTags: ReturnType<typeof makeTimedTagPool>;
  readonly intentBuf: ReturnType<typeof makeTickIntentBuffer>;
  readonly cues: CueQueue;
  readonly posBuf: Float64Array;
  readonly isAlive: (entity: EntityId) => boolean;
  currentScope: AccessScope | undefined;
}

function hasAllTransformReads(readsSet: ReadonlySet<string>): boolean {
  for (const field of Transform.fieldList) {
    if (!readsSet.has(field.key)) return false;
  }
  return true;
}

function requireTransformRead(sysId: string, readsSet: ReadonlySet<string>): void {
  for (const field of Transform.fieldList) {
    if (!readsSet.has(field.key)) {
      throw new RangeError(`System "${sysId}" must declare "${field.key}" in reads/owns to perform spatial reads`);
    }
  }
}

function readSafePoint(w: WorldInternals, entity: EntityId, scope?: AccessScope): Vec3 {
  const effective = scope ?? w.currentScope;
  if (effective !== undefined && !hasAllTransformReads(effective.readsSet)) return { x: 0, y: 0, z: 0 };
  w.spatial.worldPosition(entity, w.posBuf);
  return { x: w.posBuf[0] ?? 0, y: w.posBuf[1] ?? 0, z: w.posBuf[2] ?? 0 };
}

function emitDeclarativeCues(
  w: WorldInternals,
  trigger: "on_window" | "on_tag_enter",
  matchKey: string,
  source: EntityId,
  scope?: AccessScope,
): void {
  for (const rule of w.cueRules) {
    if (rule.on !== trigger) continue;
    if (rule.key !== "*" && rule.key !== matchKey) continue;
    w.cues.emit({
      binding: cueBinding(trigger, matchKey, rule.cueId, rule.socket),
      source,
      point: readSafePoint(w, source, scope),
      key: matchKey,
    });
  }
}

function emitContactCues(
  w: WorldInternals,
  ids: { readonly actionId: string; readonly winKey: string; readonly source: EntityId },
  contacts: ContactView,
  contactIndex: number,
): void {
  for (const rule of w.cueRules) {
    if (rule.on !== "on_contact") continue;
    if (rule.key !== "*" && rule.key !== ids.actionId && rule.key !== ids.winKey) continue;
    w.cues.emitContactAt(cueBinding("on_contact", ids.actionId, rule.cueId, rule.socket), ids.source, contacts, contactIndex);
  }
}

function runCancelRules(w: WorldInternals, entity: EntityId): void {
  w.tags.applyRules(entity, w.rules, (targetBit) => {
    const ctrl = w.intents.possession.controllerOf(entity);
    if (ctrl !== 0) w.intents.clearBuffer(ctrl);
    // Only action (-1) and window (>= 0) scopes cancel the active action; PROFILE_LEASE_SCOPE (-2) never kills unrelated actions!
    if (w.leasePool.hasImplied(entity, targetBit, (b, t) => w.tagGraph.implies(b, t), ACTION_LEASE_SCOPE)) {
      w.actions.cancel(entity, w.clock.tick);
    }
  });
}

function addTagWithRules(
  w: WorldInternals,
  entity: EntityId,
  tag: string,
  opts?: AddTagOptions,
  scope?: AccessScope,
): TagLease | undefined {
  if (!w.isAlive(entity)) throw new RangeError(`Cannot add tag "${tag}" to dead entity ${String(entity)}`);
  const ticks = opts?.ticks;
  if (ticks !== undefined && (!Number.isInteger(ticks) || ticks <= 0)) {
    throw new RangeError(`Invalid tag ticks: ${String(ticks)}`);
  }
  if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.rules)) return undefined;
  const wasPresent = w.tags.has(entity, tag);
  const bit = w.tagGraph.bitOf(tag);
  const gen = w.tags.acquireBit(entity, bit);
  let revoked = false;
  const timerId =
    ticks === undefined
      ? 0
      : w.timedTags.schedule(entity, bit, gen, w.clock.tick + ticks, () => {
          revoked = true;
        });

  runCancelRules(w, entity);
  if (!wasPresent && w.tags.has(entity, tag)) emitDeclarativeCues(w, "on_tag_enter", tag, entity, scope);

  return {
    entity,
    tag,
    get revoked(): boolean {
      return revoked || !w.tags.isGenerationCurrent(entity, bit, gen);
    },
    revoke(): void {
      if (revoked) return;
      revoked = true;
      if (timerId !== 0) w.timedTags.cancel(timerId);
      w.tags.releaseBit(entity, bit, gen);
    },
  };
}

function applyProfileToEntity(w: WorldInternals, entity: EntityId, profile: CompiledProfile | undefined, scope?: AccessScope): void {
  if (!w.isAlive(entity)) throw new RangeError(`Cannot set profile on dead entity ${String(entity)}`);
  if (profile !== undefined) validateProfileRefs(profile, w.refEnv);

  const prevIds = w.profileModIds.get(entity);
  if (prevIds !== undefined) {
    for (const id of prevIds) w.stats.removeModifierById(entity, id);
    w.profileModIds.delete(entity);
  }
  w.leasePool.revokeScope(entity, PROFILE_LEASE_SCOPE, w.tags);
  w.actions.setProfile(entity, profile);

  if (profile === undefined) return;
  if (profile.passiveModifiers.length > 0) {
    const ids: number[] = [];
    for (const mod of profile.passiveModifiers) ids.push(w.stats.addModifier(entity, mod));
    w.profileModIds.set(entity, ids);
  }
  for (const tag of profile.passiveTags) {
    if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.rules)) continue;
    const wasPresent = w.tags.has(entity, tag);
    const bit = w.tagGraph.bitOf(tag);
    const gen = w.tags.acquireBit(entity, bit);
    runCancelRules(w, entity);
    if (w.tags.has(entity, tag)) {
      w.leasePool.push(entity, PROFILE_LEASE_SCOPE, bit, gen);
      if (!wasPresent) emitDeclarativeCues(w, "on_tag_enter", tag, entity, scope);
    }
  }
}

function applyPrefabComponents(w: WorldInternals, entity: EntityId, slot: DenseSlot, prefab: PrefabDef): void {
  for (const spec of prefab.components ?? []) {
    attachEcsComponent(w.store, entity, spec.component);
    const vals = spec.values;
    if (vals === undefined) continue;
    for (const field of spec.component.fieldList) {
      const val = vals[field.field];
      if (val !== undefined) requireColumnEntry(w.store, field).writeView.set(slot, val);
    }
  }
}

function applySpawnPose(w: WorldInternals, slot: DenseSlot, opts: SpawnOptions | undefined): void {
  if (opts === undefined) return;
  if (opts.x !== undefined) requireColumnEntry(w.store, Transform.fields.x).writeView.set(slot, opts.x);
  if (opts.y !== undefined) requireColumnEntry(w.store, Transform.fields.y).writeView.set(slot, opts.y);
  if (opts.z !== undefined) requireColumnEntry(w.store, Transform.fields.z).writeView.set(slot, opts.z);
  if (opts.yaw !== undefined) requireColumnEntry(w.store, Transform.fields.yaw).writeView.set(slot, opts.yaw);
}

function spawnFromPrefab(w: WorldInternals, prefabId: string, opts?: SpawnOptions): EntityId {
  const prefab = w.prefabsById.get(prefabId);
  if (prefab === undefined) throw new RangeError(`Unknown Prefab id "${prefabId}"`);
  const entity = spawnEcsEntity(w.store, w.stats);
  const slot = denseSlot(w.store.slotByEntity.get(entity) ?? 0);
  // Apply prefab component defaults FIRST so explicit SpawnOptions pose always wins!
  applyPrefabComponents(w, entity, slot, prefab);
  applySpawnPose(w, slot, opts);
  if (prefab.ownerField !== undefined && opts?.owner !== undefined) {
    requireColumnEntry(w.store, prefab.ownerField).writeView.set(slot, opts.owner);
  }
  if (prefab.phase !== undefined) w.spatial.setPhase(entity, prefab.phase);
  for (const [statName, base] of Object.entries(prefab.stats ?? {})) w.stats.setBase(entity, statName, base);
  for (const mod of prefab.modifiers ?? []) w.stats.addModifier(entity, mod);
  for (const tagSpec of prefab.tags ?? []) {
    if (typeof tagSpec === "string") addTagWithRules(w, entity, tagSpec);
    else addTagWithRules(w, entity, tagSpec.tag, { ticks: tagSpec.ticks });
  }
  if (prefab.profile !== undefined) applyProfileToEntity(w, entity, prefab.profile);
  return entity;
}

function checkEffectScope(effect: EffectOp, scope: AccessScope | undefined): void {
  if (scope === undefined) return;
  if ((effect.op === "add" || effect.op === "max") && !scope.ownsSet.has(effect.field.key)) {
    throw new RangeError(`System "${scope.sysId}" cannot write undeclared field "${effect.field.key}" via EffectOp`);
  }
  if (effect.op === "spawn" || effect.op === "cue") requireTransformRead(scope.sysId, scope.readsSet);
}

function applyNumericEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: Extract<EffectOp, { readonly op: "add" | "max" }>,
): void {
  const receiver = effect.target === "source" ? source : target;
  const slot = w.store.slotByEntity.get(receiver);
  if (slot === undefined) return;
  const ds = denseSlot(slot);
  const col = requireColumnEntry(w.store, effect.field).writeView;
  const val = evalLinearValue(effect.value, w.stats, source, target);
  const next = effect.op === "add" ? col.get(ds) + val : Math.max(col.get(ds), val);
  col.set(ds, saturateColumnValue(col.kind, next));
}

function applySpawnEffect(w: WorldInternals, source: EntityId, effect: Extract<EffectOp, { readonly op: "spawn" }>): void {
  w.spatial.worldPosition(source, w.posBuf);
  const slot = w.store.slotByEntity.get(source);
  const yaw = slot === undefined ? 0 : w.store.transformAccess.readYaw(slot);
  const count = effect.count ?? 1;
  const ox = effect.offset?.x ?? 0;
  const oy = effect.offset?.y ?? 0;
  const oz = effect.offset?.z ?? 0;
  for (let i = 0; i < count; i += 1) {
    w.commands.spawn(effect.prefabId, {
      x: (w.posBuf[0] ?? 0) + ox,
      y: (w.posBuf[1] ?? 0) + oy,
      z: (w.posBuf[2] ?? 0) + oz,
      yaw,
      owner: source,
    });
  }
}

function applyCueEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: Extract<EffectOp, { readonly op: "cue" }>,
): void {
  w.spatial.worldPosition(target, w.posBuf);
  w.cues.emit({
    binding: cueBinding("on_event", effect.key ?? effect.cueId, effect.cueId, effect.socket),
    source,
    target,
    point: { x: w.posBuf[0] ?? 0, y: w.posBuf[1] ?? 0, z: w.posBuf[2] ?? 0 },
  });
}

function applyOneEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: EffectOp,
  scope?: AccessScope,
): void {
  checkEffectScope(effect, scope);
  if (!w.isAlive(source) || !w.isAlive(target)) return;
  if (effect.when !== undefined && !w.tags.matches(target, effect.when)) return;

  switch (effect.op) {
    case "add":
    case "max":
      applyNumericEffect(w, source, target, effect);
      return;
    case "tag":
      addTagWithRules(
        w,
        effect.target === "source" ? source : target,
        effect.tag,
        effect.ticks === undefined ? undefined : { ticks: effect.ticks },
        scope,
      );
      return;
    case "spawn":
      applySpawnEffect(w, source, effect);
      return;
    case "cue":
      applyCueEffect(w, source, target, effect);
  }
}

interface EmitWindowOpts {
  readonly entity: EntityId;
  readonly windowIndex: number;
  readonly phaseMask: PhaseMask;
  readonly filter?: ContactFilter;
  readonly scope?: AccessScope;
}

function emitWindowContactsFor(w: WorldInternals, opts: EmitWindowOpts): number {
  // Always read the actual in-flight ActionDef so mid-action setProfile() never corrupts running windows!
  const action = w.actions.activeDef(opts.entity);
  const win = action?.windows[opts.windowIndex];
  if (action === undefined || win?.volume === undefined) return 0;

  const mergedFilter: ContactFilter = { excludeSource: opts.entity, ...opts.filter };
  const contacts = w.spatial.queryEntityContacts(opts.entity, win.volume, opts.phaseMask, mergedFilter, w.tags);
  let emitted = 0;
  for (let i = 0; i < contacts.count; i += 1) {
    const target = contacts.targetAt(i);
    if (!w.actions.recordWindowTarget(opts.entity, opts.windowIndex, target)) continue;
    emitted += 1;
    for (const ef of win.effects) applyOneEffect(w, opts.entity, target, ef, opts.scope);
    emitContactCues(w, { actionId: action.id, winKey: win.key, source: opts.entity }, contacts, i);
  }
  return emitted;
}

function canStartAction(w: WorldInternals, entity: EntityId, action: ActionDef): boolean {
  if (action.gate !== undefined && !w.tags.matches(entity, action.gate)) return false;
  const current = w.actions.activeAction(entity);
  return current === undefined || current !== action.id;
}

function tryStartDiscreteIntent(w: WorldInternals, envelope: IntentEnvelope): boolean {
  const possessed = w.intents.possession.entityOf(envelope.controller);
  if (possessed === 0 || !w.isAlive(possessed) || envelope.intent.kind !== "discrete" || !envelope.intent.pressed) {
    return false;
  }
  const compiled = w.actions.compiledAction(possessed, envelope.intent.actionId);
  if (compiled === undefined || !canStartAction(w, possessed, compiled)) return false;
  w.intents.clearBuffer(envelope.controller);
  w.actions.start(possessed, compiled.id, w.clock.tick);
  return true;
}

function applyWorldIntent(w: WorldInternals, envelope: IntentEnvelope): void {
  const started = tryStartDiscreteIntent(w, envelope);
  if (!started && envelope.intent.kind === "discrete" && envelope.intent.pressed) {
    const possessed = w.intents.possession.entityOf(envelope.controller);
    const known = possessed !== 0 && w.isAlive(possessed) && w.actions.compiledAction(possessed, envelope.intent.actionId) !== undefined;
    const bufTicks = envelope.bufferTicks ?? w.defaultBufferTicks;
    if (known && bufTicks > 0) w.intents.buffer(envelope, w.clock.tick + bufTicks);
  }
  w.intentBuf.push(envelope, started);
}

function executeCommand(w: WorldInternals, cmd: WorldCommand): void {
  switch (cmd.kind) {
    case "spawn":
      spawnFromPrefab(w, cmd.prefabId, cmd.opts);
      return;
    case "despawn":
      if (w.isAlive(cmd.entity)) despawnFromWorld(w, cmd.entity);
      return;
    case "attach":
      if (w.isAlive(cmd.entity)) attachEcsComponent(w.store, cmd.entity, cmd.component);
      return;
    case "detach":
      if (w.isAlive(cmd.entity)) detachEcsComponent(w.store, cmd.entity, cmd.component);
      return;
    case "addTag":
      if (w.isAlive(cmd.entity)) addTagWithRules(w, cmd.entity, cmd.tag, cmd.ticks === undefined ? undefined : { ticks: cmd.ticks });
      return;
    case "setProfile":
      if (w.isAlive(cmd.entity)) applyProfileToEntity(w, cmd.entity, cmd.profile);
  }
}

function flushCommands(w: WorldInternals): void {
  if (w.commands.count === 0) return;
  w.commands.drain((cmd) => executeCommand(w, cmd));
}

function makeScopedSpatial(spatial: SpatialIndex, scope: AccessScope): SpatialIndex {
  return {
    setSocket: (entity, socket, offset) => { spatial.setSocket(entity, socket, offset); },
    worldPosition(entity, out): void { requireTransformRead(scope.sysId, scope.readsSet); spatial.worldPosition(entity, out); },
    socketPosition(entity, socket, out): void { requireTransformRead(scope.sysId, scope.readsSet); spatial.socketPosition(entity, socket, out); },
    setPhase: (entity, mask) => { spatial.setPhase(entity, mask); },
    phaseOf: (entity) => spatial.phaseOf(entity),
    remove: (entity) => { spatial.remove(entity); },
    resetContacts: () => { spatial.resetContacts(); },
    queryContacts(volume, phaseMask, filter, tags): ContactView {
      requireTransformRead(scope.sysId, scope.readsSet);
      return spatial.queryContacts(volume, phaseMask, filter, tags);
    },
    queryEntityContacts(originEntity, shape, phaseMask, filter, tags): ContactView {
      requireTransformRead(scope.sysId, scope.readsSet);
      return spatial.queryEntityContacts(originEntity, shape, phaseMask, filter, tags);
    },
    hashState: (h, scratch) => spatial.hashState(h, scratch),
  };
}

function makeScopedActions(w: WorldInternals, scope: AccessScope): ActionRuntime {
  return {
    defaultProfile: w.actions.defaultProfile,
    setProfile(entity, profile): void {
      applyProfileToEntity(w, entity, profile, scope);
    },
    profileOf: (entity) => w.actions.profileOf(entity),
    compiledAction: (entity, actionId) => w.actions.compiledAction(entity, actionId),
    start(entity, actionId, tick): void {
      const compiled = w.actions.compiledAction(entity, actionId);
      if (compiled !== undefined) {
        for (const ef of compiled.effects) checkEffectScope(ef, scope);
      }
      w.actions.start(entity, actionId, tick);
    },
    cancel: (entity, tick) => { w.actions.cancel(entity, tick); },
    advance: (tick) => { w.actions.advance(tick); },
    isActive: (entity) => w.actions.isActive(entity),
    activeAction: (entity) => w.actions.activeAction(entity),
    activeDef: (entity) => w.actions.activeDef(entity),
    activeGen: (entity) => w.actions.activeGen(entity),
    recordWindowTarget: (entity, windowIndex, target) => w.actions.recordWindowTarget(entity, windowIndex, target),
    hashState: (h, entities, scratch) => w.actions.hashState(h, entities, scratch),
  };
}

function makeScopedSystemView(w: WorldInternals, sys: SystemDef, scope: AccessScope): SystemView {
  const { ownsSet, readsSet } = scope;
  const scopedSpatial = makeScopedSpatial(w.spatial, scope);
  const scopedActions = makeScopedActions(w, scope);

  return {
    clock: w.clock,
    spatial: scopedSpatial,
    tags: w.tags,
    tagGraph: w.tagGraph,
    stats: w.stats,
    actions: scopedActions,
    intents: w.intents,
    commands: w.commands,
    events: w.store.events,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: w.cues,
    get entityCount(): number { return w.store.count; },
    read(field): ReadonlyNumericColumn {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).readView;
    },
    write(field): WriteNumericColumn {
      if (!ownsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot write undeclared field "${field.key}"`);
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
    queryContacts: (volume, mask, filter) => scopedSpatial.queryContacts(volume, mask, filter, w.tags),
    queryEntityContacts: (origin, shape, mask, filter) => scopedSpatial.queryEntityContacts(origin, shape, mask, filter, w.tags),
    addTag: (entity, tag, opts) => addTagWithRules(w, entity, tag, opts, scope),
    setProfile: (entity, profile) => { applyProfileToEntity(w, entity, profile, scope); },
    applyEffects(source, target, effects): void {
      for (const ef of effects) applyOneEffect(w, source, target, ef, scope);
    },
    emitWindowContacts(entity, windowIndex, mask, filter): number {
      requireTransformRead(sys.id, readsSet);
      return emitWindowContactsFor(w, {
        entity,
        windowIndex,
        phaseMask: mask,
        ...(filter === undefined ? {} : { filter }),
        scope,
      });
    },
  };
}

function grantScopedTags(
  w: WorldInternals,
  entity: EntityId,
  scopeId: number,
  grantList: ReadonlyArray<string>,
  expectedGen: number,
): boolean {
  if (grantList.length === 0) return w.actions.activeGen(entity) === expectedGen;
  w.leasePool.revokeScope(entity, scopeId, w.tags);
  for (const tag of grantList) {
    if (w.actions.activeGen(entity) !== expectedGen) return false;
    if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.rules)) continue;
    const wasPresent = w.tags.has(entity, tag);
    const bit = w.tagGraph.bitOf(tag);
    const gen = w.tags.acquireBit(entity, bit);
    runCancelRules(w, entity);
    if (w.actions.activeGen(entity) !== expectedGen) {
      w.tags.releaseBit(entity, bit, gen);
      return false;
    }
    if (w.tags.has(entity, tag)) {
      w.leasePool.push(entity, scopeId, bit, gen);
      if (!wasPresent) emitDeclarativeCues(w, "on_tag_enter", tag, entity, w.currentScope);
    }
  }
  return w.actions.activeGen(entity) === expectedGen;
}

function makeWorldHooks(getInternals: () => WorldInternals): WindowHooks {
  return {
    onActionStart(entity, action): void {
      const w = getInternals();
      for (const mod of action.statModifiers) w.stats.validateModifier(mod);
      const expectedGen = w.actions.activeGen(entity);
      if (!grantScopedTags(w, entity, ACTION_LEASE_SCOPE, action.grantTags, expectedGen)) return;
      if (action.statModifiers.length > 0) {
        const ids: number[] = [];
        for (const mod of action.statModifiers) ids.push(w.stats.addModifier(entity, mod));
        w.actionModIds.set(entity, ids);
      }
      for (const ef of action.effects) {
        if (w.actions.activeGen(entity) !== expectedGen) return;
        applyOneEffect(w, entity, entity, ef, w.currentScope);
      }
    },
    onActionEnd(entity): void {
      const w = getInternals();
      w.leasePool.revokeScope(entity, ACTION_LEASE_SCOPE, w.tags);
      const prevIds = w.actionModIds.get(entity);
      if (prevIds !== undefined) {
        for (const id of prevIds) w.stats.removeModifierById(entity, id);
        w.actionModIds.delete(entity);
      }
    },
    onEnter(entity, actionId, window: ActiveWindow, windowIndex): void {
      const w = getInternals();
      const expectedGen = w.actions.activeGen(entity);
      if (!grantScopedTags(w, entity, windowIndex, window.grantTags, expectedGen)) return;
      w.winBuf.push(entity, actionId, window.key, windowIndex, "enter");
      emitDeclarativeCues(w, "on_window", window.key, entity, w.currentScope);
    },
    onActive(entity, actionId, window: ActiveWindow, windowIndex): void {
      getInternals().winBuf.push(entity, actionId, window.key, windowIndex, "active");
    },
    onExit(entity, actionId, window: ActiveWindow, windowIndex): void {
      const w = getInternals();
      w.leasePool.revokeScope(entity, windowIndex, w.tags);
      w.winBuf.push(entity, actionId, window.key, windowIndex, "exit");
    },
  };
}

function despawnFromWorld(w: WorldInternals, entity: EntityId): void {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot despawn unknown entity ${String(entity)}`);
  w.actions.cancel(entity, w.clock.tick);
  w.actions.setProfile(entity, undefined);
  w.profileModIds.delete(entity);
  w.actionModIds.delete(entity);
  w.leasePool.revokeAll(entity, w.tags);
  w.timedTags.clearEntity(entity);
  w.tags.remove(entity);
  w.stats.remove(entity);
  w.spatial.remove(entity);
  const owner = w.intents.possession.controllerOf(entity);
  if (owner !== 0) {
    w.intents.clearBuffer(owner);
    w.intents.possession.release(owner);
  }
  swapRemoveEcsEntity(w.store, entity, slot);
}

function runPhasedSystems(w: WorldInternals): void {
  let lastPhase: number | undefined;
  for (const sys of w.systems) {
    if (lastPhase !== undefined && sys.phase !== lastPhase) {
      flushCommands(w);
      w.stats.evaluateAll(w.store.entities, w.store.count);
    }
    lastPhase = sys.phase;
    const view = w.scopedViews.get(sys.id);
    if (view === undefined) continue;
    w.currentScope = w.scopedMap.get(sys.id);
    try {
      sys.run(view);
    } finally {
      w.currentScope = undefined;
    }
  }
  flushCommands(w);
}

function assembleWorld(w: WorldInternals): World {
  const dispatchIntent = (envelope: IntentEnvelope): void => { applyWorldIntent(w, envelope); };
  const retryBuffered = (envelope: IntentEnvelope): boolean => {
    const started = tryStartDiscreteIntent(w, envelope);
    if (started) w.intentBuf.push(envelope, true);
    return started;
  };
  return {
    clock: w.clock,
    spatial: w.spatial,
    tags: w.tags,
    tagGraph: w.tagGraph,
    stats: w.stats,
    actions: w.actions,
    intents: w.intents,
    commands: w.commands,
    events: w.store.events,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: w.cues,
    get entityCount(): number { return w.store.count; },
    get capacity(): number { return w.store.capacity; },
    spawn: () => spawnEcsEntity(w.store, w.stats),
    spawnPrefab: (prefabId, opts) => spawnFromPrefab(w, prefabId, opts),
    despawn(entity): void { despawnFromWorld(w, entity); },
    attach(entity, comp): void { attachEcsComponent(w.store, entity, comp); },
    detach(entity, comp): void { detachEcsComponent(w.store, entity, comp); },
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
    queryContacts: (volume, mask, filter) => w.spatial.queryContacts(volume, mask, filter, w.tags),
    queryEntityContacts: (origin, shape, mask, filter) => w.spatial.queryEntityContacts(origin, shape, mask, filter, w.tags),
    setSystems(ordered): void {
      validateOrderedSystems(w.systems, w.systemsById, ordered);
      w.systems.length = 0;
      w.systems.push(...ordered);
    },
    systems: () => w.systems.slice(),
    addTag: (entity, tag, opts) => addTagWithRules(w, entity, tag, opts),
    setProfile(entity, profile): void { applyProfileToEntity(w, entity, profile); },
    applyEffects(source, target, effects): void {
      for (const ef of effects) applyOneEffect(w, source, target, ef);
    },
    emitWindowContacts: (entity, windowIndex, mask, filter) =>
      emitWindowContactsFor(w, { entity, windowIndex, phaseMask: mask, ...(filter === undefined ? {} : { filter }) }),
    possess(controller, entity): void {
      if (!isControllerId(controller) || !w.isAlive(entity)) {
        throw new RangeError("possess requires a live entity and valid controller");
      }
      if (w.intents.possession.entityOf(controller) !== entity) w.intents.clearBuffer(controller);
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
      w.timedTags.expireDue(w.clock.tick, w.tags);
      flushCommands(w);
      w.intents.drainBuffered(w.clock.tick, retryBuffered);
      w.intents.drainDue(w.clock.tick, dispatchIntent);
      w.actions.advance(w.clock.tick);
      flushCommands(w);
      w.winBuf.freezeForSystems();
      w.stats.evaluateAll(w.store.entities, w.store.count);
      runPhasedSystems(w);
      w.clock.advance();
    },
    snapshot: () =>
      buildEcsSnapshot({
        store: w.store,
        clock: w.clock,
        spatial: w.spatial,
        tags: w.tags,
        leasePool: w.leasePool,
        timedTags: w.timedTags,
        stats: w.stats,
        actions: w.actions,
        intents: w.intents,
        commands: w.commands,
      }),
  };
}

export function makeWorld(options: WorldOptions = {}): World {
  const capacity = options.capacity ?? 64;
  if (!Number.isInteger(capacity) || capacity <= 0) throw new RangeError(`Invalid World capacity: ${String(capacity)}`);
  const defaultBufferTicks = options.defaultBufferTicks ?? 0;
  if (!Number.isInteger(defaultBufferTicks) || defaultBufferTicks < 0) {
    throw new RangeError(`Invalid defaultBufferTicks: ${String(defaultBufferTicks)}`);
  }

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

  const knownFieldKeys = new Set(store.columnsByKey.keys());
  const prefabsById = new Map<string, PrefabDef>();
  const refEnv: WorldRefEnv = { tagGraph, stats, knownFieldKeys, compDefByName: store.compDefByName, prefabsById };
  validateWorldDefinitions(cfg, prefabsById, refEnv);

  let internalsRef: WorldInternals | undefined;
  const hooks = makeWorldHooks(() => {
    if (internalsRef === undefined) throw new RangeError("World internals not initialized");
    return internalsRef;
  });
  const actions = makeActionRuntime(cfg.actions, hooks, capacity, isAlive);
  const { systemsById, systems } = registerSystems(cfg.systems, knownFieldKeys);

  const internals: WorldInternals = {
    rules: cfg.rules, cueRules: cfg.cues, prefabsById, refEnv, defaultBufferTicks,
    store, clock, spatial, tagGraph, tags, stats,
    intents: makeIntentScheduler(), commands: makeCommandQueue(), actions,
    systemsById, systems, scopedViews: new Map<string, SystemView>(), scopedMap: new Map<string, AccessScope>(),
    profileModIds: new Map<number, number[]>(), actionModIds: new Map<number, number[]>(),
    winBuf: makeWindowEventBuffer(64), leasePool: makeTagLeasePool(64), timedTags: makeTimedTagPool(64),
    intentBuf: makeTickIntentBuffer(), cues: makeCueQueue(() => clock.tick, capacity),
    posBuf: new Float64Array(3), isAlive, currentScope: undefined,
  };
  internalsRef = internals;
  for (const sys of systems) {
    const ownsSet = new Set<string>(sys.owns.map((f) => f.key));
    const scope: AccessScope = { sysId: sys.id, ownsSet, readsSet: new Set<string>([...ownsSet, ...sys.reads.map((f) => f.key)]) };
    internals.scopedMap.set(sys.id, scope);
    internals.scopedViews.set(sys.id, makeScopedSystemView(internals, sys, scope));
  }
  return assembleWorld(internals);
}
