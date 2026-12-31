// kairos/sim/system — Scoped SystemView (whole-component + field + event owns/reads, ViewOf<typeof SYS>, ref, single, ContactView returns).

import type { CueBinding } from "../protocol/cue.ts";
import type { ControllerId, EntityId, SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { PhaseMask } from "../protocol/phase.ts";
import type { VolumeShape } from "../protocol/volume.ts";
import type { CueEmitSpec } from "./_cues.ts";
import type { WindowEventView } from "./_window_leases.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { RngStream } from "./clock.ts";
import type {
  AnyComponentDef,
  ComponentDef,
  ComponentShape,
  DenseSlot,
  FieldHandle,
  ReadonlyNumericColumn,
  TableKey,
  WriteNumericColumn,
} from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { AnyEventDef, EventDef, EventPayload, EventView } from "./events.ts";
import type { SpawnOptions } from "./prefab.ts";
import type { ContactFilter, ContactView } from "./spatial.ts";
import type { TagGraph, TagQuery } from "./tags.ts";

export type ValidateDisjoint<Owns extends string, Reads extends string> = Extract<Owns, Reads> extends never
  ? true
  : never;

export type AccessItem = FieldHandle | AnyComponentDef | AnyEventDef;

export type FieldKeysOf<Item> =
  Item extends FieldHandle<infer K>
    ? K
    : Item extends ComponentDef<infer Name, infer Shape>
      ? `${Name}.${keyof Shape & string}`
      : never;

export type EventNamesOf<Item> =
  Item extends EventDef<infer Name> ? Name : never;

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
  phaseOf(entity: EntityId): PhaseMask;
}

export interface SystemActionsView {
  profileOf(entity: EntityId): CompiledProfile;
  compiledAction(entity: EntityId, actionId: string): ActionDef | undefined;
  canStart(entity: EntityId, actionId: string): boolean;
  tryStart(entity: EntityId, actionId: string, tick?: SimTick): boolean;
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

export interface SystemView<
  OwnsFields extends string = string,
  ReadsFields extends string = string,
  OwnsEvents extends string = string,
  ReadsEvents extends string = string,
> {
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
  read<K extends ReadsFields | OwnsFields>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends OwnsFields>(field: FieldHandle<K>): WriteNumericColumn;
  ref<K extends ReadsFields | OwnsFields>(field: FieldHandle<K, "entity">, slot: DenseSlot): EntityId | 0;
  single(component: AnyComponentDef): DenseSlot;
  emit<Name extends OwnsEvents, Shape extends ComponentShape>(event: EventDef<Name, Shape>, payload: EventPayload<Shape>): void;
  events<Name extends ReadsEvents | OwnsEvents, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape>;
  table<T>(key: TableKey<T>): Readonly<T>;
  query(spec: EntityQuerySpec): EntityQueryView;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
  applyEffects(source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>, extraTargetTags?: ReadonlyArray<string>): void;
  emitWindowContacts(entity: EntityId, windowIndex: number, phaseMask: PhaseMask, filter?: ContactFilter): ContactView;
}

declare const SystemViewBrand: unique symbol;

export interface SystemDef<
  OwnsFields extends string = string,
  ReadsFields extends string = string,
  OwnsEvents extends string = string,
  ReadsEvents extends string = string,
> {
  readonly id: string;
  readonly phase: number;
  readonly owns: ReadonlyArray<FieldHandle>;
  readonly reads: ReadonlyArray<FieldHandle>;
  readonly ownsEvents: ReadonlyArray<AnyEventDef>;
  readonly readsEvents: ReadonlyArray<AnyEventDef>;
  readonly run: (view: SystemView) => void;
  readonly [SystemViewBrand]?: readonly [OwnsFields, ReadsFields, OwnsEvents, ReadsEvents];
}

export type ViewOf<S> = S extends SystemDef<infer OF, infer RF, infer OE, infer RE>
  ? SystemView<OF, RF, OE, RE>
  : never;

function addField(fields: FieldHandle[], seen: Set<string>, f: FieldHandle): void {
  if (seen.has(f.key)) return;
  seen.add(f.key);
  fields.push(f);
}

function splitAccess(items: ReadonlyArray<AccessItem>): {
  readonly fields: FieldHandle[];
  readonly events: AnyEventDef[];
} {
  const fields: FieldHandle[] = [];
  const events: AnyEventDef[] = [];
  const seenFields = new Set<string>();
  const seenEvents = new Set<string>();
  for (const item of items) {
    if (item.accessKind === "field") {
      addField(fields, seenFields, item);
    } else if (item.accessKind === "component") {
      for (const f of item.fieldList) addField(fields, seenFields, f);
    } else if (!seenEvents.has(item.name)) {
      seenEvents.add(item.name);
      events.push(item);
    }
  }
  return { fields, events };
}

export const System = {
  define<const Owns extends AccessItem = never, const Reads extends AccessItem = never>(spec: {
    readonly id: string;
    readonly phase: number;
    readonly owns: ReadonlyArray<Owns>;
    readonly reads: ReadonlyArray<Reads>;
    readonly run: (
      view: SystemView<FieldKeysOf<Owns>, FieldKeysOf<Reads>, EventNamesOf<Owns>, EventNamesOf<Reads>>,
    ) => void;
  } & (NoInfer<ValidateDisjoint<FieldKeysOf<Owns>, FieldKeysOf<Reads>>> extends never ? never : object)
    & (NoInfer<ValidateDisjoint<EventNamesOf<Owns>, EventNamesOf<Reads>>> extends never ? never : object)): SystemDef<
    FieldKeysOf<Owns>,
    FieldKeysOf<Reads>,
    EventNamesOf<Owns>,
    EventNamesOf<Reads>
  > {
    if (spec.id.trim().length === 0) throw new RangeError(`Invalid system id: "${spec.id}"`);
    if (!Number.isInteger(spec.phase) || spec.phase < -0x8000_0000 || spec.phase > 0x7fff_ffff) {
      throw new RangeError(`Invalid system phase: ${String(spec.phase)}`);
    }
    const owned = splitAccess(spec.owns);
    const read = splitAccess(spec.reads);
    return {
      id: spec.id,
      phase: spec.phase,
      owns: owned.fields,
      reads: read.fields,
      ownsEvents: owned.events,
      readsEvents: read.events,
      run: (view: SystemView) => {
        spec.run(view);
      },
    };
  },
};
