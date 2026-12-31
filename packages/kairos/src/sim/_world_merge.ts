// Internal plugin merger and strict owns/reads phase validator (zero cycle, <= 5 params).

import type { ActionDef } from "./actions.ts";
import type { AnyComponentDef } from "./columns.ts";
import type { PluginDef } from "./plugin.ts";
import type { Conversion, StatDef, StatEdge } from "./stats.ts";
import type { SystemDef } from "./system.ts";
import type { InteractionRule, TagGraph } from "./tags.ts";

export interface MergedPluginConfig {
  readonly tags: string[];
  readonly tagEdges: Array<readonly [string, string]>;
  readonly rules: InteractionRule[];
  readonly stats: StatDef[];
  readonly statEdges: StatEdge[];
  readonly conversions: Conversion[];
  readonly actions: ActionDef[];
  readonly sequences: string[];
  readonly sequenceEdges: Array<readonly [string, string]>;
  readonly components: AnyComponentDef[];
  readonly systems: SystemDef[];
}

function appendPlugin(cfg: MergedPluginConfig, p: PluginDef): void {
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

export function mergePlugins(plugins: ReadonlyArray<PluginDef>): MergedPluginConfig {
  const cfg: MergedPluginConfig = {
    tags: [],
    tagEdges: [],
    rules: [],
    stats: [],
    statEdges: [],
    conversions: [],
    actions: [],
    sequences: [],
    sequenceEdges: [],
    components: [],
    systems: [],
  };
  const seen = new Set<string>();
  for (const p of plugins) {
    if (seen.has(p.id)) throw new RangeError(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    appendPlugin(cfg, p);
  }
  return cfg;
}

// Strictly enforces: (1) every owns/reads field exists, (2) no two writers in same phase, (3) NO reader + writer in same phase!
export function validateSystemAccess(
  systems: ReadonlyArray<SystemDef>,
  knownFieldKeys: ReadonlySet<string>,
): void {
  const ownsByPhase = new Map<number, Set<string>>();
  const readsByPhase = new Map<number, Set<string>>();

  for (const sys of systems) {
    let owned = ownsByPhase.get(sys.phase);
    if (owned === undefined) {
      owned = new Set<string>();
      ownsByPhase.set(sys.phase, owned);
    }
    let read = readsByPhase.get(sys.phase);
    if (read === undefined) {
      read = new Set<string>();
      readsByPhase.set(sys.phase, read);
    }
    for (const f of sys.owns) {
      if (!knownFieldKeys.has(f.key)) throw new RangeError(`System "${sys.id}" owns unknown field "${f.key}"`);
      if (owned.has(f.key)) throw new RangeError(`Phase ${String(sys.phase)} has conflicting writers on "${f.key}" (system "${sys.id}")`);
      if (read.has(f.key)) throw new RangeError(`Phase ${String(sys.phase)} has reader + writer conflict on "${f.key}" (system "${sys.id}")`);
      owned.add(f.key);
    }
    for (const f of sys.reads) {
      if (!knownFieldKeys.has(f.key)) throw new RangeError(`System "${sys.id}" reads unknown field "${f.key}"`);
      if (owned.has(f.key)) throw new RangeError(`Phase ${String(sys.phase)} has reader + writer conflict on "${f.key}" (system "${sys.id}")`);
      read.add(f.key);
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
