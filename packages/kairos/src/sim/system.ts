// kairos/sim/system — Scoped SystemView (enforcing owns/reads at compile-time & runtime) + CommandQueue + EffectOp & timed tags.

import type { EntityId } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { SpatialVolume, VolumeShape } from "../protocol/volume.ts";
import type { CueQueue } from "./_cues.ts";
import type { WindowEventView } from "./_window_leases.ts";
import type { ActionRuntime, CompiledProfile } from "./actions.ts";
import type { SimClock } from "./clock.ts";
import type {
  AnyComponentDef,
  DenseSlot,
  FieldHandle,
  ReadonlyNumericColumn,
  WriteNumericColumn,
} from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { IntentScheduler } from "./intents.ts";
import type { CommandQueue } from "./prefab.ts";
import type { ContactFilter, ContactView, SpatialIndex } from "./spatial.ts";
import type { StatStore } from "./stats.ts";
import type { RefTagSet, TagGraph, TagLease } from "./tags.ts";

export type ValidateDisjoint<Owns extends string, Reads extends string> = Extract<Owns, Reads> extends never
  ? true
  : never;

export interface EntityQuerySpec {
  readonly all: ReadonlyArray<AnyComponentDef>;
  readonly none?: ReadonlyArray<AnyComponentDef>;
}

export interface EntityQueryView {
  readonly count: number;
  slotAt(index: number): DenseSlot;
  entityAt(index: number): EntityId;
}

export interface TickEvents {
  spawned: Uint32Array<ArrayBuffer>;
  spawnedCount: number;
  despawned: Uint32Array<ArrayBuffer>;
  despawnedCount: number;
}

export interface TickIntentView {
  readonly count: number;
  at(index: number): IntentEnvelope;
  startedAt(index: number): boolean;
}

export interface AddTagOptions {
  readonly ticks?: number;
}

export interface SystemView<Owns extends string = string, Reads extends string = string> {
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
  read<K extends Reads | Owns>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends Owns>(field: FieldHandle<K>): WriteNumericColumn;
  query(spec: EntityQuerySpec): EntityQueryView;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  addTag(entity: EntityId, tag: string, opts?: AddTagOptions): TagLease | undefined;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
  applyEffects(source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>): void;
  emitWindowContacts(entity: EntityId, windowIndex: number, phaseMask: PhaseMask, filter?: ContactFilter): number;
}

export interface SystemDef {
  readonly id: string;
  readonly phase: number;
  readonly owns: ReadonlyArray<FieldHandle>;
  readonly reads: ReadonlyArray<FieldHandle>;
  readonly run: (view: SystemView) => void;
}

export const System = {
  define<const Owns extends string = never, const Reads extends string = never>(spec: {
    readonly id: string;
    readonly phase: number;
    readonly owns: ReadonlyArray<FieldHandle<Owns>>;
    readonly reads: ReadonlyArray<FieldHandle<Reads>>;
    readonly run: (view: SystemView<Owns, Reads>) => void;
  } & (NoInfer<ValidateDisjoint<Owns, Reads>> extends never ? never : object)): SystemDef {
    if (spec.id.trim().length === 0) throw new RangeError(`Invalid system id: "${spec.id}"`);
    if (!Number.isInteger(spec.phase)) throw new RangeError(`Invalid system phase: ${String(spec.phase)}`);
    return {
      id: spec.id,
      phase: spec.phase,
      owns: spec.owns,
      reads: spec.reads,
      run: (view: SystemView) => {
        spec.run(view);
      },
    };
  },
};
