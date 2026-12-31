// kairos/sim/world — 1 synchronous World: unified ECS, timed tags, pure typed ActionPatch, 5-op effects, Events, FSM, declarative inputs, Prefab & CommandQueue.

import { cueBinding } from "../protocol/cue.ts";
import { entityId, type ControllerId, type EntityId, type SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import { detCos, detSin } from "../protocol/math.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { VolumeShape } from "../protocol/volume.ts";
import { makeCueQueue, type CueEmitSpec, type CueQueue } from "./_cues.ts";
import { saturateColumnValue } from "./_storage.ts";
import { makeTagLeasePool, makeTimedTagPool, makeWindowEventBuffer, type WindowEventPhase, type WindowEventView } from "./_window_leases.ts";
import {
  attachEcsComponent, buildEcsSnapshot, detachEcsComponent, findEcsSingleton, hasEcsComponent, makeEcsStore,
  makeTickIntentBuffer, registerEcsComponent, requireColumnEntry, resetEcsQueryArena, runEcsQuery,
  spawnEcsEntity, swapRemoveEcsEntity, type EcsStore,
} from "./_world_ecs.ts";
import {
  attachInternalSystemSetter, compilePluginInputs, lookupTable, makeHoldTracker, makeScopedSystemView,
  makeSharedSystemFacades, requireTransformRead, type AccessScope, type CompiledInputs, type HoldTracker, type ScopedViewHost,
} from "./_world_internal.ts";
import {
  bindStaticTables, compileCueIndex, mergePlugins, registerSystems, validateOrderedSystems,
  validateProfileRefs, validateSpawnPartsForStore, validateWorldDefinitions,
  type CompiledCueIndex, type TriggerCueIndex, type WorldRefEnv,
} from "./_world_merge.ts";
import { makeActionRuntime, type ActionDef, type ActionRuntime, type ActiveWindow, type CompiledProfile, type WindowHooks } from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import {
  denseSlot, Transform, type AnyComponentDef, type ComponentShape, type DenseSlot,
  type FieldHandle, type ReadonlyNumericColumn, type TableKey, type WriteNumericColumn,
} from "./columns.ts";
import { evalLinearValue, type EffectOp } from "./effects.ts";
import { makeEventStore, type EventDef, type EventPayload, type EventStore, type EventView } from "./events.ts";
import { makeIntentScheduler, type IntentScheduler } from "./intents.ts";
import type { PluginDef } from "./plugin.ts";
import { makeCommandQueue, validateSpawnOptions, type CommandQueue, type PrefabDef, type PrefabPart, type SpawnOptions, type WorldCommand } from "./prefab.ts";
import { makeSpatialIndex, type ContactFilter, type ContactView, type SpatialIndex } from "./spatial.ts";
import { compileStatGraph, makeStatStore, type StatStore } from "./stats.ts";
import type { AddTagOptions, EntityQuerySpec, EntityQueryView, SystemDef, SystemView, TickIntentView } from "./system.ts";
import { canAddTag, compileTagGraph, makeRefTagSet, type InteractionRule, type RefTagSet, type TagGraph, type TagLease } from "./tags.ts";

export type { CueEmitSpec, CueQueue, WindowEventPhase, WindowEventView };

export interface WorldOptions { readonly plugins?: ReadonlyArray<PluginDef>; readonly capacity?: number; readonly seed?: number; readonly fixedDt?: number; readonly defaultBufferTicks?: number }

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
  isRegistered(component: AnyComponentDef): boolean;
  query(spec: EntityQuerySpec): EntityQueryView;
  read<K extends string>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends string>(field: FieldHandle<K>): WriteNumericColumn;
  get<K extends string>(entity: EntityId, field: FieldHandle<K>): number;
  ref<K extends string>(field: FieldHandle<K, "entity">, slot: DenseSlot): EntityId | 0;
  single(component: AnyComponentDef): DenseSlot;
  emit<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>, payload: EventPayload<Shape>): void;
  events<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape>;
  table<T>(key: TableKey<T>): Readonly<T>;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  systems(): ReadonlyArray<SystemDef>;
  addTag(entity: EntityId, tag: string, opts?: AddTagOptions): TagLease | undefined;
  canStart(entity: EntityId, actionId: string): boolean;
  tryStart(entity: EntityId, actionId: string, tick?: SimTick): boolean;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  applyEffects(source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>, extraTargetTags?: ReadonlyArray<string>): void;
  emitWindowContacts(entity: EntityId, windowIndex: number, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  possess(controller: ControllerId, entity: EntityId): void;
  step(): void;
  snapshot(): ReadonlySnapshot;
}

