// Internal plugin merger (composite bundles, requires, mergeable catalogs, schedule step validation & strict upfront refs).

import { cueBinding, type CueBinding } from "../protocol/cue.ts";
import { validateActionDef } from "./_action_patch.ts";
import { validateColumnValue } from "./_storage.ts";
import type { ColumnEntry } from "./_world_ecs.ts";
import type { ActionDef, CompiledProfile } from "./actions.ts";
import type { AnyComponentDef, FieldHandle } from "../protocol/columns.ts";
import { validateEffectOp, validateTagQuery, type EffectOp } from "./effects.ts";
import type { AnyEventDef } from "./events.ts";
import type { StateMachineDef } from "./fsm.ts";
import type { AxisInputRule, CatalogEntry, HoldInputRule, PluginCueRule, PluginDef, RestoreWorldView, TableEntry } from "./plugin.ts";
import type { PrefabDef, PrefabPart } from "./prefab.ts";
import type { Conversion, StatDef, StatEdge, StatStore } from "./stats.ts";
import type { SystemDef } from "./system.ts";
import type { InteractionRule, TagGraph } from "./tags.ts";

export type ScheduleStep = SystemDef | ReadonlyArray<SystemDef>;

export interface MergedPluginConfig {
  readonly pluginIds: ReadonlySet<string>;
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
  readonly catalogs: CatalogEntry[];
  readonly holds: HoldInputRule[];
  readonly axes: AxisInputRule[];
  readonly events: AnyEventDef[];
  readonly fsms: StateMachineDef[];
  readonly components: AnyComponentDef[];
  readonly systems: SystemDef[];
  readonly onRestores: Array<(world: RestoreWorldView) => void>;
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
  if (p.catalogs !== undefined) cfg.catalogs.push(...p.catalogs);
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
  if (p.onRestore !== undefined) cfg.onRestores.push(p.onRestore);
}

function flattenPlugins(roots: ReadonlyArray<PluginDef>): ReadonlyArray<PluginDef> {
  const ordered: PluginDef[] = [];
  const byId = new Map<string, PluginDef>();
  const visiting = new Set<PluginDef>();

  function visit(p: PluginDef): void {
    const existing = byId.get(p.id);
    if (existing !== undefined) {
      if (existing === p) return;
      throw new RangeError(`Duplicate plugin id "${p.id}" with conflicting definitions`);
    }
    if (visiting.has(p)) throw new RangeError(`Circular plugin bundle detected at "${p.id}"`);
    visiting.add(p);
    for (const child of p.plugins ?? []) visit(child);
    visiting.delete(p);
    byId.set(p.id, p);
    ordered.push(p);
  }

  for (const root of roots) visit(root);
  for (const p of ordered) {
    for (const reqId of p.requires ?? []) {
      if (!byId.has(reqId)) {
        throw new RangeError(`Plugin "${p.id}" requires missing plugin "${reqId}"`);
      }
    }
  }
  return ordered;
}

export function mergePlugins(plugins: ReadonlyArray<PluginDef>): MergedPluginConfig {
  const flattened = flattenPlugins(plugins);
  const pluginIds = new Set<string>(flattened.map((p) => p.id));
  const cfg: MergedPluginConfig = {
    pluginIds,
    tags: [], tagEdges: [], rules: [], stats: [], statEdges: [], conversions: [],
    actions: [], profiles: [], prefabs: [], cues: [], tables: [], catalogs: [],
    holds: [], axes: [], events: [], fsms: [], components: [], systems: [], onRestores: [],
  };
  for (const p of flattened) {
    appendPluginData(cfg, p);
    appendPluginRuntime(cfg, p);
  }
  return cfg;
}

interface GroupAccessCheck {
  readonly label: string;
  readonly sysId: string;
  readonly stepIndex: number;
  readonly writeKeys: ReadonlyArray<string>;
  readonly readKeys: ReadonlyArray<string>;
  readonly known: ReadonlySet<string>;
  readonly written: Set<string>;
  readonly read: Set<string>;
}

function checkGroupKeys(c: GroupAccessCheck): void {
  for (const k of c.writeKeys) {
    if (!c.known.has(k)) throw new RangeError(`System "${c.sysId}" writes unknown ${c.label} "${k}"`);
    if (c.written.has(k)) throw new RangeError(`Schedule step ${String(c.stepIndex)} has conflicting writers on ${c.label} "${k}" (system "${c.sysId}")`);
    if (c.read.has(k)) throw new RangeError(`Schedule step ${String(c.stepIndex)} has reader + writer conflict on ${c.label} "${k}" (system "${c.sysId}")`);
    c.written.add(k);
  }
  for (const k of c.readKeys) {
    if (!c.known.has(k)) throw new RangeError(`System "${c.sysId}" reads unknown ${c.label} "${k}"`);
    if (c.written.has(k)) throw new RangeError(`Schedule step ${String(c.stepIndex)} has reader + writer conflict on ${c.label} "${k}" (system "${c.sysId}")`);
    c.read.add(k);
  }
}

