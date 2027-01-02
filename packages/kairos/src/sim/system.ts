// kairos/sim/system — Contravariant [Grants] SystemView, defineRoutine + uses + ViewFor, defineSystem (zero phase numbers!), view.cue(id, at?), stats.base, setStatBase/setModifiers, catalog.

import type { ControllerId, EntityId, SimTick } from "../protocol/ids.ts";
import type { IntentEnvelope } from "../protocol/intent.ts";
import type { LayerMask } from "../protocol/phase.ts";
import type { Vec3, VolumeShape } from "../protocol/volume.ts";
import type { WindowEventView } from "./_window_leases.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { RngStream } from "./clock.ts";
import type {
  AnyComponentDef,
  CatalogKey,
  ComponentDef,
  ComponentShape,
  DenseSlot,
  FieldHandle,
  ReadonlyNumericColumn,
  TableKey,
  WriteNumericColumn,
} from "../protocol/columns.ts";
import type { EffectOp } from "./effects.ts";
import type { AnyEventDef, EventDef, EventPayload, EventView } from "./events.ts";
import type { SpawnOptions } from "./prefab.ts";
import type { ContactFilter, ContactView } from "./spatial.ts";
import type { StatModifier } from "./stats.ts";
import type { TagGraph, TagQuery } from "./tags.ts";

export type ValidateDisjoint<Writes extends string, Reads extends string> = Extract<Writes, Reads> extends never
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

export interface CueAtOptions {
  readonly source?: EntityId;
  readonly target?: EntityId;
  readonly point?: Vec3;
  readonly normal?: Vec3;
  readonly key?: string;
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
  base(entity: EntityId, stat: string): number;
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
  layersOf(entity: EntityId): LayerMask;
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
  /** Deferred until the end of the current schedule step (note: `stats.get()` reflects changes after step flush). */
  setStatBase(entity: EntityId, stat: string, value: number): void;
  /** Replaces all modifiers belonging to non-negative `owner` on `entity` at step flush (owner < 0 is reserved). */
  setModifiers(entity: EntityId, owner: number, modifiers: ReadonlyArray<StatModifier>): void;
}

declare const Grants: unique symbol;

export interface SystemView<
  WritesFields extends string = string,
  ReadsFields extends string = string,
  WritesEvents extends string = string,
  ReadsEvents extends string = string,
> {
  /** Contravariant grant witness: a view with MORE grants is assignable to a view requiring FEWER grants, closing method bivariance! */
  readonly [Grants]?: (writes: WritesFields, reads: ReadsFields, writeEvents: WritesEvents, readEvents: ReadsEvents) => void;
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
  readonly entityCount: number;
  read<K extends ReadsFields | WritesFields>(field: FieldHandle<K>): ReadonlyNumericColumn;
  write<K extends WritesFields>(field: FieldHandle<K>): WriteNumericColumn;
  ref<K extends ReadsFields | WritesFields>(field: FieldHandle<K, "entity">, slot: DenseSlot): EntityId | 0;
  single(component: AnyComponentDef): DenseSlot;
  emit<Name extends WritesEvents, Shape extends ComponentShape>(event: EventDef<Name, Shape>, payload: EventPayload<Shape>): void;
  events<Name extends ReadsEvents | WritesEvents, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape>;
  table<T>(key: TableKey<T>): Readonly<T>;
  catalog<T>(key: CatalogKey<T>): Readonly<Record<string, Readonly<T>>>;
  cue(id: string, at?: CueAtOptions): void;
  query(spec: EntityQuerySpec): EntityQueryView;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  has(entity: EntityId, component: AnyComponentDef): boolean;
  queryEntityContacts(originEntity: EntityId, shape: VolumeShape, layerMask: LayerMask, filter?: ContactFilter): ContactView;
  applyEffects(source: EntityId, target: EntityId, effects: ReadonlyArray<EffectOp>, extraTargetTags?: ReadonlyArray<string>): void;
  emitWindowContacts(entity: EntityId, windowIndex: number, layerMask: LayerMask, filter?: ContactFilter): ContactView;
}

