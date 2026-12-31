// kairos/sim/plugin — Declarative PluginDef data spec consumed directly by makeWorld({ plugins }).

import type { ActionDef } from "./actions.ts";
import type { ComponentDef } from "./columns.ts";
import type { Conversion, StatDef, StatEdge } from "./stats.ts";
import type { InteractionRule } from "./tags.ts";
import type { SystemDef } from "./world.ts";

export interface PluginDef {
  readonly id: string;
  readonly version: string;
  readonly tags?: ReadonlyArray<string>;
  readonly tagEdges?: ReadonlyArray<readonly [string, string]>;
  readonly interactionRules?: ReadonlyArray<InteractionRule>;
  readonly stats?: ReadonlyArray<StatDef>;
  readonly statEdges?: ReadonlyArray<StatEdge>;
  readonly conversions?: ReadonlyArray<Conversion>;
  readonly actions?: ReadonlyArray<ActionDef>;
  readonly sequences?: ReadonlyArray<string>;
  readonly sequenceEdges?: ReadonlyArray<readonly [string, string]>;
  readonly components?: ReadonlyArray<ComponentDef>;
  readonly systems?: ReadonlyArray<SystemDef>;
}

export const Plugin = {
  make(spec: PluginDef): PluginDef {
    if (spec.id.trim().length === 0 || spec.id !== spec.id.trim()) {
      throw new RangeError(`Invalid plugin id: "${spec.id}"`);
    }
    if (spec.version.trim().length === 0 || spec.version !== spec.version.trim()) {
      throw new RangeError(`Invalid plugin version: "${spec.version}"`);
    }
    return spec;
  },
};