const ACTION_SCOPE = -1;
const PROFILE_SCOPE = -2;
const EXTERNAL_EVENT_PHASE = -0x7fff_ffff;

interface WorldInternals {
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly cueIndex: CompiledCueIndex;
  readonly prefabsById: ReadonlyMap<string, PrefabDef>;
  readonly tableToken: object;
  readonly refEnv: WorldRefEnv;
  readonly defaultBufferTicks: number;
  readonly inputs: CompiledInputs;
  readonly holds: HoldTracker;
  readonly events: EventStore;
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

function applyParts(w: WorldInternals, entity: EntityId, slot: DenseSlot, parts: ReadonlyArray<PrefabPart> | undefined): void {
  if (parts === undefined) return;
  for (const spec of parts) {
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
  validateSpawnPartsForStore(w.store.compDefByName, w.store.columnsByKey, opts?.parts);
  const entity = spawnEcsEntity(w.store, w.stats, prefab.spatial !== false);
  const slot = denseSlot(w.store.slotByEntity.get(entity) ?? 0);
  applyParts(w, entity, slot, prefab.components);
  applyParts(w, entity, slot, opts?.parts);
  if (prefab.spatial !== false || hasEcsComponent(w.store, entity, Transform)) applySpawnPose(w, slot, opts);
  if (prefab.ownerField !== undefined && opts?.owner !== undefined) {
    requireColumnEntry(w.store, prefab.ownerField).writeView.set(slot, opts.owner);
  }
  applyPrefabMeta(w, entity, prefab);
  return entity;
}

function checkEffectScopes(effects: ReadonlyArray<EffectOp>, scope: AccessScope): void {
  for (const effect of effects) {
    if ((effect.op === "add" || effect.op === "max") && !scope.ownsSet.has(effect.field.key)) {
      throw new RangeError(`System "${scope.sysId}" cannot write undeclared field "${effect.field.key}" via EffectOp`);
    }
    if (effect.op === "spawn" || effect.op === "cue") requireTransformRead(scope.sysId, scope.readsSet, Transform.fieldList);
  }
}

function hasColumnEntry(store: EcsStore, slot: number, entry: { readonly maskLo: number; readonly maskHi: number }): boolean {
  return (((store.presenceLo[slot] ?? 0) & entry.maskLo) | ((store.presenceHi[slot] ?? 0) & entry.maskHi)) !== 0;
}

function readLiveRef(w: WorldInternals, field: FieldHandle<string, "entity">, slot: DenseSlot): EntityId | 0 {
  const raw = requireColumnEntry(w.store, field).readView.get(slot);
  if (raw === 0) return 0;
  const id = entityId(raw);
  return w.isAlive(id) ? id : 0;
}

function getEntityField(w: WorldInternals, entity: EntityId, field: FieldHandle): number {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) throw new RangeError(`Cannot read "${field.key}" from dead entity ${String(entity)}`);
  const entry = requireColumnEntry(w.store, field);
  if (!hasColumnEntry(w.store, slot, entry)) {
    throw new RangeError(`Entity ${String(entity)} does not have component "${field.component}"`);
  }
  return entry.readView.get(denseSlot(slot));
}

function applyNumericEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: Extract<EffectOp, { readonly op: "add" | "max" }>,
): void {
  const entry = requireColumnEntry(w.store, effect.field);
  const col = entry.writeView;
  if (col.kind === "entity") {
    throw new RangeError(`Numeric EffectOp "${effect.op}" cannot target "entity" field "${effect.field.key}"`);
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
    binding: cueBinding("on_event", effect.key ?? effect.cueId, effect.cueId),
    source,
    target,
    point: w.cuePoint,
  });
}

function resolveExtraTagBits(w: WorldInternals, extraTargetTags: ReadonlyArray<string> | undefined): ReadonlyArray<number> | undefined {
  if (extraTargetTags === undefined || extraTargetTags.length === 0) return undefined;
  return extraTargetTags.map((t) => w.tagGraph.bitOf(t));
}