declare const AccessBrand: unique symbol;

export interface AccessOwner<
  WritesFields extends string = string,
  ReadsFields extends string = string,
  WritesEvents extends string = string,
  ReadsEvents extends string = string,
> {
  readonly writes: ReadonlyArray<FieldHandle>;
  readonly reads: ReadonlyArray<FieldHandle>;
  readonly writesEvents: ReadonlyArray<AnyEventDef>;
  readonly readsEvents: ReadonlyArray<AnyEventDef>;
  readonly [AccessBrand]?: readonly [WritesFields, ReadsFields, WritesEvents, ReadsEvents];
}

export interface RoutineDef<
  WritesFields extends string = string,
  ReadsFields extends string = string,
  WritesEvents extends string = string,
  ReadsEvents extends string = string,
  Args extends ReadonlyArray<unknown> = ReadonlyArray<unknown>,
  Ret = unknown,
> extends AccessOwner<WritesFields, ReadsFields, WritesEvents, ReadsEvents> {
  (view: SystemView<WritesFields, WritesFields | ReadsFields, WritesEvents, WritesEvents | ReadsEvents>, ...args: Args): Ret;
}

export interface SystemDef<
  WritesFields extends string = string,
  ReadsFields extends string = string,
  WritesEvents extends string = string,
  ReadsEvents extends string = string,
> extends AccessOwner<WritesFields, ReadsFields, WritesEvents, ReadsEvents> {
  readonly id: string;
  readonly run: (view: SystemView) => void;
}

type WOf<U> = U extends AccessOwner<infer W, infer _R, infer _EW, infer _ER> ? W : never;
type ROf<U> = U extends AccessOwner<infer _W, infer R, infer _EW, infer _ER> ? R : never;
type EWOf<U> = U extends AccessOwner<infer _W, infer _R, infer EW, infer _ER> ? EW : never;
type EROf<U> = U extends AccessOwner<infer _W, infer _R, infer _EW, infer ER> ? ER : never;

/** Extracts the exact `SystemView` type accepted by a `defineRoutine` or `defineSystem` declaration (writes automatically grant reads!). */
export type ViewFor<U> = SystemView<WOf<U>, WOf<U> | ROf<U>, EWOf<U>, EWOf<U> | EROf<U>>;

type MergedView<W, R, U> = SystemView<
  FieldKeysOf<W> | WOf<U>,
  FieldKeysOf<W> | WOf<U> | FieldKeysOf<R> | ROf<U>,
  EventNamesOf<W> | EWOf<U>,
  EventNamesOf<W> | EWOf<U> | EventNamesOf<R> | EROf<U>
>;

function addField(fields: FieldHandle[], seen: Set<string>, f: FieldHandle): void {
  if (seen.has(f.key)) return;
  seen.add(f.key);
  fields.push(f);
}

function addEvent(events: AnyEventDef[], seen: Set<string>, ev: AnyEventDef): void {
  if (seen.has(ev.name)) return;
  seen.add(ev.name);
  events.push(ev);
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
    } else {
      addEvent(events, seenEvents, item);
    }
  }
  return { fields, events };
}

