// kairos/sim/world — 1 synchronous World composing all 7 SoA primitives with declarative Plugins, auto-granted window tags, and full StateHash.

import type { CueBinding, CueEmission, CueTrigger } from "../protocol/cue.ts";
import {
  entityId,
  isControllerId,
  simTick,
  type ControllerId,
  type EntityId,
  type SocketId,
} from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import {
  FNV_OFFSET_BASIS,
  hashSnapshotViews,
  readonlyNumericView,
  type ReadonlyNumericView,
  type ReadonlySnapshot,
} from "../protocol/snapshot.ts";
import type { SpatialVolume, Vec3, VolumeShape } from "../protocol/volume.ts";
import {
  allocateTypedArray,
  clearSlot,
  copySlot,
  growF64,
  growNumericArray,
  growU32,
  makeLiveWriteColumn,
  type LiveColumnBacking,
} from "./_storage.ts";
import {
  compileActionTable,
  makeActionRuntime,
  type ActionDef,
  type ActionRuntime,
  type ActiveWindow,
  type WindowHooks,
} from "./actions.ts";
import { makeSimClock, type SimClock } from "./clock.ts";
import {
  denseSlot,
  type ColDef,
  type ComponentDef,
  type DenseSlot,
  type WriteNumericColumn,
} from "./columns.ts";
import {
  compileSequenceGraph,
  makeIntentScheduler,
  type IntentScheduler,
} from "./intents.ts";
import type { Plugin } from "./plugin.ts";
import {
  makeSpatialFrame,
  type ContactFilter,
  type ContactView,
  type SpatialFrame,
} from "./spatial.ts";
import {
  compileStatGraph,
  makeStatStore,
  type Conversion,
  type StatDef,
  type StatEdge,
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

export type WindowEventPhase = "enter" | "exit";

export interface WindowEventView {
  readonly count: number;
  entityAt(index: number): EntityId;
  actionAt(index: number): string;
  keyAt(index: number): string;
  phaseAt(index: number): WindowEventPhase;
}

export interface TickIntentView {
  readonly count: number;
  at(index: number): IntentEnvelope;
}

export interface CueEmitSpec {
  readonly binding: CueBinding;
  readonly source: EntityId;
  readonly target?: EntityId;
  readonly point?: Vec3;
  readonly normal?: Vec3;
  readonly key?: string;
}

export interface CueQueue {
  readonly count: number;
  emit(spec: CueEmitSpec): void;
  emitContacts(binding: CueBinding, source: EntityId, contacts: ContactView, key?: string): number;
  read(index: number): CueEmission;
  clear(): void;
}

interface ColumnStore {
  readonly backing: LiveColumnBacking;
  readonly qualifiedName: string;
  readonly view: WriteNumericColumn;
}

export interface WorldOptions {
  readonly capacity?: number;
  readonly seed?: number;
  readonly fixedDt?: number;
  readonly plugins?: ReadonlyArray<Plugin>;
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
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryShapeContacts(
    shape: VolumeShape,
    originEntity: EntityId,
    yaw: number,
    phaseMask: PhaseMask,
    filter?: ContactFilter,
  ): ContactView;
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

function makeCueQueue(getTick: () => number, initialCapacity = 64): CueQueue {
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

  function validate(
    binding: CueBinding,
    key: string,
    px: number,
    py: number,
    pz: number,
    nx: number,
    ny: number,
    nz: number,
  ): void {
    if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
    if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz) || !Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
      throw new RangeError("Cue point and normal must be finite");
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
    tick: number,
    batchStart: number,
    batchCount: number,
  ): void {
    if (count >= cap) grow();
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
    emit(spec: CueEmitSpec): void {
      const key = spec.key ?? spec.binding.key;
      const px = spec.point?.x ?? 0;
      const py = spec.point?.y ?? 0;
      const pz = spec.point?.z ?? 0;
      const nx = spec.normal?.x ?? 0;
      const ny = spec.normal?.y ?? 1;
      const nz = spec.normal?.z ?? 0;
      validate(spec.binding, key, px, py, pz, nx, ny, nz);
      const target = spec.target ?? 0;
      pushRaw(spec.binding, spec.source, target, px, py, pz, nx, ny, nz, key, getTick(), count, target === 0 ? 0 : 1);
    },
    emitContacts(binding: CueBinding, source: EntityId, contacts: ContactView, key = binding.key): number {
      if (binding.cueId.trim().length === 0) throw new RangeError(`Invalid CueBinding cueId: "${binding.cueId}"`);
      if (key.trim().length === 0) throw new RangeError(`Invalid Cue key: "${key}"`);
      const n = contacts.count;
      if (n === 0) return 0;
      const tick = getTick();
      const start = count;
      for (let i = 0; i < n; i += 1) {
        pushRaw(
          binding,
          source,
          contacts.targetAt(i),
          contacts.pointX(i),
          contacts.pointY(i),
          contacts.pointZ(i),
          contacts.normalX(i),
          contacts.normalY(i),
          contacts.normalZ(i),
          key,
          tick,
          start,
          n,
        );
      }
      return n;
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
        if (t !== 0) batchTargets.push(entityId(t));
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
      return socket === undefined ? { cueId, trigger, payload } : { cueId, trigger, socket, payload };
    },
    clear(): void {
      count = 0;
    },
  };
}

function validateSamePhaseOwns(systems: ReadonlyArray<SystemDef>): void {
  const ownsByPhase = new Map<number, Set<string>>();
  for (const sys of systems) {
    let owned = ownsByPhase.get(sys.phase);
    if (owned === undefined) {
      owned = new Set<string>();
      ownsByPhase.set(sys.phase, owned);
    }
    for (const col of sys.owns) {
      if (owned.has(col)) {
        throw new RangeError(`Phase ${String(sys.phase)} has conflicting owns on "${col}" (system "${sys.id}")`);
      }
      owned.add(col);
    }
  }
}

export function makeWorld(options: WorldOptions = {}): World {
  let capacity = options.capacity ?? 64;
  if (!Number.isInteger(capacity) || capacity <= 0) {
    throw new RangeError(`Invalid World capacity: ${String(capacity)}`);
  }

  // Merge declarative plugins + explicit WorldOptions atomically (zero fake defaults!)
  const mergedTags: string[] = [...(options.tags ?? [])];
  const mergedTagEdges: Array<readonly [string, string]> = [...(options.tagEdges ?? [])];
  const mergedRules: InteractionRule[] = [...(options.interactionRules ?? [])];
  const mergedStats: StatDef[] = [...(options.stats ?? [])];
  const mergedStatEdges: StatEdge[] = [...(options.statEdges ?? [])];
  const mergedConversions: Conversion[] = [...(options.conversions ?? [])];
  const mergedActions: ActionDef[] = [...(options.actions ?? [])];
  const mergedSequences: string[] = [...(options.sequences ?? [])];
  const mergedSequenceEdges: Array<readonly [string, string]> = [...(options.sequenceEdges ?? [])];
  const mergedComponents: ComponentDef[] = [...(options.components ?? [])];
  const mergedSystems: SystemDef[] = [...(options.systems ?? [])];

  const seenPluginIds = new Set<string>();
  for (const plugin of options.plugins ?? []) {
    if (seenPluginIds.has(plugin.id)) throw new RangeError(`Duplicate plugin id "${plugin.id}"`);
    seenPluginIds.add(plugin.id);
    if (plugin.tags !== undefined) mergedTags.push(...plugin.tags);
    if (plugin.tagEdges !== undefined) mergedTagEdges.push(...plugin.tagEdges);
    if (plugin.interactionRules !== undefined) mergedRules.push(...plugin.interactionRules);
    if (plugin.stats !== undefined) mergedStats.push(...plugin.stats);
    if (plugin.statEdges !== undefined) mergedStatEdges.push(...plugin.statEdges);
    if (plugin.conversions !== undefined) mergedConversions.push(...plugin.conversions);
    if (plugin.actions !== undefined) mergedActions.push(...plugin.actions);
    if (plugin.sequences !== undefined) mergedSequences.push(...plugin.sequences);
    if (plugin.sequenceEdges !== undefined) mergedSequenceEdges.push(...plugin.sequenceEdges);
    if (plugin.components !== undefined) mergedComponents.push(...plugin.components);
    if (plugin.systems !== undefined) mergedSystems.push(...plugin.systems);
  }

  let entities: Uint32Array<ArrayBuffer> = new Uint32Array(capacity);
  const slotByEntity = new Map<number, number>();
  let entityCount = 0;
  let nextEntity = 1;
  const isEntityAlive = (entity: EntityId): boolean => slotByEntity.has(entity);

  const wakeCapacity = Math.max(capacity, 256);
  const clock = makeSimClock({ fixedDt: options.fixedDt ?? 1 / 60, seed: options.seed ?? 1, wakeCapacity });
  const spatial = makeSpatialFrame(Math.max(capacity, 64));
  const tagGraph = compileTagGraph(mergedTags, mergedTagEdges);
  const tags = makeRefTagSet(tagGraph, isEntityAlive);
  const statGraph = compileStatGraph(mergedStats, mergedStatEdges);
  const stats = makeStatStore(statGraph, mergedStats, isEntityAlive);
  for (const conversion of mergedConversions) {
    stats.addConversion(conversion);
  }
  const actionTable = compileActionTable(mergedActions);
  // Validate all tag references upfront so typos fail at makeWorld() instead of mid-step()
  for (const rule of mergedRules) {
    tagGraph.bitOf(rule.when);
    tagGraph.bitOf(rule.target);
  }
  for (const action of mergedActions) {
    for (const blocker of action.blockedByTags) tagGraph.bitOf(blocker);
    for (const w of action.windows) {
      for (const tag of w.grantTags) tagGraph.bitOf(tag);
    }
  }
  const intents = makeIntentScheduler(compileSequenceGraph(mergedSequences, mergedSequenceEdges));

  const columnsByComponent = new Map<string, Map<string, ColumnStore>>();
  const allColumns: ColumnStore[] = [];
  const components = new Map<string, ComponentDef>();
  const systemsById = new Map<string, SystemDef>();
  const systems: SystemDef[] = [];
  const statScratch = new Map<string, Float64Array<ArrayBuffer>>();
  const hashScratch = new DataView(new ArrayBuffer(8));

  const events: TickEvents = {
    spawned: new Uint32Array(capacity),
    spawnedCount: 0,
    despawned: new Uint32Array(capacity),
    despawnedCount: 0,
    woken: new Uint32Array(wakeCapacity),
    wokenCount: 0,
  };

  // Pre-allocated SoA window events (replaces Outbox string-hack!)
  let winCap = 64;
  let winCount = 0;
  let winEntities: Uint32Array<ArrayBuffer> = new Uint32Array(winCap);
  const winActions: string[] = new Array<string>(winCap).fill("");
  const winKeys: string[] = new Array<string>(winCap).fill("");
  const winPhases: WindowEventPhase[] = new Array<WindowEventPhase>(winCap).fill("enter");

  function pushWindowEvent(entity: EntityId, actionId: string, key: string, phase: WindowEventPhase): void {
    if (winCount >= winCap) {
      const prev = winCap;
      winCap *= 2;
      winEntities = growU32(winEntities, winCap);
      for (let i = prev; i < winCap; i += 1) {
        winActions.push("");
        winKeys.push("");
        winPhases.push("enter");
      }
    }
    winEntities[winCount] = entity;
    winActions[winCount] = actionId;
    winKeys[winCount] = key;
    winPhases[winCount] = phase;
    winCount += 1;
  }

  function checkWinIdx(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= winCount) {
      throw new RangeError(`WindowEventView index out of bounds: ${String(index)} (count ${String(winCount)})`);
    }
    return index;
  }

  const windowEvents: WindowEventView = {
    get count(): number {
      return winCount;
    },
    entityAt: (index) => entityId(winEntities[checkWinIdx(index)] ?? 0),
    actionAt: (index) => winActions[checkWinIdx(index)] ?? "",
    keyAt: (index) => winKeys[checkWinIdx(index)] ?? "",
    phaseAt: (index) => winPhases[checkWinIdx(index)] ?? "enter",
  };

  // Zero-alloc flat SoA pool for ActiveWindow.grantTags (auto-revoked on exit/cancel/despawn!)
  let leaseCap = 64;
  let leaseCount = 0;
  let leaseEntities: Uint32Array<ArrayBuffer> = new Uint32Array(leaseCap);
  let leaseWinIdx: Uint32Array<ArrayBuffer> = new Uint32Array(leaseCap);
  let leaseTagBits: Uint32Array<ArrayBuffer> = new Uint32Array(leaseCap);
  let leaseGens: Uint32Array<ArrayBuffer> = new Uint32Array(leaseCap);

  function pushWindowLease(entity: EntityId, windowIndex: number, tagBit: number, gen: number): void {
    if (leaseCount >= leaseCap) {
      leaseCap *= 2;
      leaseEntities = growU32(leaseEntities, leaseCap);
      leaseWinIdx = growU32(leaseWinIdx, leaseCap);
      leaseTagBits = growU32(leaseTagBits, leaseCap);
      leaseGens = growU32(leaseGens, leaseCap);
    }
    leaseEntities[leaseCount] = entity;
    leaseWinIdx[leaseCount] = windowIndex;
    leaseTagBits[leaseCount] = tagBit;
    leaseGens[leaseCount] = gen;
    leaseCount += 1;
  }

  function swapRemoveLease(i: number): void {
    const last = leaseCount - 1;
    if (i !== last) {
      leaseEntities[i] = leaseEntities[last] ?? 0;
      leaseWinIdx[i] = leaseWinIdx[last] ?? 0;
      leaseTagBits[i] = leaseTagBits[last] ?? 0;
      leaseGens[i] = leaseGens[last] ?? 0;
    }
    leaseCount -= 1;
  }

  function revokeWindowLeases(entity: EntityId, windowIndex: number): void {
    for (let i = leaseCount - 1; i >= 0; i -= 1) {
      if (leaseEntities[i] === entity && leaseWinIdx[i] === windowIndex) {
        const bit = leaseTagBits[i] ?? 0;
        const gen = leaseGens[i] ?? 0;
        swapRemoveLease(i);
        tags.releaseBit(entity, bit, gen);
      }
    }
  }

  function revokeAllWindowLeases(entity: EntityId): void {
    for (let i = leaseCount - 1; i >= 0; i -= 1) {
      if (leaseEntities[i] === entity) {
        const bit = leaseTagBits[i] ?? 0;
        const gen = leaseGens[i] ?? 0;
        swapRemoveLease(i);
        tags.releaseBit(entity, bit, gen);
      }
    }
  }

  const hooks: WindowHooks = {
    onEnter(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number): void {
      if (window.grantTags.length > 0 && isEntityAlive(entity)) {
        revokeWindowLeases(entity, windowIndex);
        for (let i = 0; i < window.grantTags.length; i += 1) {
          const tag = window.grantTags[i];
          if (tag === undefined) continue;
          if (!canAddTag(tags, tagGraph, entity, tag, mergedRules)) continue;
          const bit = tagGraph.bitOf(tag);
          const gen = tags.acquireBit(entity, bit);
          tags.applyRules(entity, mergedRules);
          pushWindowLease(entity, windowIndex, bit, gen);
        }
      }
      pushWindowEvent(entity, actionId, window.key, "enter");
    },
    onExit(entity: EntityId, actionId: string, window: ActiveWindow, windowIndex: number): void {
      revokeWindowLeases(entity, windowIndex);
      pushWindowEvent(entity, actionId, window.key, "exit");
    },
  };

  const actions = makeActionRuntime(actionTable, hooks, capacity, isEntityAlive);
  const cues = makeCueQueue(() => clock.tick, capacity);

  // Per-tick drained intents view (exposes analog, lineDrag, and discrete intents zero-alloc to systems!)
  const drainedIntents: IntentEnvelope[] = [];
  let drainedIntentCount = 0;
  const tickIntents: TickIntentView = {
    get count(): number {
      return drainedIntentCount;
    },
    at(index: number): IntentEnvelope {
      if (!Number.isInteger(index) || index < 0 || index >= drainedIntentCount) {
        throw new RangeError(`TickIntentView index out of bounds: ${String(index)} (count ${String(drainedIntentCount)})`);
      }
      const env = drainedIntents[index];
      if (env === undefined) throw new RangeError(`Missing intent at index ${String(index)}`);
      return env;
    },
  };

  const applyIntent = (envelope: IntentEnvelope): void => {
    if (drainedIntentCount < drainedIntents.length) {
      drainedIntents[drainedIntentCount] = envelope;
    } else {
      drainedIntents.push(envelope);
    }
    drainedIntentCount += 1;

    const possessed = intents.possession.entityOf(envelope.controller);
    if (possessed === 0 || !isEntityAlive(possessed)) return;
    if (envelope.intent.kind !== "discrete" || !envelope.intent.pressed) return;
    const nextActionId = envelope.intent.actionId;
    if (!actions.table.has(nextActionId)) return;

    const actionDef = actions.table.action(nextActionId);
    for (let i = 0; i < actionDef.blockedByTags.length; i += 1) {
      const blocker = actionDef.blockedByTags[i];
      if (blocker !== undefined && tags.has(possessed, blocker)) return;
    }

    const current = actions.activeAction(possessed);
    if (current !== undefined) {
      // Prevent self-restart loop AND enforce SequenceGraph transitions in O(1)
      if (current === nextActionId) return;
      if (intents.sequences.has(current) && intents.sequences.has(nextActionId)) {
        if (!intents.sequences.canFollow(current, nextActionId)) return;
      }
    }
    actions.start(possessed, nextActionId, clock.tick);
  };

  const getEntityCount = (): number => entityCount;

  function growIfNeeded(): void {
    if (entityCount < capacity) return;
    const grown = capacity * 2;
    entities = growU32(entities, grown);
    for (let i = 0; i < allColumns.length; i += 1) {
      const store = allColumns[i];
      if (store !== undefined) {
        store.backing.data = growNumericArray(store.backing.data, grown * store.backing.def.stride);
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
    if (compMap.has(def.name)) throw new RangeError(`Duplicate column "${component}.${def.name}"`);
    const backing: LiveColumnBacking = { def, data: allocateTypedArray(def.kind, capacity * def.stride) };
    const store: ColumnStore = {
      backing,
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
    windowEvents,
    tickIntents,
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
      if (stats.graph.names.length > 0) stats.ensure(id);
      if (events.spawnedCount >= events.spawned.length) {
        events.spawned = growU32(events.spawned, events.spawned.length * 2);
      }
      events.spawned[events.spawnedCount] = id;
      events.spawnedCount += 1;
      return id;
    },
    despawn(entity: EntityId): void {
      const slot = slotByEntity.get(entity);
      if (slot === undefined) throw new RangeError(`Cannot despawn unknown entity ${String(entity)}`);
      actions.cancel(entity, clock.tick);
      revokeAllWindowLeases(entity);
      tags.clear(entity);
      stats.remove(entity);
      spatial.remove(entity);
      const owner = intents.possession.controllerOf(entity);
      if (owner !== 0) intents.possession.release(owner);
      const last = entityCount - 1;
      if (slot !== last) {
        const moved = entities[last] ?? 0;
        entities[slot] = moved;
        slotByEntity.set(moved, slot);
        const fromSlot = denseSlot(last);
        const toSlot = denseSlot(slot);
        for (let i = 0; i < allColumns.length; i += 1) {
          const store = allColumns[i];
          if (store !== undefined) copySlot(store.backing.data, store.backing.def.stride, fromSlot, toSlot);
        }
      }
      entities[last] = 0;
      const clearTarget = denseSlot(last);
      for (let i = 0; i < allColumns.length; i += 1) {
        const store = allColumns[i];
        if (store !== undefined) clearSlot(store.backing.data, store.backing.def.stride, clearTarget);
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
      if (slot >= entityCount) throw new RangeError(`DenseSlot out of bounds: ${String(slot)}`);
      return entityId(entities[slot] ?? 0);
    },
    isAlive: isEntityAlive,
    column(component: string, columnName: string): WriteNumericColumn {
      const store = columnsByComponent.get(component)?.get(columnName);
      if (store === undefined) throw new RangeError(`Unknown column "${component}.${columnName}"`);
      return store.view;
    },
    queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView {
      return spatial.queryContacts(volume, phaseMask, filter, tags);
    },
    queryShapeContacts(
      shape: VolumeShape,
      originEntity: EntityId,
      yaw: number,
      phaseMask: PhaseMask,
      filter?: ContactFilter,
    ): ContactView {
      return spatial.queryShapeContacts(shape, originEntity, yaw, phaseMask, filter, tags);
    },
    hasComponent(name: string): boolean {
      return components.has(name);
    },
    hasSystem(id: string): boolean {
      return systemsById.has(id);
    },
    addComponent(def: ComponentDef): void {
      if (def.name === "stat") throw new RangeError('Component name "stat" is reserved');
      if (components.has(def.name)) throw new RangeError(`Duplicate component "${def.name}"`);
      components.set(def.name, def);
      for (const column of def.columns) registerColumn(def.name, column);
    },
    addSystem(system: SystemDef): void {
      if (systemsById.has(system.id)) throw new RangeError(`Duplicate system "${system.id}"`);
      validateSamePhaseOwns([...systems, system]);
      systemsById.set(system.id, system);
      systems.push(system);
      systems.sort((a, b) => a.phase - b.phase);
    },
    setSystems(ordered: ReadonlyArray<SystemDef>): void {
      if (ordered.length !== systems.length) {
        throw new RangeError("setSystems requires the exact set of registered systems");
      }
      const seen = new Set<string>();
      let prevPhase: number | undefined;
      for (const sys of ordered) {
        const registered = systemsById.get(sys.id);
        if (registered !== sys || seen.has(sys.id)) {
          throw new RangeError(`Invalid or unregistered system "${sys.id}" in setSystems`);
        }
        if (prevPhase !== undefined && sys.phase < prevPhase) {
          throw new RangeError(`setSystems violates monotonic phase order at "${sys.id}"`);
        }
        prevPhase = sys.phase;
        seen.add(sys.id);
      }
      systems.length = 0;
      for (const sys of ordered) systems.push(sys);
    },
    systems(): ReadonlyArray<SystemDef> {
      return systems.slice();
    },
    addTag(entity: EntityId, tag: string): TagLease | undefined {
      if (!isEntityAlive(entity)) {
        throw new RangeError(`Cannot add tag "${tag}" to dead entity ${String(entity)}`);
      }
      if (!canAddTag(tags, tagGraph, entity, tag, mergedRules)) return undefined;
      const lease = tags.add(entity, tag);
      tags.applyRules(entity, mergedRules);
      return lease;
    },
    possess(controller: ControllerId, entity: EntityId): void {
      if (!isControllerId(controller) || !isEntityAlive(entity)) {
        throw new RangeError("possess requires a live entity and valid controller");
      }
      intents.possession.possess(controller, entity);
    },
    step(): void {
      events.spawnedCount = 0;
      events.despawnedCount = 0;
      events.wokenCount = clock.wakes.drainDue(clock.tick, events.woken);
      winCount = 0;
      drainedIntentCount = 0;
      cues.clear();
      intents.drainDue(clock.tick, applyIntent);
      actions.advance(clock.tick);
      stats.evaluateAll(entities, entityCount);
      for (let i = 0; i < systems.length; i += 1) {
        const system = systems[i];
        if (system !== undefined) system.run(world);
      }
      clock.advance();
    },
    snapshot(): ReadonlySnapshot {
      const views: Record<string, ReadonlyNumericView> = {};
      const entityView = readonlyNumericView(entities, entityCount);
      for (let i = 0; i < allColumns.length; i += 1) {
        const store = allColumns[i];
        if (store !== undefined) {
          views[store.qualifiedName] = readonlyNumericView(store.backing.data, entityCount * store.backing.def.stride);
        }
      }
      for (let s = 0; s < stats.graph.names.length; s += 1) {
        const statName = stats.graph.names[s];
        if (statName === undefined) continue;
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
      // Hash ALL remaining primitives in canonical entity order into extraHash!
      let extraHash = FNV_OFFSET_BASIS;
      extraHash = clock.hashState(extraHash, hashScratch);
      extraHash = spatial.hashState(extraHash, entities, entityCount, hashScratch);
      extraHash = tags.hashState(extraHash, entities, entityCount);
      extraHash = actions.hashState(extraHash, entities, entityCount, hashScratch);
      extraHash = intents.possession.hashState(extraHash);

      return {
        tick: clock.tick,
        stateHash: hashSnapshotViews(clock.tick, entityCount, entityView, views, extraHash),
        entityCount,
        entities: entityView,
        columns: views,
      };
    },
  };

  // Register merged components & systems atomically
  for (const def of mergedComponents) world.addComponent(def);
  validateSamePhaseOwns(mergedSystems);
  for (const sys of mergedSystems) {
    if (systemsById.has(sys.id)) throw new RangeError(`Duplicate system "${sys.id}"`);
    systemsById.set(sys.id, sys);
    systems.push(sys);
  }
  systems.sort((a, b) => a.phase - b.phase);

  return world;
}
