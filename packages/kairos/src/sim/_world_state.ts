// Internal WorldState composition (`world.save()` / `world.restore(state)`), schema fingerprint, and CompiledProfile/ActionDef registry.

import { FNV_OFFSET_BASIS, fnvMixF64, fnvMixString, fnvMixU32, type ReadonlySnapshot } from "../protocol/snapshot.ts";
import type { WorldState } from "../protocol/state.ts";
import { hashActionDef, type ActionDef, type CompiledProfile } from "./_action_patch.ts";
import type { CueQueue } from "./_cues.ts";
import type { TagLeasePool, TimedTagPool, WindowEventBuffer } from "./_window_leases.ts";
import { loadEcsStore, saveEcsStore, type EcsStore, type TickIntentBuffer } from "./_world_ecs.ts";
import type { HoldTracker } from "./_world_internal.ts";
import type { MergedPluginConfig } from "./_world_merge.ts";
import type { ActionRuntime } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import type { EventStore } from "./events.ts";
import type { IntentScheduler } from "./intents.ts";
import type { CommandQueue } from "./prefab.ts";
import type { SpatialIndex } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type { RefTagSet } from "./tags.ts";

export interface ProfileRegistry {
  readonly byHash: ReadonlyMap<number, CompiledProfile>;
  readonly actionsByKey: ReadonlyMap<string, ActionDef>;
}

const actionKey = (id: string, hash: number): string => `${id}#${String(hash)}`;

function registerProfileInto(
  prof: CompiledProfile,
  byHash: Map<number, CompiledProfile>,
  actionsByKey: Map<string, ActionDef>,
  scratch: DataView,
): void {
  byHash.set(prof.contentHash, prof);
  for (const act of prof.actions.values()) {
    actionsByKey.set(actionKey(act.id, hashActionDef(FNV_OFFSET_BASIS, act, scratch)), act);
  }
}

export function buildProfileRegistry(defaultProfile: CompiledProfile, cfg: MergedPluginConfig, scratch: DataView): ProfileRegistry {
  const byHash = new Map<number, CompiledProfile>();
  const actionsByKey = new Map<string, ActionDef>();
  registerProfileInto(defaultProfile, byHash, actionsByKey, scratch);
  for (const prof of cfg.profiles) registerProfileInto(prof, byHash, actionsByKey, scratch);
  for (const pf of cfg.prefabs) {
    if (pf.profile !== undefined) registerProfileInto(pf.profile, byHash, actionsByKey, scratch);
  }
  return { byHash, actionsByKey };
}

function hashComponentsAndTags(store: EcsStore, cfg: MergedPluginConfig, h: number): number {
  const acc = { h };
  for (const [name, def] of store.compDefByName) {
    acc.h = fnvMixString(acc.h, name);
    for (const f of def.fieldList) acc.h = fnvMixString(fnvMixString(acc.h, f.key), f.kind);
  }
  for (const t of cfg.tags) acc.h = fnvMixString(acc.h, t);
  for (const [a, b] of cfg.tagEdges) acc.h = fnvMixString(fnvMixString(acc.h, a), b);
  for (const r of cfg.rules) acc.h = fnvMixString(fnvMixString(fnvMixString(acc.h, r.kind), r.when), r.target);
  return acc.h;
}

function hashStatsAndEvents(cfg: MergedPluginConfig, h: number, scratch: DataView): number {
  const acc = { h };
  for (const s of cfg.stats) acc.h = fnvMixF64(fnvMixString(acc.h, s.name), s.base, scratch);
  for (const e of cfg.statEdges) acc.h = fnvMixString(fnvMixString(acc.h, e.from), e.to);
  for (const c of cfg.conversions) acc.h = fnvMixF64(fnvMixString(fnvMixString(acc.h, c.from), c.to), c.ratio, scratch);
  for (const ev of cfg.events) {
    acc.h = fnvMixString(acc.h, ev.name);
    for (const f of ev.fieldList) acc.h = fnvMixString(fnvMixString(acc.h, f.name), f.kind);
  }
  return acc.h;
}

export function computeWorldFingerprint(
  store: EcsStore,
  cfg: MergedPluginConfig,
  registry: ProfileRegistry,
  defaultBufferTicks: number,
): number {
  const sc = store.hashScratch;
  const h1 = hashComponentsAndTags(store, cfg, FNV_OFFSET_BASIS);
  const acc = { h: hashStatsAndEvents(cfg, h1, sc) };
  for (const pf of cfg.prefabs) acc.h = fnvMixString(acc.h, pf.id);
  for (const hash of Array.from(registry.byHash.keys()).toSorted((a, b) => a - b)) acc.h = fnvMixU32(acc.h, hash);
  for (const hd of cfg.holds) acc.h = fnvMixString(fnvMixString(acc.h, hd.action), hd.tag);
  for (const ax of cfg.axes) acc.h = fnvMixString(fnvMixString(acc.h, ax.axisId), ax.x.key);
  for (const sys of cfg.systems) acc.h = fnvMixU32(fnvMixString(acc.h, sys.id), sys.phase);
  return fnvMixU32(acc.h, defaultBufferTicks);
}