function validateGroupConflicts(
  group: ReadonlyArray<SystemDef>,
  stepIndex: number,
  knownFields: ReadonlySet<string>,
  knownEvents: ReadonlySet<string>,
): void {
  const fieldWritten = new Set<string>();
  const fieldRead = new Set<string>();
  const eventWritten = new Set<string>();
  const eventRead = new Set<string>();
  for (const sys of group) {
    checkGroupKeys({ label: "field", sysId: sys.id, stepIndex, writeKeys: sys.writes.map((f) => f.key), readKeys: sys.reads.map((f) => f.key), known: knownFields, written: fieldWritten, read: fieldRead });
    checkGroupKeys({ label: "event", sysId: sys.id, stepIndex, writeKeys: sys.writesEvents.map((e) => e.name), readKeys: sys.readsEvents.map((e) => e.name), known: knownEvents, written: eventWritten, read: eventRead });
  }
}

export function compileSchedule(
  pluginSystems: ReadonlyArray<SystemDef>,
  schedule: ReadonlyArray<ScheduleStep> | undefined,
  knownFields: ReadonlySet<string>,
  knownEvents: ReadonlySet<string>,
): { readonly systemsById: Map<string, SystemDef>; readonly groups: SystemDef[][] } {
  const rawGroups: SystemDef[][] = schedule === undefined
    ? pluginSystems.map((s) => [s])
    : schedule.map((step, idx) => {
        const grp = "run" in step ? [step] : [...step];
        if (grp.length === 0) throw new RangeError(`Schedule step ${String(idx)} must not be empty`);
        return grp;
      });

  const systemsById = new Map<string, SystemDef>();
  for (let stepIdx = 0; stepIdx < rawGroups.length; stepIdx += 1) {
    const grp = rawGroups[stepIdx];
    if (grp === undefined) continue;
    for (const sys of grp) {
      if (systemsById.has(sys.id)) throw new RangeError(`Duplicate system "${sys.id}" in schedule`);
      systemsById.set(sys.id, sys);
    }
    validateGroupConflicts(grp, stepIdx, knownFields, knownEvents);
  }

  if (schedule !== undefined) {
    for (const sys of pluginSystems) {
      const scheduled = systemsById.get(sys.id);
      if (scheduled !== sys) {
        throw new RangeError(`System "${sys.id}" registered by plugin is missing from schedule`);
      }
    }
  }
  return { systemsById, groups: rawGroups };
}

export function validateShuffledGroups(
  currentGroups: ReadonlyArray<ReadonlyArray<SystemDef>>,
  nextGroups: ReadonlyArray<ReadonlyArray<SystemDef>>,
): void {
  if (nextGroups.length !== currentGroups.length) {
    throw new RangeError("shuffleSchedule requires the exact number of schedule groups");
  }
  for (let i = 0; i < currentGroups.length; i += 1) {
    const cur = currentGroups[i] ?? [];
    const nxt = nextGroups[i] ?? [];
    if (nxt.length !== cur.length) throw new RangeError(`Schedule group ${String(i)} length mismatch`);
    const curSet = new Set(cur);
    const seen = new Set<SystemDef>();
    for (const s of nxt) {
      if (!curSet.has(s) || seen.has(s)) throw new RangeError(`Invalid system "${s.id}" in schedule group ${String(i)}`);
      seen.add(s);
    }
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

export function bindStaticTablesAndCatalogs(
  tables: ReadonlyArray<TableEntry>,
  catalogs: ReadonlyArray<CatalogEntry>,
): object {
  const token = {};
  const seenTables = new Set<string>();
  for (const entry of tables) {
    if (seenTables.has(entry.id)) throw new RangeError(`Duplicate static table "${entry.id}"`);
    seenTables.add(entry.id);
    entry.register(token);
  }
  const byCatalog = new Map<string, { readonly keyRef: object; readonly contribs: CatalogEntry[]; readonly seenKeys: Set<string> }>();
  for (const contrib of catalogs) {
    let bucket = byCatalog.get(contrib.id);
    if (bucket === undefined) {
      bucket = { keyRef: contrib.keyRef, contribs: [], seenKeys: new Set() };
      byCatalog.set(contrib.id, bucket);
    } else if (bucket.keyRef !== contrib.keyRef) {
      throw new RangeError(`Conflicting CatalogKey definitions for id "${contrib.id}"`);
    }
    for (const rowKey of Object.keys(contrib.entries)) {
      if (bucket.seenKeys.has(rowKey)) {
        throw new RangeError(`Duplicate catalog key "${rowKey}" in catalog "${contrib.id}"`);
      }
      bucket.seenKeys.add(rowKey);
    }
    bucket.contribs.push(contrib);
  }
  for (const bucket of byCatalog.values()) {
    const orderedKeys = Array.from(bucket.seenKeys).toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const lastIdx = bucket.contribs.length - 1;
    for (let i = 0; i <= lastIdx; i += 1) {
      bucket.contribs[i]?.mergeInto(token, orderedKeys, i === lastIdx);
    }
  }
  return token;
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
