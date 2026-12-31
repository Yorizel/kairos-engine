// kairos/sim/plugin — Declarative PluginDef (tags, stats, actions, prefabs, cues, tables, inputs, events, fsms, components, systems).

import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { AnyComponentDef, FieldHandle, TableKey } from "./columns.ts";
import type { AnyEventDef } from "./events.ts";
import type { StateMachineDef } from "./fsm.ts";
import type { PrefabDef } from "./prefab.ts";
import type { Conversion, StatDef, StatEdge } from "./stats.ts";
import type { SystemDef } from "./system.ts";
import type { InteractionRule } from "./tags.ts";

export type { TableKey };

export interface TableEntry {
  readonly id: string;
  readonly register: (token: object) => void;
}

export const Table = {
  define<T>(id: string): TableKey<T> {
    if (id.trim().length === 0 || id !== id.trim()) throw new RangeError(`Invalid TableKey id: "${id}"`);
    const byWorld = new WeakMap<object, Readonly<T>>();
    return {
      id,
      readFrom: (token) => byWorld.get(token),
      bindTo: (token, data) => { byWorld.set(token, data); },
    };
  },
  entry<T>(key: TableKey<T>, data: Readonly<T>): TableEntry {
    return {
      id: key.id,
      register: (token) => { key.bindTo(token, data); },
    };
  },
};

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
  readonly inputs?: PluginInputBindings;
  readonly events?: ReadonlyArray<AnyEventDef>;
  readonly fsms?: ReadonlyArray<StateMachineDef>;
  readonly components?: ReadonlyArray<AnyComponentDef>;
  readonly systems?: ReadonlyArray<SystemDef>;
}

export const Plugin = {
  make(spec: PluginDef): PluginDef {
    if (spec.id.trim().length === 0 || spec.id !== spec.id.trim()) {
      throw new RangeError(`Invalid plugin id: "${spec.id}"`);
    }
    return spec;
  },
};
