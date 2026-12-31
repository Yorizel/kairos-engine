// Internal plugin merger and strict upfront validator (owns/reads, tags, fields, stats, prefabs, cues — zero late mid-tick crashes!).

import { cueBinding, type CueBinding } from "../protocol/cue.ts";
import { validateColumnValue } from "./_storage.ts";
import { validateActionDef } from "./_action_patch.ts";
import type { ColumnEntry } from "./_world_ecs.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { AnyComponentDef, FieldHandle } from "./columns.ts";
import type { EffectOp } from "./effects.ts";
import type { PluginCueRule, PluginDef, TableEntry } from "./plugin.ts";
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
  readonly tables: TableEntry[];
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
  if (p.tables !== undefined) cfg.tables.push(...p.tables);
  if (p.components !== undefined) cfg.components.push(...p.components);
  if (p.systems !== undefined) cfg.systems.push(...p.systems);
}

export function mergePlugins(plugins: ReadonlyArray<PluginDef>): MergedPluginConfig {
  const cfg: MergedPluginConfig = {
    tags: [], tagEdges: [], rules: [], stats: [], statEdges: [], conversions: [],
    actions: [], prefabs: [], cues: [], tables: [], components: [], systems: [],
  };
  const seen = new Set<string>();
  for (const p of plugins) {
    if (seen.has(p.id)) throw new RangeError(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    appendPlugin(cfg, p);
  }
  return cfg;
}

function validateSystemAccess(
  systems: ReadonlyArray<SystemDef>,
  knownFieldKeys: ReadonlySet<string>,
): void {
  const ownsByPhase = new Map<number, Set<string>>();
  const readsByPhase = new Map<number, Set<string>>();

  for (const sys of systems) {
    const owned = ownsByPhase.get(sys.phase) ?? new Set<string>();
    const read = readsByPhase.get(sys.phase) ?? new Set<string>();
    ownsByPhase.set(sys.phase, owned);
    readsByPhase.set(sys.phase, read);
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

export function validateSpawnValuesForStore(
  compDefByName: ReadonlyMap<string, AnyComponentDef>,
  columnsByKey: ReadonlyMap<string, ColumnEntry>,
  values: Readonly<Record<string, Readonly<Record<string, number>>>> | undefined,
): void {
  if (values === undefined) return;
  for (const [compName, fieldMap] of Object.entries(values)) {
    if (!compDefByName.has(compName)) {
      throw new RangeError(`SpawnOptions.values references unknown component "${compName}"`);
    }
    for (const [fieldName, val] of Object.entries(fieldMap)) {
      const entry = columnsByKey.get(`${compName}.${fieldName}`);
      if (entry === undefined) throw new RangeError(`SpawnOptions.values references unknown field "${compName}.${fieldName}"`);
      validateColumnValue(entry.backing.field.kind, val);
    }
  }
}

export function bindStaticTables(entries: ReadonlyArray<TableEntry>): object {
  const token = {};
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) throw new RangeError(`Duplicate static table "${entry.id}"`);
    seen.add(entry.id);
    entry.register(token);
  }
  return token;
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
  for (const [i, sys] of ordered.entries()) {
    if (systemsById.get(sys.id) !== sys || seen.has(sys.id)) {
      throw new RangeError(`Invalid or unregistered system "${sys.id}" in setSystems`);
    }
    if (sys.phase < (ordered[i - 1]?.phase ?? sys.phase)) {
      throw new RangeError(`setSystems violates monotonic phase order at "${sys.id}"`);
    }
    seen.add(sys.id);
  }
}

export interface WorldRefEnv {
  readonly tagGraph: TagGraph;
  readonly stats: StatStore;
  readonly columnsByKey: ReadonlyMap<string, ColumnEntry>;
  readonly compDefByName: ReadonlyMap<string, AnyComponentDef>;
  readonly prefabsById: ReadonlyMap<string, PrefabDef>;
}

/** A handle is caller data: only the registered column says what kind the field really is. */
function requireRegisteredField(field: FieldHandle, env: WorldRefEnv): void {
  const registered = env.columnsByKey.get(field.key)?.backing.field;
  if (registered === undefined) throw new RangeError(`Reference to unknown field "${field.key}"`);
  if (registered.kind !== field.kind) throw new RangeError(`Field "${field.key}" is "${registered.kind}", not "${field.kind}"`);
}

function validateEffectRefs(effect: EffectOp, env: WorldRefEnv): void {
  if (effect.op === "add" || effect.op === "max") {
    requireRegisteredField(effect.field, env);
    if (typeof effect.value !== "number") {
      for (const term of effect.value.terms ?? []) env.stats.graph.indexOf(term.stat);
    }
  } else if (effect.op === "spawn") {
    if (!env.prefabsById.has(effect.prefabId)) throw new RangeError(`Effect references unknown Prefab "${effect.prefabId}"`);
  }
}

function validateActionRefs(action: ActionDef, env: WorldRefEnv): void {
  validateActionDef(action, env.tagGraph);
  for (const fg of action.gate?.fields ?? []) requireRegisteredField(fg.field, env);
  for (const mod of action.statModifiers) env.stats.validateModifier(mod);
  for (const ef of action.effects) validateEffectRefs(ef, env);
  for (const w of action.windows) {
    for (const ef of w.effects) validateEffectRefs(ef, env);
  }
}

export function validateProfileRefs(profile: CompiledProfile, env: WorldRefEnv): void {
  for (const tag of profile.passiveTags) env.tagGraph.bitOf(tag);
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

function validatePrefabOwner(prefab: PrefabDef, env: WorldRefEnv): void {
  const { ownerField } = prefab;
  if (ownerField === undefined) return;
  requireRegisteredField(ownerField, env);
  const attached = prefab.components?.some((spec) => spec.component.name === ownerField.component) ?? false;
  if (ownerField.kind !== "entity" || !attached) {
    throw new RangeError(`Prefab "${prefab.id}" ownerField "${ownerField.key}" must be an entity field of one of its components`);
  }
}

function validateOnePrefab(prefab: PrefabDef, env: WorldRefEnv): void {
  validatePrefabComponents(prefab, env);
  validatePrefabOwner(prefab, env);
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

export interface TriggerCueIndex {
  readonly byKey: ReadonlyMap<string, ReadonlyArray<CueBinding>>;
  readonly wildcard: ReadonlyArray<CueBinding>;
}

export interface CompiledCueIndex {
  readonly onWindow: TriggerCueIndex;
  readonly onTagEnter: TriggerCueIndex;
  readonly onContact: TriggerCueIndex;
  readonly hasContactCues: boolean;
}

function makeMutableCueBucket(): { readonly byKey: Map<string, CueBinding[]>; readonly wildcard: CueBinding[] } {
  return { byKey: new Map<string, CueBinding[]>(), wildcard: [] };
}

export function compileCueIndex(rules: ReadonlyArray<PluginCueRule>): CompiledCueIndex {
  const onWindow = makeMutableCueBucket();
  const onTagEnter = makeMutableCueBucket();
  const onContact = makeMutableCueBucket();
  for (const rule of rules) {
    const target = rule.on === "on_window" ? onWindow : rule.on === "on_tag_enter" ? onTagEnter : onContact;
    const binding = cueBinding(rule.on, rule.key, rule.cueId, rule.socket);
    if (rule.key === "*") {
      target.wildcard.push(binding);
    } else {
      const list = target.byKey.get(rule.key);
      if (list === undefined) target.byKey.set(rule.key, [binding]);
      else list.push(binding);
    }
  }
  return {
    onWindow,
    onTagEnter,
    onContact,
    hasContactCues: onContact.byKey.size > 0 || onContact.wildcard.length > 0,
  };
}
