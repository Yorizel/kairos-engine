// Internal World tag & cue helpers (extracted from world.ts to keep world.ts cleanly under max-lines + add restoreEpoch TagLease revocation).

import type { EntityId } from "../protocol/ids.ts";
import type { CueQueue } from "./_cues.ts";
import type { TimedTagPool } from "./_window_leases.ts";
import { hasEcsComponent, type EcsStore } from "./_world_ecs.ts";
import type { CompiledCueIndex, TriggerCueIndex } from "./_world_merge.ts";
import type { SimClock } from "./clock.ts";
import { Transform } from "../protocol/columns.ts";
import type { ContactView, SpatialIndex } from "./spatial.ts";
import { canAddTag, type InteractionRule, type RefTagSet, type TagGraph, type TagLease } from "./tags.ts";

export interface WorldTagCueHost {
  readonly store: EcsStore;
  readonly spatial: SpatialIndex;
  readonly cues: CueQueue;
  readonly cueIndex: CompiledCueIndex;
  readonly rules: ReadonlyArray<InteractionRule>;
  readonly tagGraph: TagGraph;
  readonly tags: RefTagSet;
  readonly timedTags: TimedTagPool;
  readonly clock: SimClock;
  readonly posBuf: Float64Array;
  readonly cuePoint: { x: number; y: number; z: number };
  readonly onCancelBit: (targetBit: number) => void;
  cancelEntity: EntityId;
  restoreEpoch: number;
}

export function readEntityPointOrZero(w: WorldTagCueHost, entity: EntityId): void {
  if (!hasEcsComponent(w.store, entity, Transform)) {
    w.cuePoint.x = 0; w.cuePoint.y = 0; w.cuePoint.z = 0;
    return;
  }
  w.spatial.worldPosition(entity, w.posBuf);
  w.cuePoint.x = w.posBuf[0] ?? 0; w.cuePoint.y = w.posBuf[1] ?? 0; w.cuePoint.z = w.posBuf[2] ?? 0;
}

export function emitDeclarativeCues(w: WorldTagCueHost, index: TriggerCueIndex, matchKey: string, source: EntityId): void {
  const exact = index.byKey.get(matchKey);
  const wild = index.wildcard;
  if (exact === undefined && wild.length === 0) return;
  readEntityPointOrZero(w, source);
  if (exact !== undefined) {
    for (const binding of exact) w.cues.emit({ binding, source, point: w.cuePoint });
  }
  for (const binding of wild) w.cues.emit({ binding, source, point: w.cuePoint, key: matchKey });
}

export function emitContactCues(
  w: WorldTagCueHost,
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

function runCancelRules(w: WorldTagCueHost, entity: EntityId): void {
  if (w.rules.length === 0) return;
  const prev = w.cancelEntity;
  w.cancelEntity = entity;
  try {
    w.tags.applyRules(entity, w.rules, w.onCancelBit);
  } finally {
    w.cancelEntity = prev;
  }
}

export function acquireTag(w: WorldTagCueHost, entity: EntityId, tag: string): number {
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

export function addTag(w: WorldTagCueHost, entity: EntityId, tag: string, ticks: number | undefined): void {
  requireTagTicks(ticks);
  const gen = acquireTag(w, entity, tag);
  if (gen !== -1 && ticks !== undefined) w.timedTags.schedule(entity, w.tagGraph.bitOf(tag), gen, w.clock.tick + ticks);
}

export function leaseTag(w: WorldTagCueHost, entity: EntityId, tag: string, ticks: number | undefined): TagLease | undefined {
  requireTagTicks(ticks);
  const gen = acquireTag(w, entity, tag);
  if (gen === -1) return undefined;
  const bit = w.tagGraph.bitOf(tag);
  const epoch = w.restoreEpoch;
  const state = { released: false };
  const timerId = ticks === undefined ? 0 : w.timedTags.schedule(entity, bit, gen, w.clock.tick + ticks, () => { state.released = true; });
  return {
    entity,
    tag,
    get revoked(): boolean { return state.released || w.restoreEpoch !== epoch || !w.tags.isGenerationCurrent(entity, bit, gen); },
    revoke(): void {
      if (state.released || w.restoreEpoch !== epoch) { state.released = true; return; }
      state.released = true;
      if (timerId !== 0) w.timedTags.cancel(timerId);
      w.tags.releaseBit(entity, bit, gen);
    },
  };
}
