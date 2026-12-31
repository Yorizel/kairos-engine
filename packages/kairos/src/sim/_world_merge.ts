// Internal plugin merger and strict upfront validator (owns/reads for fields & events, tags, stats, prefabs, inputs, fsms, cues).

import { cueBinding, type CueBinding } from "../protocol/cue.ts";
import { validateActionDef } from "./_action_patch.ts";
import { validateColumnValue } from "./_storage.ts";
import type { ColumnEntry } from "./_world_ecs.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { AnyComponentDef, FieldHandle } from "./columns.ts";
import { validateEffectOp, validateTagQuery, type EffectOp } from "./effects.ts";
import type { AnyEventDef } from "./events.ts";
import type { StateMachineDef } from "./fsm.ts";
import type { AxisInputRule, HoldInputRule, PluginCueRule, PluginDef, TableEntry } from "./plugin.ts";
import type { PrefabDef, PrefabPart } from "./prefab.ts";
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
  readonly profiles: CompiledProfile[];
  readonly prefabs: PrefabDef[];
  readonly cues: PluginCueRule[];
  readonly tables: TableEntry[];
  readonly holds: HoldInputRule[];
  readonly axes: AxisInputRule[];
  readonly events: AnyEventDef[];
  readonly fsms: StateMachineDef[];
  readonly components: AnyComponentDef[];
  readonly systems: SystemDef[];
}

function appendPluginData(cfg: MergedPluginConfig, p: PluginDef): void {
  if (p.tags !== undefined) cfg.tags.push(...p.tags);
  if (p.tagEdges !== undefined) cfg.tagEdges.push(...p.tagEdges);
  if (p.interactionRules !== undefined) cfg.rules.push(...p.interactionRules);
  if (p.stats !== undefined) cfg.stats.push(...p.stats);
  if (p.statEdges !== undefined) cfg.statEdges.push(...p.statEdges);
  if (p.conversions !== undefined) cfg.conversions.push(...p.conversions);
  if (p.actions !== undefined) cfg.actions.push(...p.actions);
  if (p.profiles !== undefined) cfg.profiles.push(...p.profiles);
  if (p.prefabs !== undefined) cfg.prefabs.push(...p.prefabs);
}

function appendPluginRuntime(cfg: MergedPluginConfig, p: PluginDef): void {
  if (p.cues !== undefined) cfg.cues.push(...p.cues);
  if (p.tables !== undefined) cfg.tables.push(...p.tables);
  if (p.inputs?.holds !== undefined) cfg.holds.push(...p.inputs.holds);
  if (p.inputs?.axes !== undefined) cfg.axes.push(...p.inputs.axes);
  if (p.events !== undefined) cfg.events.push(...p.events);
  for (const fsm of p.fsms ?? []) {
    cfg.fsms.push(fsm);
    cfg.components.push(fsm.component);
    cfg.systems.push(fsm.system);
  }
  if (p.components !== undefined) cfg.components.push(...p.components);
  if (p.systems !== undefined) cfg.systems.push(...p.systems);
}

export function mergePlugins(plugins: ReadonlyArray<PluginDef>): MergedPluginConfig {
  const cfg: MergedPluginConfig = {
    tags: [], tagEdges: [], rules: [], stats: [], statEdges: [], conversions: [],
    actions: [], profiles: [], prefabs: [], cues: [], tables: [], holds: [], axes: [], events: [], fsms: [], components: [], systems: [],
  };
  const seen = new Set<string>();
  for (const p of plugins) {
    if (seen.has(p.id)) throw new RangeError(`Duplicate plugin id "${p.id}"`);
    seen.add(p.id);
    appendPluginData(cfg, p);
    appendPluginRuntime(cfg, p);
  }
  return cfg;
}

interface PhaseAccessCheck {
  readonly label: string;
  readonly sysId: string;
  readonly phase: number;
  readonly ownKeys: ReadonlyArray<string>;
  readonly readKeys: ReadonlyArray<string>;
  readonly known: ReadonlySet<string>;
  readonly ownsByPhase: Map<number, Set<string>>;
  readonly readsByPhase: Map<number, Set<string>>;
}

