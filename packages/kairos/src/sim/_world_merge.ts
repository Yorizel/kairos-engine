// Internal plugin/option merger and upfront validator for makeWorld (keeps world.ts <= 350 lines).

import type { ActionDef } from "./actions.ts";
import type { ComponentDef } from "./columns.ts";
import type { PluginDef } from "./plugin.ts";
import type { Conversion, StatDef, StatEdge } from "./stats.ts";
import type { InteractionRule, TagGraph } from "./tags.ts";
import type { SystemDef, WorldOptions } from "./world.ts";

export interface MergedWorldConfig {
  readonly tags: string[];
  readonly tagEdges: Array<readonly [string, string]>;
  readonly rules: InteractionRule[];
  readonly stats: StatDef[];
  readonly statEdges: StatEdge[];
  readonly conversions: Conversion[];
  readonly actions: ActionDef[];
  readonly sequences: string[];
  readonly sequenceEdges: Array<readonly [string, string]>;
  readonly components: ComponentDef[];
  readonly systems: SystemDef[];
}

function appendPlugin(cfg: MergedWorldConfig, p: PluginDef): void {
  if (p.tags !== undefined) cfg.tags.push(...p.tags);
  if (p.tagEdges !== undefined) cfg.tagEdges.push(...p.tagEdges);
  if (p.interactionRules !== undefined) cfg.rules.push(...p.interactionRules);
  if (p.stats !== undefined) cfg.stats.push(...p.stats);
  if (p.statEdges !== undefined) cfg.statEdges.push(...p.statEdges);
  if (p.conversions !== undefined) cfg.conversions.push(...p.conversions);
  if (p.actions !== undefined) cfg.actions.push(...p.actions);
  if (p.sequences !== undefined) cfg.sequences.push(...p.sequences);
  if (p.sequenceEdges !== undefined) cfg.sequenceEdges.push(...p.sequenceEdges);
  if (p.components !== undefined) cfg.components.push(...p.components);
  if (p.systems !== undefined) cfg.systems.push(...p.systems);
}

export function mergeWorldOptions(options: WorldOptions): MergedWorldConfig {
  const cfg: MergedWorldConfig = {
    tags: [...(options.tags ?? [])],
    tagEdges: [...(options.tagEdges ?? [])],
    rules: [...(options.interactionRules ?? [])],
    stats: [...(options.stats ?? [])],
    statEdges: [...(options.statEdges ?? [])],
    conversions: [...(options.conversions ?? [])],
    actions: [...(options.actions ?? [])],
    sequences: [...(options.sequences ?? [])],
    sequenceEdges: [...(options.sequenceEdges ?? [])],
    components: [...(options.components ?? [])],
    systems: [...(options.systems ?? [])],
  };
  const seen = new Set<string>();
  for (const p of options.plugins ?? []) {
    if (seen.has(p.id)) throw new RangeError(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    appendPlugin(cfg, p);
  }
  return cfg;
}

export function validateSamePhaseOwns(systems: ReadonlyArray<SystemDef>): void {
  const ownsByPhase = new Map<number, Set<string>>();
  for (const sys of systems) {
    let owned = ownsByPhase.get(sys.phase);
    if (owned === undefined) {
      owned = new Set<string>();
      ownsByPhase.set(sys.phase, owned);
    }
    for (const col of sys.owns) {
      if (owned.has(col)) {
        throw new RangeError(`Phase ${String(sys.phase)} has conflicting owns on "${col}" (system "${sys.id}")`);
      }
      owned.add(col);
    }
  }
}

export function validateOrderedSystems(
  systems: ReadonlyArray<SystemDef>,
  systemsById: ReadonlyMap<string, SystemDef>,
  ordered: ReadonlyArray<SystemDef>,
): void {
  if (ordered.length !== systems.length) throw new RangeError("setSystems requires the exact set of registered systems");
  const seen = new Set<string>();
  let prevPhase: number | undefined;
  for (const sys of ordered) {
    if (systemsById.get(sys.id) !== sys || seen.has(sys.id)) {
      throw new RangeError(`Invalid or unregistered system "${sys.id}" in setSystems`);
    }
    if (prevPhase !== undefined && sys.phase < prevPhase) {
      throw new RangeError(`setSystems violates monotonic phase order at "${sys.id}"`);
    }
    prevPhase = sys.phase;
    seen.add(sys.id);
  }
}

export function registerInitialSystems(
  initial: ReadonlyArray<SystemDef>,
  systemsById: Map<string, SystemDef>,
  systems: SystemDef[],
): void {
  validateSamePhaseOwns(initial);
  for (const sys of initial) {
    if (systemsById.has(sys.id)) throw new RangeError(`Duplicate system "${sys.id}"`);
    systemsById.set(sys.id, sys);
    systems.push(sys);
  }
  systems.sort((a, b) => a.phase - b.phase);
}

export function validateWorldTags(
  tagGraph: TagGraph,
  rules: ReadonlyArray<InteractionRule>,
  actions: ReadonlyArray<ActionDef>,
): void {
  for (const rule of rules) {
    tagGraph.bitOf(rule.when);
    tagGraph.bitOf(rule.target);
  }
  for (const action of actions) {
    for (const tag of action.grantTags) tagGraph.bitOf(tag);
    for (const blocker of action.blockedByTags) tagGraph.bitOf(blocker);
    for (const w of action.windows) {
      for (const tag of w.grantTags) tagGraph.bitOf(tag);
    }
  }
}
