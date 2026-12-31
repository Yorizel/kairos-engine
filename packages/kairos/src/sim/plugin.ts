// kairos/sim/plugin — Declarative PluginDef (tags, stats, actions, prefabs, declarative cues, static typed tables, components, systems).

import type { SocketId } from "../protocol/ids.ts";
import type { ActionDef } from "./actions.ts";
import type { AnyComponentDef, TableKey } from "./columns.ts";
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
    const byWorld = new WeakMap<object, T>();
    return {
      id,
      readFrom: (token) => byWorld.get(token),
      bindTo: (token, data) => { byWorld.set(token, data); },
    };
  },
  entry<T>(key: TableKey<T>, data: T): TableEntry {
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
  readonly socket?: SocketId;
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
  readonly prefabs?: ReadonlyArray<PrefabDef>;
  readonly cues?: ReadonlyArray<PluginCueRule>;
  readonly tables?: ReadonlyArray<TableEntry>;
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