function checkPhaseKeys(c: PhaseAccessCheck): void {
  const owned = c.ownsByPhase.get(c.phase) ?? new Set<string>();
  const read = c.readsByPhase.get(c.phase) ?? new Set<string>();
  c.ownsByPhase.set(c.phase, owned);
  c.readsByPhase.set(c.phase, read);
  for (const k of c.ownKeys) {
    if (!c.known.has(k)) throw new RangeError(`System "${c.sysId}" owns unknown ${c.label} "${k}"`);
    if (owned.has(k)) throw new RangeError(`Phase ${String(c.phase)} has conflicting writers on ${c.label} "${k}" (system "${c.sysId}")`);
    if (read.has(k)) throw new RangeError(`Phase ${String(c.phase)} has reader + writer conflict on ${c.label} "${k}" (system "${c.sysId}")`);
    owned.add(k);
  }
  for (const k of c.readKeys) {
    if (!c.known.has(k)) throw new RangeError(`System "${c.sysId}" reads unknown ${c.label} "${k}"`);
    if (owned.has(k)) throw new RangeError(`Phase ${String(c.phase)} has reader + writer conflict on ${c.label} "${k}" (system "${c.sysId}")`);
    read.add(k);
  }
}

function validateSystemAccess(
  systems: ReadonlyArray<SystemDef>,
  knownFields: ReadonlySet<string>,
  knownEvents: ReadonlySet<string>,
): void {
  const fieldOwns = new Map<number, Set<string>>();
  const fieldReads = new Map<number, Set<string>>();
  const eventOwns = new Map<number, Set<string>>();
  const eventReads = new Map<number, Set<string>>();
  for (const sys of systems) {
    checkPhaseKeys({ label: "field", sysId: sys.id, phase: sys.phase, ownKeys: sys.owns.map((f) => f.key), readKeys: sys.reads.map((f) => f.key), known: knownFields, ownsByPhase: fieldOwns, readsByPhase: fieldReads });
    checkPhaseKeys({ label: "event", sysId: sys.id, phase: sys.phase, ownKeys: sys.ownsEvents.map((e) => e.name), readKeys: sys.readsEvents.map((e) => e.name), known: knownEvents, ownsByPhase: eventOwns, readsByPhase: eventReads });
  }
}

export function validateSpawnPartsForStore(
  compDefByName: ReadonlyMap<string, AnyComponentDef>,
  columnsByKey: ReadonlyMap<string, ColumnEntry>,
  parts: ReadonlyArray<PrefabPart> | undefined,
): void {
  if (parts === undefined) return;
  for (const p of parts) {
    const reg = compDefByName.get(p.component.name);
    if (reg !== p.component) {
      throw new RangeError(`SpawnOptions.parts references unregistered component "${p.component.name}"`);
    }
    if (p.values === undefined) continue;
    for (const [fieldName, val] of Object.entries(p.values)) {
      const entry = columnsByKey.get(`${p.component.name}.${fieldName}`);
      if (entry === undefined) throw new RangeError(`SpawnOptions.parts references unknown field "${p.component.name}.${fieldName}"`);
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
  knownEvents: ReadonlySet<string>,
): { readonly systemsById: Map<string, SystemDef>; readonly systems: SystemDef[] } {
  validateSystemAccess(rawSystems, knownFields, knownEvents);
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

function requireF64AxisField(field: FieldHandle, env: WorldRefEnv): void {
  requireRegisteredField(field, env);
  if (field.kind !== "f64") {
    throw new RangeError(`Plugin axis input field "${field.key}" must have kind "f64", got "${field.kind}"`);
  }
}

function validatePluginInputs(cfg: MergedPluginConfig, env: WorldRefEnv): void {
  for (const h of cfg.holds) {
    if (h.action.trim().length === 0) throw new RangeError("Plugin hold input requires non-empty action");
    env.tagGraph.bitOf(h.tag);
  }
  for (const a of cfg.axes) {
    if (a.axisId.trim().length === 0) throw new RangeError("Plugin axis input requires non-empty axisId");
    requireF64AxisField(a.x, env);
    if (a.y !== undefined) requireF64AxisField(a.y, env);
    if (a.magnitude !== undefined) requireF64AxisField(a.magnitude, env);
  }
}

function validateFsms(fsms: ReadonlyArray<StateMachineDef>, env: WorldRefEnv): void {
  for (const fsm of fsms) {
    for (const tr of fsm.transitions) {
      validateTagQuery(tr.when, env.tagGraph);
      for (const ef of tr.onEnter ?? []) {
        validateEffectOp(ef, env.tagGraph);
        validateEffectRefs(ef, env);
      }
    }
  }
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
  validatePluginInputs(cfg, env);
  validateFsms(cfg.fsms, env);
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
    const binding = cueBinding(rule.on, rule.key, rule.cueId);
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
