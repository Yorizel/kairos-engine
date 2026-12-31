// Internal plugin merger and strict upfront validator (owns/reads, tags, fields, stats, prefabs, cues — zero late mid-tick crashes!).

import { validateColumnValue } from "./_storage.ts";
import { validateActionDef, validateProfileTags, type ActionDef, type CompiledProfile } from "./actions.ts";
import type { AnyComponentDef } from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { PluginCueRule, PluginDef } from "./plugin.ts";
import type { PrefabDef } from "./prefab.ts";
import type { Conversion, StatDef, StatEdge, StatStore } from "./stats.ts";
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
  readonly prefabs: PrefabDef[];
  readonly cues: PluginCueRule[];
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
  if (p.prefabs !== undefined) cfg.prefabs.push(...p.prefabs);
  if (p.cues !== undefined) cfg.cues.push(...p.cues);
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
    prefabs: [],
    cues: [],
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

export function registerSystems(
  rawSystems: ReadonlyArray<SystemDef>,
  knownFields: ReadonlySet<string>,
): { readonly systemsById: Map<string, SystemDef>; readonly systems: SystemDef[] } {
  validateSystemAccess(rawSystems, knownFields);
  const systemsById = new Map<string, SystemDef>();
  const systems: SystemDef[] = [];
  for (const sys of rawSystems) {
    if (systemsById.has(sys.id)) throw new RangeError(`Duplicate system "${sys.id}"`);
    systemsById.set(sys.id, sys);
    systems.push(sys);
  }
  systems.sort((a, b) => a.phase - b.phase);
  return { systemsById, systems };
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

export interface WorldRefEnv {
  readonly tagGraph: TagGraph;
  readonly stats: StatStore;
  readonly knownFieldKeys: ReadonlySet<string>;
  readonly compDefByName: ReadonlyMap<string, AnyComponentDef>;
  readonly prefabsById: ReadonlyMap<string, PrefabDef>;
}

export function validateEffectRefs(effect: EffectOp, env: WorldRefEnv): void {
  if (effect.op === "add" || effect.op === "max") {
    if (!env.knownFieldKeys.has(effect.field.key)) throw new RangeError(`Effect references unknown field "${effect.field.key}"`);
    if (typeof effect.value !== "number") {
      for (const term of effect.value.terms ?? []) env.stats.graph.indexOf(term.stat);
    }
  } else if (effect.op === "spawn") {
    if (!env.prefabsById.has(effect.prefabId)) throw new RangeError(`Effect references unknown Prefab "${effect.prefabId}"`);
  }
}

export function validateActionRefs(action: ActionDef, env: WorldRefEnv): void {
  validateActionDef(action, env.tagGraph);
  for (const mod of action.statModifiers) env.stats.validateModifier(mod);
  for (const ef of action.effects) validateEffectRefs(ef, env);
  for (const w of action.windows) {
    for (const ef of w.effects) validateEffectRefs(ef, env);
  }
}

export function validateProfileRefs(profile: CompiledProfile, env: WorldRefEnv): void {
  validateProfileTags(profile, env.tagGraph);
  for (const mod of profile.passiveModifiers) env.stats.validateModifier(mod);
  for (const a of profile.actions) validateActionRefs(a, env);
}

function validatePrefabComponents(prefab: PrefabDef, env: WorldRefEnv): void {
  for (const spec of prefab.components ?? []) {
    const reg = env.compDefByName.get(spec.component.name);
    if (reg !== spec.component) throw new RangeError(`Prefab "${prefab.id}" references unregistered component "${spec.component.name}"`);
    if (spec.values === undefined) continue;
    const fieldsByName = new Map(spec.component.fieldList.map((f) => [f.field, f]));
    for (const [k, v] of Object.entries(spec.values)) {
      const handle = fieldsByName.get(k);
      if (handle === undefined) throw new RangeError(`Prefab "${prefab.id}" sets unknown field "${spec.component.name}.${k}"`);
      validateColumnValue(handle.kind, v);
    }
  }
}

function validateOnePrefab(prefab: PrefabDef, env: WorldRefEnv): void {
  validatePrefabComponents(prefab, env);
  if (prefab.ownerField !== undefined) {
    if (!env.knownFieldKeys.has(prefab.ownerField.key) || prefab.ownerField.kind !== "entity") {
      throw new RangeError(`Prefab "${prefab.id}" has invalid ownerField "${prefab.ownerField.key}"`);
    }
  }
  for (const [statName, base] of Object.entries(prefab.stats ?? {})) {
    env.stats.graph.indexOf(statName);
    if (!Number.isFinite(base)) throw new RangeError(`Prefab "${prefab.id}" has non-finite base for stat "${statName}"`);
  }
  for (const mod of prefab.modifiers ?? []) env.stats.validateModifier(mod);
  for (const tagSpec of prefab.tags ?? []) {
    if (typeof tagSpec === "string") {
      env.tagGraph.bitOf(tagSpec);
    } else {
      env.tagGraph.bitOf(tagSpec.tag);
      if (!Number.isInteger(tagSpec.ticks) || tagSpec.ticks <= 0) {
        throw new RangeError(`Prefab "${prefab.id}" has invalid tag ticks: ${String(tagSpec.ticks)}`);
      }
    }
  }
  if (prefab.profile !== undefined) validateProfileRefs(prefab.profile, env);
}

export function validateWorldDefinitions(
  cfg: MergedPluginConfig,
  prefabsById: Map<string, PrefabDef>,
  env: WorldRefEnv,
): void {
  for (const rule of cfg.rules) {
    env.tagGraph.bitOf(rule.when);
    env.tagGraph.bitOf(rule.target);
  }
  for (const prefab of cfg.prefabs) {
    if (prefabsById.has(prefab.id)) throw new RangeError(`Duplicate Prefab id "${prefab.id}"`);
    prefabsById.set(prefab.id, prefab);
  }
  for (const prefab of cfg.prefabs) validateOnePrefab(prefab, env);
  for (const action of cfg.actions) validateActionRefs(action, env);
  for (const cue of cfg.cues) {
    if (cue.key.trim().length === 0 || cue.cueId.trim().length === 0) {
      throw new RangeError(`Invalid PluginCueRule key="${cue.key}" cueId="${cue.cueId}"`);
    }
    if (cue.on === "on_tag_enter" && cue.key !== "*") env.tagGraph.bitOf(cue.key);
  }
}
