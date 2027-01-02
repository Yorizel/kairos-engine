// kairos/sim/plugin — Composable Full-ECS Data-Driven PluginDef (`requires`, composite `plugins`, mergeable `defineCatalog`/`bindCatalog`, `defineTable`/`bindTable`, `onRestore`).

import type { CueQueue } from "./_cues.ts";
import type { ActionDef, ActionRuntime, CompiledProfile } from "./actions.ts";
import type { AnyComponentDef, CatalogKey, ComponentShape, FieldHandle, ReadonlyNumericColumn, TableKey } from "../protocol/columns.ts";
import type { AnyEventDef, EventDef, EventView } from "./events.ts";
import type { StateMachineDef } from "./fsm.ts";
import type { PrefabDef } from "./prefab.ts";
import type { Conversion, StatDef, StatEdge } from "./stats.ts";
import type { EntityQuerySpec, EntityQueryView, SystemDef, SystemStatsView, SystemTagsView } from "./system.ts";
import type { InteractionRule } from "./tags.ts";
import type { ControllerId, EntityId, SimTick } from "../protocol/ids.ts";
import type { DenseSlot } from "../protocol/columns.ts";

export interface RestoreClockView {
  readonly tick: SimTick;
  readonly fixedDt: number;
  readonly seed: number;
}

export type ReadonlyCueQueue = Omit<CueQueue, "emit" | "emitContactAt" | "clear">;

export type ReadonlyActionsView = Readonly<
  Pick<ActionRuntime, "isActive" | "activeAction" | "activeDef" | "activeGen" | "localTick" | "profileOf" | "compiledAction">
>;

/** Read-only World view passed to `PluginDef.onRestore` for rebuilding derived caches after `world.restore()` (no RNG stream mutation!). */
export interface RestoreWorldView {
  readonly clock: RestoreClockView;
  readonly tags: SystemTagsView;
  readonly stats: SystemStatsView;
  readonly entityCount: number;
  query(spec: EntityQuerySpec): EntityQueryView;
  read<K extends string>(field: FieldHandle<K>): ReadonlyNumericColumn;
  get<K extends string>(entity: EntityId, field: FieldHandle<K>): number;
  ref<K extends string>(field: FieldHandle<K, "entity">, slot: DenseSlot): EntityId | 0;
  single(component: AnyComponentDef): DenseSlot;
  table<T>(key: TableKey<T>): Readonly<T>;
  catalog<T>(key: CatalogKey<T>): Readonly<Record<string, Readonly<T>>>;
  slotOf(entity: EntityId): DenseSlot | undefined;
  entityAt(slot: DenseSlot): EntityId;
  isAlive(entity: EntityId): boolean;
  has(entity: EntityId, component: AnyComponentDef): boolean;
}

/** Read-only World view for authoritative seat-filtered network projections (`makeHost({ view })`) and thin-client read models. */
export interface ProjectWorldView extends RestoreWorldView {
  readonly actions: ReadonlyActionsView;
  readonly cues: ReadonlyCueQueue;
  events<Name extends string, Shape extends ComponentShape>(event: EventDef<Name, Shape>): EventView<Shape>;
  entityOf(controller: ControllerId): EntityId | 0;
  controllerOf(entity: EntityId): ControllerId | 0;
}

export type { CatalogKey, TableKey };

export interface TableEntry {
  readonly id: string;
  readonly register: (token: object) => void;
}

export function defineTable<T>(id: string): TableKey<T> {
  if (id.trim().length === 0 || id !== id.trim()) throw new RangeError(`Invalid TableKey id: "${id}"`);
  const byWorld = new WeakMap<object, Readonly<T>>();
  return {
    id,
    readFrom: (token) => byWorld.get(token),
    bindTo: (token, data) => { byWorld.set(token, data); },
  };
}

export function bindTable<T>(key: TableKey<T>, data: Readonly<T>): TableEntry {
  return {
    id: key.id,
    register: (token) => { key.bindTo(token, data); },
  };
}