function applyOneEffect(
  w: WorldInternals,
  source: EntityId,
  target: EntityId,
  effect: EffectOp,
  extraTargetBits?: ReadonlyArray<number>,
): void {
  if (!w.isAlive(source) || !w.isAlive(target)) return;
  if (effect.when !== undefined) {
    const ok = extraTargetBits === undefined
      ? w.tags.matches(target, effect.when)
      : w.tags.matchesWithExtraBits(target, effect.when, extraTargetBits);
    if (!ok) return;
  }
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

interface EmitWindowOpts { readonly entity: EntityId; readonly windowIndex: number; readonly phaseMask: PhaseMask; readonly filter?: ContactFilter; readonly scope?: AccessScope }

function emitWindowContactsFor(w: WorldInternals, opts: EmitWindowOpts): ContactView {
  const action = w.actions.activeDef(opts.entity);
  const win = action?.windows[opts.windowIndex];
  if (action === undefined || win?.volume === undefined || !hasEcsComponent(w.store, opts.entity, Transform)) {
    return w.spatial.emptyContacts();
  }
  if (opts.scope !== undefined) checkEffectScopes(win.effects, opts.scope);
  const mergedFilter: ContactFilter = { excludeSource: opts.entity, ...opts.filter };
  const contacts = w.spatial.queryEntityContacts(opts.entity, win.volume, opts.phaseMask, mergedFilter, w.tags);
  const contactIds = w.cueIndex.hasContactCues ? { actionId: action.id, winKey: win.key, source: opts.entity } : undefined;
  const accepted = w.spatial.filterView(contacts, (target, idx) => {
    if (!w.actions.recordWindowTarget(opts.entity, opts.windowIndex, target)) return false;
    for (const ef of win.effects) applyOneEffect(w, opts.entity, target, ef);
    if (contactIds !== undefined) emitContactCues(w, contactIds, contacts, idx);
    return true;
  });
  return accepted;
}

function matchesFieldGates(w: WorldInternals, entity: EntityId, fields: ReadonlyArray<{ readonly field: FieldHandle; readonly min?: number; readonly max?: number }>): boolean {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) return false;
  const ds = denseSlot(slot);
  for (const gate of fields) {
    const entry = requireColumnEntry(w.store, gate.field);
    if (!hasColumnEntry(w.store, slot, entry)) return false;
    const v = entry.readView.get(ds);
    if (gate.min !== undefined && v < gate.min) return false;
    if (gate.max !== undefined && v > gate.max) return false;
  }
  return true;
}

function canStartActionDef(w: WorldInternals, entity: EntityId, action: ActionDef): boolean {
  const gate = action.gate;
  if (gate === undefined) return true;
  if (!w.tags.matches(entity, gate)) return false;
  return gate.fields === undefined || matchesFieldGates(w, entity, gate.fields);
}

function canStartById(w: WorldInternals, entity: EntityId, actionId: string): boolean {
  if (!w.isAlive(entity)) return false;
  const compiled = w.actions.compiledAction(entity, actionId);
  return compiled !== undefined && canStartActionDef(w, entity, compiled);
}

function tryStartById(w: WorldInternals, entity: EntityId, actionId: string, tick: SimTick, scope?: AccessScope): boolean {
  if (!canStartById(w, entity, actionId)) return false;
  const compiled = w.actions.compiledAction(entity, actionId);
  if (compiled === undefined) return false;
  if (scope !== undefined) checkEffectScopes(compiled.effects, scope);
  w.actions.start(entity, actionId, tick);
  return true;
}

function applyFieldIfPresent(w: WorldInternals, slot: number, field: FieldHandle, value: number): void {
  const entry = requireColumnEntry(w.store, field);
  if (hasColumnEntry(w.store, slot, entry)) entry.writeView.set(denseSlot(slot), value);
}

function applyHoldRulesForAction(
  w: WorldInternals,
  controller: ControllerId,
  possessed: EntityId | 0,
  action: string,
  pressed: boolean,
): void {
  const rules = w.inputs.holdsByAction.get(action);
  if (rules === undefined) return;
  if (!pressed) {
    w.holds.release(controller, action, w.tags);
    return;
  }
  if (possessed === 0 || !w.isAlive(possessed)) return;
  const acquire = (e: EntityId, t: string): number => acquireTag(w, e, t);
  for (const rule of rules) {
    w.holds.press({ controller, action: rule.action, entity: possessed, tag: rule.tag, acquire, graph: w.tagGraph, tags: w.tags });
  }
}

function zeroEntityAxes(w: WorldInternals, entity: EntityId): void {
  const slot = w.store.slotByEntity.get(entity);
  if (slot === undefined) return;
  for (const field of w.inputs.allAxisFields) applyFieldIfPresent(w, slot, field, 0);
}