function mergeAccess(
  directWrites: ReadonlyArray<AccessItem> | undefined,
  directReads: ReadonlyArray<AccessItem> | undefined,
  uses: ReadonlyArray<AccessOwner> | undefined,
): {
  readonly writes: ReadonlyArray<FieldHandle>;
  readonly reads: ReadonlyArray<FieldHandle>;
  readonly writesEvents: ReadonlyArray<AnyEventDef>;
  readonly readsEvents: ReadonlyArray<AnyEventDef>;
} {
  const wDirect = splitAccess(directWrites ?? []);
  const rDirect = splitAccess(directReads ?? []);
  const writes: FieldHandle[] = [];
  const writesEvents: AnyEventDef[] = [];
  const seenW = new Set<string>();
  const seenWE = new Set<string>();
  for (const f of wDirect.fields) addField(writes, seenW, f);
  for (const e of wDirect.events) addEvent(writesEvents, seenWE, e);
  for (const u of uses ?? []) {
    for (const f of u.writes) addField(writes, seenW, f);
    for (const e of u.writesEvents) addEvent(writesEvents, seenWE, e);
  }
  // Subtract writes from merged reads so a system writing X and using a routine reading X never self-conflicts!
  const reads: FieldHandle[] = [];
  const readsEvents: AnyEventDef[] = [];
  const seenR = new Set<string>(seenW);
  const seenRE = new Set<string>(seenWE);
  for (const f of rDirect.fields) addField(reads, seenR, f);
  for (const e of rDirect.events) addEvent(readsEvents, seenRE, e);
  for (const u of uses ?? []) {
    for (const f of u.reads) addField(reads, seenR, f);
    for (const e of u.readsEvents) addEvent(readsEvents, seenRE, e);
  }
  return { writes, reads, writesEvents, readsEvents };
}

/** Declares a reusable simulation routine with explicit `writes`/`reads`/`uses` grants — callable directly AND composable via `uses: [...]`! */
export function defineRoutine<
  const W extends AccessItem = never,
  const R extends AccessItem = never,
  const U extends AccessOwner = never,
  Args extends ReadonlyArray<unknown> = [],
  Ret = void,
>(
  spec: {
    readonly writes?: ReadonlyArray<W>;
    readonly reads?: ReadonlyArray<R>;
    readonly uses?: ReadonlyArray<U>;
  } & (NoInfer<ValidateDisjoint<FieldKeysOf<W>, FieldKeysOf<R>>> extends never ? never : object)
    & (NoInfer<ValidateDisjoint<EventNamesOf<W>, EventNamesOf<R>>> extends never ? never : object),
  fn: (view: MergedView<W, R, U>, ...args: Args) => Ret,
): RoutineDef<
  FieldKeysOf<W> | WOf<U>,
  FieldKeysOf<R> | ROf<U>,
  EventNamesOf<W> | EWOf<U>,
  EventNamesOf<R> | EROf<U>,
  Args,
  Ret
> {
  const merged = mergeAccess(spec.writes, spec.reads, spec.uses);
  // Fresh wrapper so passing the same helper function into two defineRoutine calls never mutates or clobbers grants!
  const invoke: typeof fn = (view, ...args) => fn(view, ...args);
  return Object.assign(invoke, merged);
}

/** Declares a pure ECS simulation system (no manual phase numbers — order is declared via `makeWorld({ schedule })`!). */
export function defineSystem<
  const W extends AccessItem = never,
  const R extends AccessItem = never,
  const U extends AccessOwner = never,
>(
  spec: {
    readonly id: string;
    readonly writes?: ReadonlyArray<W>;
    readonly reads?: ReadonlyArray<R>;
    readonly uses?: ReadonlyArray<U>;
    readonly run: (view: MergedView<W, R, U>) => void;
  } & (NoInfer<ValidateDisjoint<FieldKeysOf<W>, FieldKeysOf<R>>> extends never ? never : object)
    & (NoInfer<ValidateDisjoint<EventNamesOf<W>, EventNamesOf<R>>> extends never ? never : object),
): SystemDef<
  FieldKeysOf<W> | WOf<U>,
  FieldKeysOf<R> | ROf<U>,
  EventNamesOf<W> | EWOf<U>,
  EventNamesOf<R> | EROf<U>
> {
  if (spec.id.trim().length === 0) throw new RangeError(`Invalid system id: "${spec.id}"`);
  const merged = mergeAccess(spec.writes, spec.reads, spec.uses);
  return {
    id: spec.id,
    ...merged,
    run: (view: SystemView) => {
      spec.run(view);
    },
  };
}
