// kairos/sim/system — Scoped SystemView (enforcing owns/reads at compile-time & runtime + narrowed read-only/scoped facades).

import type { CueBinding } from "../protocol/cue.ts";
import type { ControllerId, EntityId, SimTick, SocketId } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { SpatialVolume, VolumeShape } from "../protocol/volume.ts";
import type { CueEmitSpec } from "./_cues.ts";
import type { WindowEventView } from "./_window_leases.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { RngStream } from "./clock.ts";
import type {
  AnyComponentDef,
  DenseSlot,
  FieldHandle,
  ReadonlyNumericColumn,
  TableKey,
  WriteNumericColumn,
} from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { SpawnOptions } from "./prefab.ts";
import type { ContactFilter, ContactView } from "./spatial.ts";
import type { TagGraph, TagLease, TagQuery } from "./tags.ts";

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

export interface TickIntentView {
  readonly count: number;
  at(index: number): IntentEnvelope;
  startedAt(index: number): boolean;
}

export interface AddTagOptions {
  readonly ticks?: number;
}

export interface SystemClockView {
  readonly tick: SimTick;
  readonly fixedDt: number;
  readonly seed: number;
  stream(name: string): RngStream;
}

export interface SystemTagsView {
  has(entity: EntityId, tag: string): boolean;
  ticksLeft(entity: EntityId, tag: string): number;
  matches(entity: EntityId, query: TagQuery): boolean;
  count(entity: EntityId, tag: string): number;
}

export interface SystemStatsView {
  get(entity: EntityId, stat: string): number;
}

export interface SystemPossessionView {
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
}

export interface SystemIntentsView {
  readonly possession: SystemPossessionView;
  push(envelope: IntentEnvelope): void;
}

export interface SystemSpatialView {
  worldPosition(entity: EntityId, out: Float64Array): void;
  socketPosition(entity: EntityId, socket: SocketId, out: Float64Array): void;
  phaseOf(entity: EntityId): PhaseMask;
}

export interface SystemActionsView {
  profileOf(entity: EntityId): CompiledProfile;
  compiledAction(entity: EntityId, actionId: string): ActionDef | undefined;
  start(entity: EntityId, actionId: string, tick: SimTick): void;
  cancel(entity: EntityId, tick: SimTick): void;
  isActive(entity: EntityId): boolean;
  activeAction(entity: EntityId): string | undefined;
  activeDef(entity: EntityId): ActionDef | undefined;
  activeGen(entity: EntityId): number;
  localTick(entity: EntityId): number | undefined;
  recordWindowTarget(entity: EntityId, windowIndex: number, target: EntityId): boolean;
}

export interface SystemCommandsView {
  spawn(prefabId: string, opts?: SpawnOptions): void;
  despawn(entity: EntityId): void;
  attach(entity: EntityId, component: AnyComponentDef): void;
  detach(entity: EntityId, component: AnyComponentDef): void;
  addTag(entity: EntityId, tag: string, opts?: { readonly ticks?: number }): void;
  removeTag(entity: EntityId, tag: string): void;
  setProfile(entity: EntityId, profile: CompiledProfile | undefined): void;
}

export interface SystemCuesView {
  readonly count: number;
  emit(spec: CueEmitSpec): void;
  emitContactAt(
    binding: CueBinding,
    source: EntityId,
    contacts: ContactView,
    contactIndex: number,
    key?: string,
  ): void;
  cueIdAt(index: number): string;
  sourceAt(index: number): EntityId;
  targetAt(index: number): EntityId | 0;
}

export interface SystemView<Owns extends string = string, Reads extends string = string> {
  readonly clock: SystemClockView;
  readonly spatial: SystemSpatialView;
  readonly tags: SystemTagsView;
  readonly tagGraph: TagGraph;
  readonly stats: SystemStatsView;
  readonly actions: SystemActionsView;
  readonly intents: SystemIntentsView;
  readonly commands: SystemCommandsView;
  readonly windowEvents: WindowEventView;
  readonly tickIntents: TickIntentView;
  readonly cues: SystemCuesView;
  readonly entityCount: number;
  read<K extends Reads | Owns>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends Owns>(field: FieldHandle<K>): WriteNumericColumn;
  table<T>(key: TableKey<T>): T;
  query(spec: EntityQuerySpec): EntityQueryView;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  queryContacts(volume: SpatialVolume, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  addTag(entity: EntityId, tag: string, opts?: AddTagOptions): TagLease | undefined;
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
