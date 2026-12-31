// kairos/sim/world — 1 synchronous World: unified ECS, timed tags, minimal ActionDef, 5-op effects, Prefab, inter-phase CommandQueue, declarative cues & bufferTicks.

import { cueBinding } from "../protocol/cue.ts";
import { entityId, type ControllerId, type EntityId, type SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import { detCos, detSin } from "../protocol/math.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { SpatialVolume, VolumeShape } from "../protocol/volume.ts";
import { makeCueQueue, type CueEmitSpec, type CueQueue } from "./_cues.ts";
import { saturateColumnValue } from "./_storage.ts";
import { makeTagLeasePool, makeTimedTagPool, makeWindowEventBuffer, type WindowEventPhase, type WindowEventView } from "./_window_leases.ts";
import {
  attachEcsComponent, buildEcsSnapshot, detachEcsComponent, hasEcsComponent, makeEcsStore,
  makeTickIntentBuffer, registerEcsComponent, requireColumnEntry, resetEcsQueryArena, runEcsQuery,
  spawnEcsEntity, swapRemoveEcsEntity, type EcsStore,
} from "./_world_ecs.ts";
import {
  bindStaticTables, compileCueIndex, mergePlugins, registerSystems, validateOrderedSystems,
  validateProfileRefs, validateSpawnValuesForStore, validateWorldDefinitions,
  type CompiledCueIndex, type TriggerCueIndex, type WorldRefEnv,
} from "./_world_merge.ts";
import { makeActionRuntime, type ActionDef, type ActionRuntime, type ActiveWindow, type CompiledProfile, type WindowHooks } from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import { denseSlot, Transform, type AnyComponentDef, type DenseSlot, type FieldHandle, type ReadonlyNumericColumn, type TableKey, type WriteNumericColumn } from "./columns.ts";
import { evalLinearValue, type EffectOp } from "./effects.ts";
import { makeIntentScheduler, type IntentScheduler } from "./intents.ts";
import type { PluginDef } from "./plugin.ts";
import { makeCommandQueue, validateSpawnOptions, type CommandQueue, type PrefabDef, type SpawnOptions, type WorldCommand } from "./prefab.ts";
import { makeSpatialIndex, type ContactFilter, type ContactView, type SpatialIndex } from "./spatial.ts";
import { compileStatGraph, makeStatStore, type StatStore } from "./stats.ts";
import type {
  AddTagOptions, EntityQuerySpec, EntityQueryView, SystemActionsView, SystemClockView, SystemCommandsView,
  SystemCuesView, SystemDef, SystemIntentsView, SystemSpatialView, SystemStatsView, SystemTagsView, SystemView, TickIntentView,
} from "./system.ts";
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
  readonly windowEvents: WindowEventView;
  readonly tickIntents: TickIntentView;
  readonly cues: CueQueue;
  readonly entityCount: number;
  readonly capacity: number;
  spawn(opts?: { readonly transform?: boolean }): EntityId;
  spawnPrefab(prefabId: string, opts?: SpawnOptions): EntityId;
  despawn(entity: EntityId): void;
  attach(entity: EntityId, component: AnyComponentDef): void;
  detach(entity: EntityId, component: AnyComponentDef): void;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  query(spec: EntityQuerySpec): EntityQueryView;
  read<K extends string>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends string>(field: FieldHandle<K>): WriteNumericColumn;
  table<T>(key: TableKey<T>): T;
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

// Owners of the tag leases and stat modifiers the World grants (window leases use their index, >= 0).
const ACTION_SCOPE = -1;
const PROFILE_SCOPE = -2;

interface AccessScope {
  readonly sysId: string;
  readonly ownsSet: ReadonlySet<string>;
  readonly readsSet: ReadonlySet<string>;
}

interface SharedSystemFacades {
  readonly clock: SystemClockView;
  readonly tags: SystemTagsView;
  readonly stats: SystemStatsView;
  readonly intents: SystemIntentsView;
  readonly commands: SystemCommandsView;
  readonly cues: SystemCuesView;
}

interface WorldInternals {
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly cueIndex: CompiledCueIndex;
  readonly prefabsById: ReadonlyMap<string, PrefabDef>;
  readonly tableToken: object;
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
  readonly runtimes: Map<string, { readonly scope: AccessScope; readonly view: SystemView }>;
  readonly winBuf: ReturnType<typeof makeWindowEventBuffer>;
  readonly leasePool: ReturnType<typeof makeTagLeasePool>;
  readonly timedTags: ReturnType<typeof makeTimedTagPool>;
  readonly intentBuf: ReturnType<typeof makeTickIntentBuffer>;
  readonly cues: CueQueue;
  readonly posBuf: Float64Array;
  readonly cuePoint: { x: number; y: number; z: number };
  readonly isAlive: (entity: EntityId) => boolean;
  readonly runCommand: (cmd: WorldCommand) => void;
  readonly onCancelBit: (targetBit: number) => void;
  cancelEntity: EntityId;
  currentScope: AccessScope | undefined;
}

function lookupTable<T>(token: object, key: TableKey<T>): T {
  const found = key.readFrom(token);
  if (found === undefined) throw new RangeError(`Unknown static table "${key.id}"`);
  return found;
}

function requireTransformRead(sysId: string, readsSet: ReadonlySet<string>): void {
  for (const field of Transform.fieldList) {
    if (!readsSet.has(field.key)) {
      throw new RangeError(`System "${sysId}" must declare "${field.key}" in reads/owns to perform spatial reads`);
    }
  }
}

function readEntityPointOrZero(w: WorldInternals, entity: EntityId): void {
  if (!hasEcsComponent(w.store, entity, Transform)) {
    w.cuePoint.x = 0; w.cuePoint.y = 0; w.cuePoint.z = 0;
    return;
  }
  w.spatial.worldPosition(entity, w.posBuf);
  w.cuePoint.x = w.posBuf[0] ?? 0; w.cuePoint.y = w.posBuf[1] ?? 0; w.cuePoint.z = w.posBuf[2] ?? 0;
}

function emitDeclarativeCues(w: WorldInternals, index: TriggerCueIndex, matchKey: string, source: EntityId): void {
  const exact = index.byKey.get(matchKey);
  const wild = index.wildcard;
  if (exact === undefined && wild.length === 0) return;
  readEntityPointOrZero(w, source);
  if (exact !== undefined) {
    for (const binding of exact) w.cues.emit({ binding, source, point: w.cuePoint });
  }
  for (const binding of wild) w.cues.emit({ binding, source, point: w.cuePoint, key: matchKey });
}

function emitContactCues(
  w: WorldInternals,
  ids: { readonly actionId: string; readonly winKey: string; readonly source: EntityId },
  contacts: ContactView,
  contactIndex: number,
): void {
  const index = w.cueIndex.onContact;
  const byAction = index.byKey.get(ids.actionId);
  const byWin = ids.winKey === ids.actionId ? undefined : index.byKey.get(ids.winKey);
  if (byAction !== undefined) {
    for (const binding of byAction) w.cues.emitContactAt(binding, ids.source, contacts, contactIndex);
  }
  if (byWin !== undefined) {
    for (const binding of byWin) w.cues.emitContactAt(binding, ids.source, contacts, contactIndex, ids.actionId);
  }
  for (const binding of index.wildcard) w.cues.emitContactAt(binding, ids.source, contacts, contactIndex, ids.actionId);
}

function runCancelRules(w: WorldInternals, entity: EntityId): void {
  if (w.rules.length === 0) return;
  const prev = w.cancelEntity;
  w.cancelEntity = entity;
  try {
    w.tags.applyRules(entity, w.rules, w.onCancelBit);
  } finally {
    w.cancelEntity = prev;
  }
}

/** Adds one tag reference and returns its generation, or -1 when an interaction rule blocks or at once cancels it. */
function acquireTag(w: WorldInternals, entity: EntityId, tag: string): number {
  if (!canAddTag(w.tags, w.tagGraph, entity, tag, w.rules)) return -1;
  const wasPresent = w.tags.has(entity, tag);
  const bit = w.tagGraph.bitOf(tag);
  const gen = w.tags.acquireBit(entity, bit);
  runCancelRules(w, entity);
  if (!wasPresent && w.tags.has(entity, tag)) emitDeclarativeCues(w, w.cueIndex.onTagEnter, tag, entity);
  return w.tags.isGenerationCurrent(entity, bit, gen) ? gen : -1;
}

function requireTagTicks(ticks: number | undefined): void {
  if (ticks !== undefined && (!Number.isInteger(ticks) || ticks <= 0)) throw new RangeError(`Invalid tag ticks: ${String(ticks)}`);
}

function addTag(w: WorldInternals, entity: EntityId, tag: string, ticks: number | undefined): void {
  requireTagTicks(ticks);
  const gen = acquireTag(w, entity, tag);
  if (gen !== -1 && ticks !== undefined) w.timedTags.schedule(entity, w.tagGraph.bitOf(tag), gen, w.clock.tick + ticks);
}

function leaseTag(w: WorldInternals, entity: EntityId, tag: string, ticks: number | undefined): TagLease | undefined {
  requireTagTicks(ticks);
  const gen = acquireTag(w, entity, tag);
  if (gen === -1) return undefined;
  const bit = w.tagGraph.bitOf(tag);
  const state = { released: false };
  const timerId = ticks === undefined ? 0 : w.timedTags.schedule(entity, bit, gen, w.clock.tick + ticks, () => { state.released = true; });
  return {
    entity,
    tag,
    get revoked(): boolean { return state.released || !w.tags.isGenerationCurrent(entity, bit, gen); },
    revoke(): void {
      if (state.released) return;
      state.released = true;
      if (timerId !== 0) w.timedTags.cancel(timerId);
      w.tags.releaseBit(entity, bit, gen);
    },
  };
}

function applyProfileToEntity(w: WorldInternals, entity: EntityId, profile: CompiledProfile | undefined): void {
  if (!w.isAlive(entity)) throw new RangeError(`Cannot set profile on dead entity ${String(entity)}`);
  if (profile !== undefined) validateProfileRefs(profile, w.refEnv);

  w.stats.removeModifiers(entity, PROFILE_SCOPE);
  w.leasePool.revokeScope(entity, PROFILE_SCOPE, w.tags);
  w.actions.setProfile(entity, profile);

  if (profile === undefined) return;
  for (const mod of profile.passiveModifiers) w.stats.addModifier(entity, mod, PROFILE_SCOPE);
  for (const tag of profile.passiveTags) {
    const gen = acquireTag(w, entity, tag);
    if (gen !== -1) w.leasePool.push(entity, PROFILE_SCOPE, w.tagGraph.bitOf(tag), gen);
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

function applySpawnValues(w: WorldInternals, entity: EntityId, slot: DenseSlot, values: SpawnOptions["values"]): void {
  if (values === undefined) return;
  for (const [compName, fieldMap] of Object.entries(values)) {
    const def = w.store.compDefByName.get(compName);
    if (def === undefined) continue;
    attachEcsComponent(w.store, entity, def);
    for (const [fieldName, val] of Object.entries(fieldMap)) {
      w.store.columnsByKey.get(`${compName}.${fieldName}`)?.writeView.set(slot, val);
    }
  }
}

function applyPrefabMeta(w: WorldInternals, entity: EntityId, prefab: PrefabDef): void {
  if (prefab.phase !== undefined) w.spatial.setPhase(entity, prefab.phase);
  for (const [statName, base] of Object.entries(prefab.stats ?? {})) w.stats.setBase(entity, statName, base);
  for (const mod of prefab.modifiers ?? []) w.stats.addModifier(entity, mod);
  for (const tagSpec of prefab.tags ?? []) {
    if (typeof tagSpec === "string") addTag(w, entity, tagSpec, undefined);
    else addTag(w, entity, tagSpec.tag, tagSpec.ticks);
  }
  if (prefab.profile !== undefined) applyProfileToEntity(w, entity, prefab.profile);
}

function spawnFromPrefab(w: WorldInternals, prefabId: string, opts?: SpawnOptions): EntityId {
  const prefab = w.prefabsById.get(prefabId);
  if (prefab === undefined) throw new RangeError(`Unknown Prefab id "${prefabId}"`);
  validateSpawnOptions(opts);
  validateSpawnValuesForStore(w.store.compDefByName, w.store.columnsByKey, opts?.values);
  const entity = spawnEcsEntity(w.store, w.stats, prefab.spatial !== false);
  const slot = denseSlot(w.store.slotByEntity.get(entity) ?? 0);
  applyPrefabComponents(w, entity, slot, prefab);
  applySpawnValues(w, entity, slot, opts?.values);
  if (prefab.spatial !== false || hasEcsComponent(w.store, entity, Transform)) applySpawnPose(w, slot, opts);
  if (prefab.ownerField !== undefined && opts?.owner !== undefined) {
    requireColumnEntry(w.store, prefab.ownerField).writeView.set(slot, opts.owner);
  }
  applyPrefabMeta(w, entity, prefab);
  return entity;
}

/** Runs before the first effect of a list, so a rejected list changes nothing. */
function checkEffectScopes(effects: ReadonlyArray<EffectOp>, scope: AccessScope): void {
  for (const effect of effects) {
    if ((effect.op === "add" || effect.op === "max") && !scope.ownsSet.has(effect.field.key)) {
      throw new RangeError(`System "${scope.sysId}" cannot write undeclared field "${effect.field.key}" via EffectOp`);
    }
    if (effect.op === "spawn" || effect.op === "cue") requireTransformRead(scope.sysId, scope.readsSet);
  }
}

function hasColumnEntry(store: EcsStore, slot: number, entry: { readonly maskLo: number; readonly maskHi: number }): boolean {
  return (((store.presenceLo[slot] ?? 0) & entry.maskLo) | ((store.presenceHi[slot] ?? 0) & entry.maskHi)) !== 0;
}

function applyNumericEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: Extract<EffectOp, { readonly op: "add" | "max" }>,
): void {
  const entry = requireColumnEntry(w.store, effect.field);
  const col = entry.writeView;
  if (col.kind === "vec3" || col.kind === "entity") {
    throw new RangeError(`Numeric EffectOp "${effect.op}" cannot target "${col.kind}" field "${effect.field.key}"`);
  }
  const receiver = effect.target === "source" ? source : target;
  const slot = w.store.slotByEntity.get(receiver);
  if (slot === undefined || !hasColumnEntry(w.store, slot, entry)) return;
  const ds = denseSlot(slot);
  const val = evalLinearValue(effect.value, w.stats, source, target);
  const next = effect.op === "add" ? col.get(ds) + val : Math.max(col.get(ds), val);
  col.set(ds, saturateColumnValue(col.kind, next));
}

function applySpawnEffect(w: WorldInternals, source: EntityId, effect: Extract<EffectOp, { readonly op: "spawn" }>): void {
  readEntityPointOrZero(w, source);
  const slot = w.store.slotByEntity.get(source);
  const baseYaw = slot !== undefined && hasEcsComponent(w.store, source, Transform) ? (w.store.transform.yaw[slot] ?? 0) : 0;
  const count = effect.count ?? 1;
  const spread = effect.spreadRad ?? 0;
  const off = effect.offset ?? { x: 0, y: 0, z: 0 };
  const bx = w.cuePoint.x;
  const by = w.cuePoint.y + off.y;
  const bz = w.cuePoint.z;
  const fullCircle = spread >= Math.PI * 2 - 1e-6;
  for (let i = 0; i < count; i += 1) {
    const offsetAngle = count <= 1 || spread <= 0 ? 0 : fullCircle ? (spread * i) / count : -spread / 2 + (spread * i) / (count - 1);
    const yaw = baseYaw + offsetAngle;
    const cos = detCos(yaw);
    const sin = detSin(yaw);
    w.commands.spawn(effect.prefabId, { x: bx + off.x * cos + off.z * sin, y: by, z: bz - off.x * sin + off.z * cos, yaw, owner: source });
  }
}

function applyCueEffect(w: WorldInternals, source: EntityId, target: EntityId, effect: Extract<EffectOp, { readonly op: "cue" }>): void {
  readEntityPointOrZero(w, target);
  w.cues.emit({
    binding: cueBinding("on_event", effect.key ?? effect.cueId, effect.cueId, effect.socket),
    source,
    target,
    point: w.cuePoint,
  });
}

function applyOneEffect(w: WorldInternals, source: EntityId, target: EntityId, effect: EffectOp): void {
  if (!w.isAlive(source) || !w.isAlive(target)) return;
  if (effect.when !== undefined && !w.tags.matches(target, effect.when)) return;

  switch (effect.op) {
    case "add":
    case "max":
      applyNumericEffect(w, source, target, effect);
      return;
    case "tag":
      addTag(w, effect.target === "source" ? source : target, effect.tag, effect.ticks);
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
  const action = w.actions.activeDef(opts.entity);
  const win = action?.windows[opts.windowIndex];
  if (action === undefined || win?.volume === undefined || !hasEcsComponent(w.store, opts.entity, Transform)) return 0;
  if (opts.scope !== undefined) checkEffectScopes(win.effects, opts.scope);

  const mergedFilter: ContactFilter = { excludeSource: opts.entity, ...opts.filter };
  const contacts = w.spatial.queryEntityContacts(opts.entity, win.volume, opts.phaseMask, mergedFilter, w.tags);
  const contactIds = w.cueIndex.hasContactCues ? { actionId: action.id, winKey: win.key, source: opts.entity } : undefined;
  const emitted = { count: 0 };
  for (let i = 0; i < contacts.count; i += 1) {
    const target = contacts.targetAt(i);
    if (!w.actions.recordWindowTarget(opts.entity, opts.windowIndex, target)) continue;
    emitted.count += 1;
    for (const ef of win.effects) applyOneEffect(w, opts.entity, target, ef);
    if (contactIds !== undefined) emitContactCues(w, contactIds, contacts, i);
  }
  return emitted.count;
}

function matchesFieldGates(w: WorldInternals, entity: EntityId, fields: ReadonlyArray<{ readonly field: FieldHandle; readonly min?: number; readonly max?: number }>): boolean {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) return false;
  const ds = denseSlot(slot);
  for (const gate of fields) {
    const entry = requireColumnEntry(w.store, gate.field);
    if (!hasColumnEntry(w.store, slot, entry)) return false;
    const v = entry.readView.get(ds);
    const isF32 = entry.backing.field.kind === "f32";
    if (gate.min !== undefined && v < (isF32 ? Math.fround(gate.min) : gate.min)) return false;
    if (gate.max !== undefined && v > (isF32 ? Math.fround(gate.max) : gate.max)) return false;
  }
  return true;
}

function canStartAction(w: WorldInternals, entity: EntityId, action: ActionDef): boolean {
  const gate = action.gate;
  if (gate === undefined) return true;
  if (!w.tags.matches(entity, gate)) return false;
  return gate.fields === undefined || matchesFieldGates(w, entity, gate.fields);
}

function resolveCandidateActions(w: WorldInternals, entity: EntityId, intent: Extract<IntentEnvelope["intent"], { readonly kind: "discrete" }>): { readonly open?: ActionDef; readonly anyKnown: boolean } {
  const candidates = intent.actionIds !== undefined && intent.actionIds.length > 0 ? intent.actionIds : [intent.actionId];
  const found = { anyKnown: false };
  for (const id of candidates) {
    const compiled = w.actions.compiledAction(entity, id);
    if (compiled === undefined) continue;
    found.anyKnown = true;
    if (canStartAction(w, entity, compiled)) return { open: compiled, anyKnown: true };
  }
  return found;
}

function tryStartDiscreteIntent(w: WorldInternals, envelope: IntentEnvelope): boolean {
  const possessed = w.intents.possession.entityOf(envelope.controller);
  if (possessed === 0 || !w.isAlive(possessed) || envelope.intent.kind !== "discrete" || !envelope.intent.pressed) return false;
  const { open } = resolveCandidateActions(w, possessed, envelope.intent);
  if (open === undefined) return false;
  w.intents.clearBuffer(envelope.controller);
  w.actions.start(possessed, open.id, w.clock.tick);
  return true;
}

function applyWorldIntent(w: WorldInternals, envelope: IntentEnvelope): void {
  const started = tryStartDiscreteIntent(w, envelope);
  if (!started && envelope.intent.kind === "discrete" && envelope.intent.pressed) {
    const possessed = w.intents.possession.entityOf(envelope.controller);
    const known = possessed !== 0 && w.isAlive(possessed) && resolveCandidateActions(w, possessed, envelope.intent).anyKnown;
    const bufTicks = envelope.bufferTicks ?? w.defaultBufferTicks;
    if (known && bufTicks > 0) w.intents.buffer(envelope, w.clock.tick + bufTicks);
  }
  w.intentBuf.push(envelope, started);
}

function executeCommand(w: WorldInternals, cmd: WorldCommand): void {
  switch (cmd.kind) {
    case "spawn": spawnFromPrefab(w, cmd.prefabId, cmd.opts); return;
    case "despawn": if (w.isAlive(cmd.entity)) despawnFromWorld(w, cmd.entity); return;
    case "attach": if (w.isAlive(cmd.entity)) attachEcsComponent(w.store, cmd.entity, cmd.component); return;
    case "detach": if (w.isAlive(cmd.entity)) detachEcsComponent(w.store, cmd.entity, cmd.component); return;
    case "addTag": if (w.isAlive(cmd.entity)) addTag(w, cmd.entity, cmd.tag, cmd.ticks); return;
    case "removeTag": if (w.isAlive(cmd.entity)) w.tags.clearBit(cmd.entity, w.tagGraph.bitOf(cmd.tag)); return;
    case "setProfile": if (w.isAlive(cmd.entity)) applyProfileToEntity(w, cmd.entity, cmd.profile);
  }
}

function flushCommands(w: WorldInternals): void {
  if (w.commands.count === 0) return;
  w.commands.drain(w.runCommand);
}

function makeSharedSystemFacades(w: WorldInternals): SharedSystemFacades {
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

function makeScopedSpatial(spatial: SpatialIndex, scope: AccessScope): SystemSpatialView {
  return {
    worldPosition(entity, out): void { requireTransformRead(scope.sysId, scope.readsSet); spatial.worldPosition(entity, out); },
    socketPosition(entity, socket, out): void { requireTransformRead(scope.sysId, scope.readsSet); spatial.socketPosition(entity, socket, out); },
    phaseOf: (entity) => spatial.phaseOf(entity),
  };
}

function makeScopedActions(w: WorldInternals, scope: AccessScope): SystemActionsView {
  return {
    profileOf: (entity) => w.actions.profileOf(entity),
    compiledAction: (entity, actionId) => w.actions.compiledAction(entity, actionId),
    start(entity, actionId, tick): void {
      checkEffectScopes(w.actions.compiledAction(entity, actionId)?.effects ?? [], scope);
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

function makeScopedSystemView(w: WorldInternals, sys: SystemDef, scope: AccessScope, shared: SharedSystemFacades): SystemView {
  const { ownsSet, readsSet } = scope;
  const scopedSpatial = makeScopedSpatial(w.spatial, scope);
  const scopedActions = makeScopedActions(w, scope);
  return {
    clock: shared.clock,
    spatial: scopedSpatial,
    tags: shared.tags,
    tagGraph: w.tagGraph,
    stats: shared.stats,
    actions: scopedActions,
    intents: shared.intents,
    commands: shared.commands,
    windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view,
    cues: shared.cues,
    get entityCount(): number { return w.store.count; },
    read(field): ReadonlyNumericColumn {
      if (!readsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot read undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).readView;
    },
    write(field): WriteNumericColumn {
      if (!ownsSet.has(field.key)) throw new RangeError(`System "${sys.id}" cannot write undeclared field "${field.key}"`);
      return requireColumnEntry(w.store, field).writeView;
    },
    table: (key) => lookupTable(w.tableToken, key),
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
    queryContacts(volume, mask, filter): ContactView {
      requireTransformRead(sys.id, readsSet);
      return w.spatial.queryContacts(volume, mask, filter, w.tags);
    },
    queryEntityContacts(origin, shape, mask, filter): ContactView {
      requireTransformRead(sys.id, readsSet);
      return w.spatial.queryEntityContacts(origin, shape, mask, filter, w.tags);
    },
    addTag: (entity, tag, opts) => leaseTag(w, entity, tag, opts?.ticks),
    applyEffects(source, target, effects): void {
      checkEffectScopes(effects, scope);
      for (const ef of effects) applyOneEffect(w, source, target, ef);
    },
    emitWindowContacts(entity, windowIndex, mask, filter): number {
      requireTransformRead(sys.id, readsSet);
      return emitWindowContactsFor(w, { entity, windowIndex, phaseMask: mask, ...(filter === undefined ? {} : { filter }), scope });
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
  if (grantList.length > 0) w.leasePool.revokeScope(entity, scopeId, w.tags);
  for (const tag of grantList) {
    if (w.actions.activeGen(entity) !== expectedGen) return false;
    const gen = acquireTag(w, entity, tag);
    if (gen === -1) continue;
    const bit = w.tagGraph.bitOf(tag);
    if (w.actions.activeGen(entity) !== expectedGen) {
      w.tags.releaseBit(entity, bit, gen);
      return false;
    }
    w.leasePool.push(entity, scopeId, bit, gen);
  }
  return w.actions.activeGen(entity) === expectedGen;
}

function makeWorldHooks(getInternals: () => WorldInternals): WindowHooks {
  return {
    onActionStart(entity, action): void {
      const w = getInternals();
      const expectedGen = w.actions.activeGen(entity);
      if (!grantScopedTags(w, entity, ACTION_SCOPE, action.grantTags, expectedGen)) return;
      for (const mod of action.statModifiers) w.stats.addModifier(entity, mod, ACTION_SCOPE);
      for (const ef of action.effects) {
        if (w.actions.activeGen(entity) !== expectedGen) return;
        applyOneEffect(w, entity, entity, ef);
      }
    },
    onActionEnd(entity): void {
      const w = getInternals();
      w.leasePool.revokeScope(entity, ACTION_SCOPE, w.tags);
      w.stats.removeModifiers(entity, ACTION_SCOPE);
    },
    onEnter(entity, actionId, window: ActiveWindow, windowIndex): void {
      const w = getInternals();
      const expectedGen = w.actions.activeGen(entity);
      if (!grantScopedTags(w, entity, windowIndex, window.grantTags, expectedGen)) return;
      w.winBuf.push(entity, actionId, window.key, windowIndex, "enter");
      emitDeclarativeCues(w, w.cueIndex.onWindow, window.key, entity);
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
  w.leasePool.revokeAll(entity, w.tags);
  w.timedTags.clearEntity(entity);
  w.tags.remove(entity);
  w.stats.remove(entity);
  w.spatial.remove(entity);
  const owner = w.intents.possession.controllerOf(entity);
  if (owner !== 0) w.intents.possession.release(owner);
  swapRemoveEcsEntity(w.store, entity, slot);
}

function runPhasedSystems(w: WorldInternals): void {
  for (const [i, sys] of w.systems.entries()) {
    if (i > 0 && sys.phase !== w.systems[i - 1]?.phase) flushCommands(w);
    const runtime = w.runtimes.get(sys.id);
    if (runtime === undefined) continue;
    w.currentScope = runtime.scope;
    try {
      sys.run(runtime.view);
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
    clock: w.clock, spatial: w.spatial, tags: w.tags, tagGraph: w.tagGraph, stats: w.stats,
    actions: w.actions, intents: w.intents, commands: w.commands, windowEvents: w.winBuf.view,
    tickIntents: w.intentBuf.view, cues: w.cues,
    get entityCount(): number { return w.store.count; },
    get capacity(): number { return w.store.capacity; },
    spawn: (opts) => spawnEcsEntity(w.store, w.stats, opts?.transform !== false),
    spawnPrefab: (prefabId, opts) => spawnFromPrefab(w, prefabId, opts),
    despawn(entity): void { despawnFromWorld(w, entity); },
    attach(entity, comp): void { attachEcsComponent(w.store, entity, comp); },
    detach(entity, comp): void { detachEcsComponent(w.store, entity, comp); },
    has: (entity, comp) => hasEcsComponent(w.store, entity, comp),
    query: (spec) => runEcsQuery(w.store, spec),
    read: (field) => requireColumnEntry(w.store, field).readView,
    write: (field) => requireColumnEntry(w.store, field).writeView,
    table: (key) => lookupTable(w.tableToken, key),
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
    addTag: (entity, tag, opts) => leaseTag(w, entity, tag, opts?.ticks),
    setProfile(entity, profile): void { applyProfileToEntity(w, entity, profile); },
    applyEffects(source, target, effects): void { for (const ef of effects) applyOneEffect(w, source, target, ef); },
    emitWindowContacts: (entity, windowIndex, mask, filter) =>
      emitWindowContactsFor(w, { entity, windowIndex, phaseMask: mask, ...(filter === undefined ? {} : { filter }) }),
    possess(controller, entity): void { w.intents.possession.possess(controller, entity); },
    step(): void {
      if (w.store.stepping) throw new RangeError("World.step() cannot be called while stepping or after an unhandled step error");
      w.store.stepping = true;
      resetEcsQueryArena(w.store);
      w.spatial.resetContacts();
      w.winBuf.clear();
      w.intentBuf.clear();
      w.cues.clear();
      w.timedTags.expireDue(w.clock.tick, w.tags);
      flushCommands(w);
      w.actions.expire(w.clock.tick);
      w.intents.drainBuffered(w.clock.tick, retryBuffered);
      w.intents.drainDue(w.clock.tick, dispatchIntent);
      w.actions.advance(w.clock.tick);
      flushCommands(w);
      w.winBuf.freezeForSystems();
      runPhasedSystems(w);
      w.clock.advance();
      w.store.stepping = false;
    },
    snapshot: () =>
      buildEcsSnapshot({
        store: w.store, clock: w.clock, spatial: w.spatial, tags: w.tags, leasePool: w.leasePool,
        timedTags: w.timedTags, stats: w.stats, actions: w.actions, intents: w.intents,
        commands: w.commands, windowEvents: w.winBuf,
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
  const spatial = makeSpatialIndex(store);
  const tagGraph = compileTagGraph(cfg.tags, cfg.tagEdges);
  const timedTags = makeTimedTagPool(64);
  const tagImplies = (b: number, t: number): boolean => tagGraph.implies(b, t);
  const tags = makeRefTagSet(tagGraph, isAlive, (entity, bit) => timedTags.ticksLeft(entity, bit, clock.tick, tags, tagImplies));
  const stats = makeStatStore(compileStatGraph(cfg.stats, cfg.statEdges), cfg.stats, isAlive);
  for (const conv of cfg.conversions) stats.addConversion(conv);

  const prefabsById = new Map<string, PrefabDef>();
  const refEnv: WorldRefEnv = { tagGraph, stats, columnsByKey: store.columnsByKey, compDefByName: store.compDefByName, prefabsById };
  validateWorldDefinitions(cfg, prefabsById, refEnv);

  const ref: { internals?: WorldInternals } = {};
  const getInternals = (): WorldInternals => {
    if (ref.internals === undefined) throw new RangeError("World internals not initialized");
    return ref.internals;
  };
  const actions = makeActionRuntime(cfg.actions, makeWorldHooks(getInternals), capacity, isAlive, () => clock.tick);
  const { systemsById, systems } = registerSystems(cfg.systems, new Set(store.columnsByKey.keys()));

  const tableToken = bindStaticTables(cfg.tables);

  const internals: WorldInternals = {
    rules: cfg.rules, cueIndex: compileCueIndex(cfg.cues), prefabsById, tableToken, refEnv, defaultBufferTicks,
    store, clock, spatial, tagGraph, tags, stats, intents: makeIntentScheduler(512, isAlive),
    commands: makeCommandQueue(
      () => ref.internals?.currentScope?.sysId ?? "",
      (prefabId, opts) => {
        if (!prefabsById.has(prefabId)) throw new RangeError(`Unknown Prefab id "${prefabId}"`);
        validateSpawnValuesForStore(store.compDefByName, store.columnsByKey, opts?.values);
      },
    ), actions,
    systemsById, systems, runtimes: new Map<string, { readonly scope: AccessScope; readonly view: SystemView }>(),
    winBuf: makeWindowEventBuffer(64), leasePool: makeTagLeasePool(64), timedTags,
    intentBuf: makeTickIntentBuffer(), cues: makeCueQueue(() => clock.tick, capacity),
    posBuf: new Float64Array(3), cuePoint: { x: 0, y: 0, z: 0 }, isAlive,
    runCommand: (cmd) => { executeCommand(getInternals(), cmd); },
    onCancelBit(targetBit): void {
      const w = getInternals();
      const entity = w.cancelEntity;
      const ctrl = w.intents.possession.controllerOf(entity);
      if (ctrl !== 0) w.intents.clearBuffer(ctrl);
      if (w.leasePool.hasImplied(entity, targetBit, tagImplies, ACTION_SCOPE)) w.actions.cancel(entity, w.clock.tick);
    },
    cancelEntity: entityId(1), currentScope: undefined,
  };
  ref.internals = internals;
  const shared = makeSharedSystemFacades(internals);
  for (const sys of systems) {
    const ownsSet = new Set<string>(sys.owns.map((f) => f.key));
    const scope: AccessScope = { sysId: sys.id, ownsSet, readsSet: new Set<string>([...ownsSet, ...sys.reads.map((f) => f.key)]) };
    internals.runtimes.set(sys.id, { scope, view: makeScopedSystemView(internals, sys, scope, shared) });
  }
  return assembleWorld(internals);
}