export interface CatalogEntry {
  readonly id: string;
  readonly keyRef: object;
  readonly entries: Readonly<Record<string, unknown>>;
  readonly mergeInto: (token: object, orderedKeys: ReadonlyArray<string>, isLast: boolean) => void;
}

/** Defines a data-driven Catalog key that multiple independent plugins can contribute rows to (merged deterministically at World assembly; duplicate keys throw!). */
export function defineCatalog<T>(id: string): CatalogKey<T> {
  if (id.trim().length === 0 || id !== id.trim()) throw new RangeError(`Invalid CatalogKey id: "${id}"`);
  const byWorld = new WeakMap<object, Readonly<Record<string, Readonly<T>>>>();
  return {
    id,
    readFrom: (token) => byWorld.get(token),
    bindTo: (token, data) => { byWorld.set(token, data); },
  };
}

export function bindCatalog<T>(key: CatalogKey<T>, entries: Readonly<Record<string, Readonly<T>>>): CatalogEntry {
  return {
    id: key.id,
    keyRef: key,
    entries,
    mergeInto(token, orderedKeys, isLast): void {
      const prev = key.readFrom(token);
      const next: Record<string, Readonly<T>> = prev === undefined ? {} : { ...prev };
      for (const [k, v] of Object.entries(entries)) next[k] = v;
      if (!isLast) { key.bindTo(token, next); return; }
      const sorted: Record<string, Readonly<T>> = {};
      for (const k of orderedKeys) {
        const val = next[k];
        if (val !== undefined) sorted[k] = val;
      }
      key.bindTo(token, Object.freeze(sorted));
    },
  };
}

export interface PluginCueRule {
  readonly on: "on_window" | "on_tag_enter" | "on_contact";
  readonly key: string;
  readonly cueId: string;
}

export interface HoldInputRule {
  readonly action: string;
  readonly tag: string;
}

export interface AxisInputRule {
  readonly axisId: string;
  readonly x: FieldHandle;
  readonly y?: FieldHandle;
  readonly magnitude?: FieldHandle;
}

export interface PluginInputBindings {
  readonly holds?: ReadonlyArray<HoldInputRule>;
  readonly axes?: ReadonlyArray<AxisInputRule>;
}

export interface PluginDef {
  readonly id: string;
  /** Optional list of required plugin IDs validated at `makeWorld()` assembly time (clear error if missing!). */
  readonly requires?: ReadonlyArray<string>;
  /** Optional nested/composite plugins flattened deterministically (shared diamond references deduplicated by id!). */
  readonly plugins?: ReadonlyArray<PluginDef>;
  readonly tags?: ReadonlyArray<string>;
  readonly tagEdges?: ReadonlyArray<readonly [string, string]>;
  readonly interactionRules?: ReadonlyArray<InteractionRule>;
  readonly stats?: ReadonlyArray<StatDef>;
  readonly statEdges?: ReadonlyArray<StatEdge>;
  readonly conversions?: ReadonlyArray<Conversion>;
  readonly actions?: ReadonlyArray<ActionDef>;
  /** Optional CompiledProfiles registered for deterministic `world.save()` / `world.restore()` lookup. */
  readonly profiles?: ReadonlyArray<CompiledProfile>;
  readonly prefabs?: ReadonlyArray<PrefabDef>;
  readonly cues?: ReadonlyArray<PluginCueRule>;
  readonly tables?: ReadonlyArray<TableEntry>;
  readonly catalogs?: ReadonlyArray<CatalogEntry>;
  readonly inputs?: PluginInputBindings;
  readonly events?: ReadonlyArray<AnyEventDef>;
  readonly fsms?: ReadonlyArray<StateMachineDef>;
  readonly components?: ReadonlyArray<AnyComponentDef>;
  readonly systems?: ReadonlyArray<SystemDef>;
  /** Optional deterministic hook invoked after `world.restore()` completes (e.g. rebuilding derived caches). */
  readonly onRestore?: (world: RestoreWorldView) => void;
}

export function definePlugin(spec: PluginDef): PluginDef {
  if (spec.id.trim().length === 0 || spec.id !== spec.id.trim()) {
    throw new RangeError(`Invalid plugin id: "${spec.id}"`);
  }
  return spec;
}