function applyDeclarativeInput(w: WorldInternals, envelope: IntentEnvelope): void {
  const possessed = w.intents.possession.entityOf(envelope.controller);
  const intent = envelope.intent;
  if (intent.kind === "discrete") {
    for (const action of intent.actions) applyHoldRulesForAction(w, envelope.controller, possessed, action, intent.pressed);
    return;
  }
  if (possessed === 0 || !w.isAlive(possessed)) return;
  const rules = w.inputs.axesById.get(intent.axisId);
  const slot = w.store.slotByEntity.get(possessed);
  if (rules === undefined || slot === undefined) return;
  for (const rule of rules) {
    applyFieldIfPresent(w, slot, rule.x, intent.x);
    if (rule.y !== undefined) applyFieldIfPresent(w, slot, rule.y, intent.y);
    if (rule.magnitude !== undefined) applyFieldIfPresent(w, slot, rule.magnitude, intent.magnitude);
  }
}

function resolveCandidateActions(
  w: WorldInternals,
  entity: EntityId,
  intent: Extract<IntentEnvelope["intent"], { readonly kind: "discrete" }>,
): { readonly open?: ActionDef; readonly anyKnown: boolean } {
  const found = { anyKnown: false };
  for (const id of intent.actions) {
    const compiled = w.actions.compiledAction(entity, id);
    if (compiled === undefined) continue;
    found.anyKnown = true;
    if (canStartActionDef(w, entity, compiled)) return { open: compiled, anyKnown: true };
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

function makeScopedViewHost(w: WorldInternals): ScopedViewHost {
  return {
    store: w.store, clock: w.clock, spatial: w.spatial, tagGraph: w.tagGraph, tags: w.tags,
    stats: w.stats, actions: w.actions, intents: w.intents, commands: w.commands, cues: w.cues,
    events: w.events, winBuf: w.winBuf, intentBuf: w.intentBuf, tableToken: w.tableToken, isAlive: w.isAlive,
    canStart: (entity, actionId) => canStartById(w, entity, actionId),
    tryStart: (entity, actionId, tick, scope) => tryStartById(w, entity, actionId, tick, scope),
    checkEffects: (effects, scope) => { checkEffectScopes(effects, scope); },
    applyEffects(source, target, effects, extraTags, scope): void {
      checkEffectScopes(effects, scope);
      const extraBits = resolveExtraTagBits(w, extraTags);
      for (const ef of effects) applyOneEffect(w, source, target, ef, extraBits);
    },
    emitWindowContacts: (entity, windowIndex, mask, filter, scope) =>
      emitWindowContactsFor(w, { entity, windowIndex, phaseMask: mask, ...(filter === undefined ? {} : { filter }), scope }),
    readLiveRef: (field, slot) => readLiveRef(w, field, slot),
    lookupTable: (key) => lookupTable(w.tableToken, key),
    requireTransformRead: (sysId, readsSet) => { requireTransformRead(sysId, readsSet, Transform.fieldList); },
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
  w.holds.releaseEntity(entity, w.tags);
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
  const systems = w.systems;
  for (let i = 0; i < systems.length; i += 1) {
    const sys = systems[i];
    if (sys === undefined) continue;
    const newPhase = i === 0 || sys.phase !== systems[i - 1]?.phase;
    if (i > 0 && newPhase) flushCommands(w);
    if (newPhase) w.events.clearPhase(sys.phase);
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
  const dueBatch: IntentEnvelope[] = [];
  const collectDue = (env: IntentEnvelope): void => { dueBatch.push(env); };
  const retryBuffered = (envelope: IntentEnvelope): boolean => {
    const started = tryStartDiscreteIntent(w, envelope);
    if (started) w.intentBuf.push(envelope, true);
    return started;
  };
  const world: World = {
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
    isRegistered: (comp) => w.store.compDefByName.get(comp.name) === comp,
    query: (spec) => runEcsQuery(w.store, spec),
    read: (field) => requireColumnEntry(w.store, field).readView,
    write: (field) => requireColumnEntry(w.store, field).writeView,
    get: (entity, field) => getEntityField(w, entity, field),
    ref: (field, slot) => readLiveRef(w, field, slot),
    single: (comp) => findEcsSingleton(w.store, comp),
    emit: (event, payload) => { w.events.emit(event, payload, EXTERNAL_EVENT_PHASE); },
    events: (event) => w.events.read(event),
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
    queryEntityContacts: (origin, shape, mask, filter) => w.spatial.queryEntityContacts(origin, shape, mask, filter, w.tags),
    systems: () => w.systems.slice(),
    addTag: (entity, tag, opts) => leaseTag(w, entity, tag, opts?.ticks),
    canStart: (entity, actionId) => canStartById(w, entity, actionId),
    tryStart: (entity, actionId, tick) => tryStartById(w, entity, actionId, tick ?? w.clock.tick),
    setProfile(entity, profile): void { applyProfileToEntity(w, entity, profile); },
    applyEffects(source, target, effects, extraTargetTags): void {
      const extraBits = resolveExtraTagBits(w, extraTargetTags);
      for (const ef of effects) applyOneEffect(w, source, target, ef, extraBits);
    },
    emitWindowContacts: (entity, windowIndex, mask, filter) =>
      emitWindowContactsFor(w, { entity, windowIndex, phaseMask: mask, ...(filter === undefined ? {} : { filter }) }),
    possess(controller, entity): void {
      w.intents.possession.possess(controller, entity);
    },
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
      dueBatch.length = 0;
      w.intents.drainDue(w.clock.tick, collectDue);
      // Apply declarative holds & axes BEFORE action gates & buffered retries (0-tick latency)!
      for (const env of dueBatch) applyDeclarativeInput(w, env);
      w.intents.drainBuffered(w.clock.tick, retryBuffered);
      for (const env of dueBatch) applyWorldIntent(w, env);
      dueBatch.length = 0;
      w.actions.advance(w.clock.tick);
      flushCommands(w);
      w.winBuf.freezeForSystems();
      runPhasedSystems(w);
      w.events.clearPhase(EXTERNAL_EVENT_PHASE);
      w.clock.advance();
      w.store.stepping = false;
    },
    snapshot: () =>
      buildEcsSnapshot({
        store: w.store, clock: w.clock, spatial: w.spatial, tags: w.tags, leasePool: w.leasePool,
        timedTags: w.timedTags, stats: w.stats, actions: w.actions, intents: w.intents,
        commands: w.commands, windowEvents: w.winBuf, events: w.events,
        extraHash: (h) => w.holds.hashState(h, w.tags),
      }),
  };
  return attachInternalSystemSetter(world, (ordered) => {
    validateOrderedSystems(w.systems, w.systemsById, ordered);
    w.systems.length = 0;
    w.systems.push(...ordered);
  });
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
  const events = makeEventStore(32);
  for (const ev of cfg.events) events.register(ev);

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
  const knownEvents = new Set(cfg.events.map((e) => e.name));
  const { systemsById, systems } = registerSystems(cfg.systems, new Set(store.columnsByKey.keys()), knownEvents);
  const tableToken = bindStaticTables(cfg.tables);

  const inputs = compilePluginInputs(cfg.holds, cfg.axes);
  const holds = makeHoldTracker();
  const intents = makeIntentScheduler(512, isAlive, (ctrl, oldEntity) => {
    holds.releaseController(ctrl, tags);
    if (oldEntity !== 0 && isAlive(oldEntity) && ref.internals !== undefined) zeroEntityAxes(ref.internals, oldEntity);
  });

  const internals: WorldInternals = {
    rules: cfg.rules, cueIndex: compileCueIndex(cfg.cues), prefabsById, tableToken, refEnv, defaultBufferTicks,
    inputs, holds, events,
    store, clock, spatial, tagGraph, tags, stats, intents,
    commands: makeCommandQueue(
      () => ref.internals?.currentScope?.sysId ?? "",
      (prefabId, opts) => {
        if (!prefabsById.has(prefabId)) throw new RangeError(`Unknown Prefab id "${prefabId}"`);
        validateSpawnPartsForStore(store.compDefByName, store.columnsByKey, opts?.parts);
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
  const viewHost = makeScopedViewHost(internals);
  const shared = makeSharedSystemFacades(viewHost);
  for (const sys of systems) {
    const ownsSet = new Set<string>(sys.owns.map((f) => f.key));
    const ownsEventsSet = new Set<string>(sys.ownsEvents.map((e) => e.name));
    const scope: AccessScope = {
      sysId: sys.id, phase: sys.phase, ownsSet,
      readsSet: new Set<string>([...ownsSet, ...sys.reads.map((f) => f.key)]),
      ownsEventsSet,
      readsEventsSet: new Set<string>([...ownsEventsSet, ...sys.readsEvents.map((e) => e.name)]),
    };
    internals.runtimes.set(sys.id, { scope, view: makeScopedSystemView(viewHost, sys, scope, shared) });
  }
  return assembleWorld(internals);
}