export interface WorldStateHost {
  readonly fingerprint: number;
  readonly profileRegistry: ProfileRegistry;
  readonly store: EcsStore;
  readonly clock: SimClock;
  readonly spatial: SpatialIndex;
  readonly tags: RefTagSet;
  readonly leasePool: TagLeasePool;
  readonly timedTags: TimedTagPool;
  readonly holds: HoldTracker;
  readonly stats: StatStore;
  readonly actions: ActionRuntime;
  readonly intents: IntentScheduler;
  readonly commands: CommandQueue;
  readonly winBuf: WindowEventBuffer;
  readonly intentBuf: TickIntentBuffer;
  readonly cues: CueQueue;
  readonly events: EventStore;
  restoreEpoch: number;
  snapshot(): ReadonlySnapshot;
}

export function saveWorldState(w: WorldStateHost): WorldState {
  if (w.store.stepping || w.store.poisoned) throw new RangeError("world.save() cannot be called while stepping or on a poisoned World");
  if (w.commands.count > 0) throw new RangeError("world.save() requires an empty CommandQueue (call between ticks)");
  const savedActions = w.actions.save(w.store.hashScratch);
  for (const [, ch] of savedActions.profiles) {
    if (!w.profileRegistry.byHash.has(ch)) {
      throw new RangeError(`Cannot save unregistered CompiledProfile (hash ${String(ch)}); register it via PluginDef.profiles or PrefabDef.profile`);
    }
  }
  for (const act of savedActions.active) {
    if (!w.profileRegistry.actionsByKey.has(actionKey(act.actionId, act.actionHash))) {
      throw new RangeError(`Cannot save unregistered active action "${act.actionId}"; register its profile via PluginDef.profiles`);
    }
  }
  const snap = w.snapshot();
  return {
    v: 1,
    fingerprint: w.fingerprint,
    fixedDt: w.clock.fixedDt,
    hash: snap.stateHash,
    ecs: saveEcsStore(w.store),
    clock: w.clock.save(),
    tags: w.tags.save(),
    leases: w.leasePool.save(),
    timedTags: w.timedTags.save(),
    holds: w.holds.save(),
    stats: w.stats.save(),
    spatialPhases: w.spatial.save(),
    actions: savedActions,
    intents: w.intents.save(),
    windowEvents: w.winBuf.save(),
    events: w.events.save(),
  };
}

function validateBeforeRestore(w: WorldStateHost, state: WorldState): void {
  if (w.store.stepping) throw new RangeError("world.restore() cannot be called while World.step() is running");
  const ver: number = state.v;
  if (ver !== 1) throw new RangeError(`Unsupported WorldState version: ${String(ver)}`);
  if (state.fingerprint !== w.fingerprint) {
    throw new RangeError(`WorldState fingerprint mismatch: expected ${String(w.fingerprint)}, got ${String(state.fingerprint)}`);
  }
  if (state.fixedDt !== w.clock.fixedDt) {
    throw new RangeError(`WorldState fixedDt mismatch: expected ${String(w.clock.fixedDt)}, got ${String(state.fixedDt)}`);
  }
  for (const [, ch] of state.actions.profiles) {
    if (!w.profileRegistry.byHash.has(ch)) throw new RangeError(`Cannot restore unregistered CompiledProfile (hash ${String(ch)})`);
  }
  for (const act of state.actions.active) {
    if (!w.profileRegistry.actionsByKey.has(actionKey(act.actionId, act.actionHash))) {
      throw new RangeError(`Cannot restore unregistered active action "${act.actionId}"`);
    }
  }
}

export function restoreWorldState(w: WorldStateHost, state: WorldState): void {
  validateBeforeRestore(w, state);
  // Bump restoreEpoch BEFORE the first mutation so pre-restore TagLease handles can never revoke restored tags even if restore fails!
  w.restoreEpoch = (w.restoreEpoch + 1) >>> 0;
  try {
    w.commands.drain(() => {});
    w.cues.clear();
    w.intentBuf.clear();
    loadEcsStore(w.store, state.ecs);
    w.clock.load(state.clock);
    w.tags.load(state.tags);
    w.leasePool.load(state.leases);
    w.timedTags.load(state.timedTags);
    w.holds.load(state.holds);
    w.stats.load(state.stats);
    w.spatial.load(state.spatialPhases);
    w.actions.load(
      state.actions,
      (ch) => w.profileRegistry.byHash.get(ch),
      (id, h) => w.profileRegistry.actionsByKey.get(actionKey(id, h)),
    );
    w.intents.load(state.intents);
    w.winBuf.load(state.windowEvents);
    w.events.load(state.events);
    const restoredHash = w.snapshot().stateHash;
    if (restoredHash !== state.hash) {
      throw new RangeError(`WorldState hash verification failed after restore: expected ${String(state.hash)}, got ${String(restoredHash)}`);
    }
    w.store.poisoned = false;
  } catch (err: unknown) {
    w.store.poisoned = true;
    throw err;
  }
}
