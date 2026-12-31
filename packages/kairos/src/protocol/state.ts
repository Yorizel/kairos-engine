// kairos/protocol/state — Plain JSON-serializable WorldState schema (0 runtime deps) for deterministic world.save() / world.restore(state).

import type { ControllerId, EntityId, SimTick, StateHash } from "./ids.ts";
import type { IntentEnvelope } from "./intent.ts";

export interface SavedEcsState {
  readonly nextEntity: number;
  readonly entities: ReadonlyArray<number>;
  readonly presenceLo: ReadonlyArray<number>;
  readonly presenceHi: ReadonlyArray<number>;
  readonly columns: Readonly<Record<string, ReadonlyArray<number>>>;
}

export interface SavedClockState {
  readonly tick: SimTick;
  readonly seed: number;
  readonly streams: ReadonlyArray<readonly [name: string, state: number]>;
}

export interface SavedTagEntityState {
  readonly entity: number;
  readonly counts: ReadonlyArray<number>;
  readonly generations: ReadonlyArray<number>;
}

export interface SavedLeaseEntry {
  readonly entity: number;
  readonly scope: number;
  readonly bit: number;
  readonly gen: number;
}

export interface SavedTimedTagEntry {
  readonly entity: number;
  readonly bit: number;
  readonly gen: number;
  readonly expireTick: number;
}

export interface SavedHoldEntry {
  readonly controller: ControllerId;
  readonly key: string;
  readonly entity: EntityId;
  readonly bit: number;
  readonly gen: number;
}

export type SavedModifierKind = "flat" | "inc" | "more" | "convert" | "gain" | "override" | "clampMin" | "clampMax";

export interface SavedStatModifier {
  readonly source: string;
  readonly kind: SavedModifierKind;
  readonly statIdx: number;
  readonly toIdx: number;
  readonly value: number;
  readonly owner: number;
}

export interface SavedEntityStats {
  readonly entity: number;
  readonly base: ReadonlyArray<number>;
  readonly mods: ReadonlyArray<SavedStatModifier>;
}

export interface SavedStatConversion {
  readonly source: string;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly ratio: number;
}

export interface SavedStatsState {
  readonly entities: ReadonlyArray<SavedEntityStats>;
  readonly conversions: ReadonlyArray<SavedStatConversion>;
}

export interface SavedActiveAction {
  readonly entity: number;
  readonly actionId: string;
  readonly actionHash: number;
  readonly startTick: number;
  readonly enteredMask: number;
  readonly exitedMask: number;
  readonly gen: number;
}

export interface SavedDedupEntry {
  readonly entity: number;
  readonly winIdx: number;
  readonly target: number;
  readonly count: number;
}

export interface SavedActionsState {
  readonly nextGen: number;
  readonly lastAdvancedTick: number;
  readonly active: ReadonlyArray<SavedActiveAction>;
  readonly dedup: ReadonlyArray<SavedDedupEntry>;
  readonly profiles: ReadonlyArray<readonly [entity: number, contentHash: number]>;
}

export interface SavedIntentsState {
  readonly queued: ReadonlyArray<IntentEnvelope>;
  readonly buffered: ReadonlyArray<{ readonly envelope: IntentEnvelope; readonly expiresAtTick: number }>;
  readonly possession: ReadonlyArray<readonly [controller: ControllerId, entity: EntityId]>;
}

export interface SavedWindowEvent {
  readonly entity: number;
  readonly actionId: string;
  readonly windowKey: string;
  readonly windowIndex: number;
  readonly phase: "enter" | "active" | "exit";
}

export interface SavedWindowEventsState {
  readonly frozen: boolean;
  readonly pending: ReadonlyArray<SavedWindowEvent>;
}

export interface SavedEventChannel {
  readonly name: string;
  readonly phases: ReadonlyArray<number>;
  readonly columns: Readonly<Record<string, ReadonlyArray<number>>>;
}

export interface WorldState {
  readonly v: 1;
  readonly fingerprint: number;
  readonly fixedDt: number;
  readonly hash: StateHash;
  readonly ecs: SavedEcsState;
  readonly clock: SavedClockState;
  readonly tags: ReadonlyArray<SavedTagEntityState>;
  readonly leases: ReadonlyArray<SavedLeaseEntry>;
  readonly timedTags: ReadonlyArray<SavedTimedTagEntry>;
  readonly holds: ReadonlyArray<SavedHoldEntry>;
  readonly stats: SavedStatsState;
  readonly spatialPhases: ReadonlyArray<readonly [entity: number, mask: number]>;
  readonly actions: SavedActionsState;
  readonly intents: SavedIntentsState;
  readonly windowEvents: SavedWindowEventsState;
  readonly events: ReadonlyArray<SavedEventChannel>;
}
