// kairos/sim/stats — StatGraph DAG (_dag + reachability), discriminated StatModifier, O(V+E+|mods|) store + base + owner-sorted setModifiers + explain + full hashState.

import type { EntityId } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import type { SavedEntityStats, SavedStatConversion, SavedStatModifier, SavedStatsState } from "../protocol/state.ts";
import { compileDag } from "./_dag.ts";
import {
  runStatPipeline,
  type CompiledConversion,
  type CompiledModifier,
  type EntityStats,
  type StatExplainEntry,
  type StatExplainKind,
  type StatGraph,
  type StatModifier,
  type StatScratch,
} from "./_stats_eval.ts";

export type { StatExplainEntry, StatExplainKind, StatGraph, StatModifier };

export interface StatDef {
  readonly name: string;
  readonly base: number;
}

export interface StatEdge {
  readonly from: string;
  readonly to: string;
}

export interface Conversion {
  readonly source?: string;
  readonly from: string;
  readonly to: string;
  readonly ratio: number;
}

export interface StatStore {
  readonly graph: StatGraph;
  ensure(entity: EntityId): void;
  remove(entity: EntityId): void;
  setBase(entity: EntityId, stat: string, value: number): void;
  base(entity: EntityId, stat: string): number;
  validateModifier(modifier: StatModifier): void;
  /** `owner` groups modifiers for `removeModifiers` / `setModifiers`; negative owners belong to the World. */
  addModifier(entity: EntityId, modifier: StatModifier, owner?: number): void;
  setModifiers(entity: EntityId, owner: number, modifiers: ReadonlyArray<StatModifier>): void;
  removeModifiers(entity: EntityId, owner: number): void;
  addConversion(conversion: Conversion): void;
  get(entity: EntityId, stat: string): number;
  getByIndex(entity: EntityId, statIndex: number): number;
  explain(entity: EntityId, stat: string, topN: number): ReadonlyArray<StatExplainEntry>;
  save(): SavedStatsState;
  load(saved: SavedStatsState): void;
  hashState(h: number, entities: Uint32Array, count: number, scratch: DataView): number;
}

export function compileStatGraph(stats: ReadonlyArray<StatDef>, edges: ReadonlyArray<StatEdge>): StatGraph {
  const names: string[] = [];
  for (const stat of stats) {
    if (!Number.isFinite(stat.base)) throw new RangeError(`Non-finite base on stat "${stat.name}"`);
    names.push(stat.name);
  }
  const dag = compileDag(names, edges.map((e) => [e.from, e.to]), "StatGraph");
  return {
    names,
    orderIndices: dag.orderIndices,
    indexOf(name: string): number {
      const idx = dag.indexByName.get(name);
      if (idx === undefined) throw new RangeError(`Unknown stat "${name}"`);
      return idx;
    },
    isReachable: (fromIdx, toIdx) => dag.isReachable(fromIdx, toIdx),
  };
}

const compareExplain = (a: StatExplainEntry, b: StatExplainEntry): number => {
  const diff = Math.abs(b.delta) - Math.abs(a.delta);
  if (diff !== 0) return diff;
  return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
};

function createEntityStats(graph: StatGraph, defaults: ReadonlyArray<StatDef>): EntityStats {
  const n = graph.names.length;
  const created: EntityStats = {
    base: new Float64Array(n),
    values: new Float64Array(n),
    modsByStat: Array.from({ length: n }, () => []),
    dirty: true,
  };
  for (const def of defaults) created.base[graph.indexOf(def.name)] = def.base;
  return created;
}

function resolveValidatedModifier(
  graph: StatGraph,
  modifier: StatModifier,
): { readonly statIdx: number; readonly toIdx: number } {
  if (modifier.source.trim().length === 0 || !Number.isFinite(modifier.value)) throw new RangeError("Invalid StatModifier");
  const statIdx = graph.indexOf(modifier.stat);
  if (modifier.kind !== "convert" && modifier.kind !== "gain") return { statIdx, toIdx: statIdx };
  if (modifier.value < 0) throw new RangeError(`Negative ${modifier.kind} ratio: ${String(modifier.value)}`);
  const toIdx = graph.indexOf(modifier.convertTo);
  if (!graph.isReachable(statIdx, toIdx)) {
    throw new RangeError(`Invalid ${modifier.kind}: no path "${modifier.stat}" -> "${modifier.convertTo}"`);
  }
  return { statIdx, toIdx };
}

/** Inserts a compiled modifier keeping `list` sorted by `owner` ascending (FIFO within the same owner) so setModifiers never alters hash/float order! */
function insertModifierOrdered(list: CompiledModifier[], mod: CompiledModifier): void {
  let pos = list.length;
  while (pos > 0 && (list[pos - 1]?.owner ?? Number.MIN_SAFE_INTEGER) > mod.owner) pos -= 1;
  list.splice(pos, 0, mod);
}

function removeModsOf(state: EntityStats, owner: number): boolean {
  let removed = false;
  for (const list of state.modsByStat) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.owner !== owner) continue;
      list.splice(i, 1);
      removed = true;
    }
  }
  return removed;
}

function modsEqualForStat(list: ReadonlyArray<CompiledModifier>, owner: number, want: ReadonlyArray<CompiledModifier>): boolean {
  let k = 0;
  for (const m of list) {
    if (m.owner !== owner) continue;
    const w = want[k];
    if (w === undefined || m.source !== w.source || m.kind !== w.kind || m.toIdx !== w.toIdx || m.value !== w.value) return false;
    k += 1;
  }
  return k === want.length;
}

function sameOwnerMods(state: EntityStats, owner: number, next: ReadonlyArray<CompiledModifier>): boolean {
  let existingCount = 0;
  for (const list of state.modsByStat) {
    for (const m of list) {
      if (m.owner === owner) existingCount += 1;
    }
  }
  if (existingCount !== next.length) return false;
  if (next.length === 0) return true;
  const byStat = new Map<number, CompiledModifier[]>();
  for (const m of next) {
    const arr = byStat.get(m.statIdx);
    if (arr === undefined) byStat.set(m.statIdx, [m]);
    else arr.push(m);
  }
  for (let s = 0; s < state.modsByStat.length; s += 1) {
    if (!modsEqualForStat(state.modsByStat[s] ?? [], owner, byStat.get(s) ?? [])) return false;
  }
  return true;
}

function addValidatedConversion(
  graph: StatGraph,
  convsByStat: CompiledConversion[][],
  entities: Map<number, EntityStats>,
  conversion: Conversion,
): void {
  if (!Number.isFinite(conversion.ratio) || conversion.ratio < 0) {
    throw new RangeError(`Invalid conversion ratio: ${String(conversion.ratio)}`);
  }
  if (conversion.source !== undefined && conversion.source.trim().length === 0) {
    throw new RangeError(`Invalid conversion source: "${conversion.source}"`);
  }
  const fromIdx = graph.indexOf(conversion.from);
  const toIdx = graph.indexOf(conversion.to);
  if (!graph.isReachable(fromIdx, toIdx)) {
    throw new RangeError(`Invalid conversion: no path "${graph.names[fromIdx] ?? ""}" -> "${graph.names[toIdx] ?? ""}"`);
  }
  convsByStat[fromIdx]?.push({ source: conversion.source ?? `${conversion.from}->${conversion.to}`, fromIdx, toIdx, ratio: conversion.ratio });
  for (const state of entities.values()) state.dirty = true;
}

function hashModList(h: number, mods: ReadonlyArray<CompiledModifier>, scratch: DataView): number {
  return mods.reduce(
    (acc, m) => fnvMixF64(fnvMixU32(fnvMixU32(fnvMixString(fnvMixString(acc, m.source), m.kind), m.toIdx), m.owner), m.value, scratch),
    fnvMixU32(h, mods.length),
  );
}

function hashEntityStats(h: number, state: EntityStats | undefined, scratch: DataView): number {
  if (state === undefined) return fnvMixU32(h, 0);
  return state.modsByStat.reduce(
    (acc, mods, s) => hashModList(fnvMixF64(acc, state.base[s] ?? 0, scratch), mods, scratch),
    fnvMixU32(h, 1),
  );
}

function hashConversions(h: number, convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>, scratch: DataView): number {
  return convsByStat.reduce(
    (outer, list) =>
      list.reduce(
        (acc, c) => fnvMixF64(fnvMixU32(fnvMixU32(fnvMixString(acc, c.source), c.fromIdx), c.toIdx), c.ratio, scratch),
        fnvMixU32(outer, list.length),
      ),
    fnvMixU32(h, convsByStat.length),
  );
}

export function makeStatStore(
  graph: StatGraph,
  defaults: ReadonlyArray<StatDef>,
  isAlive?: (entity: EntityId) => boolean,
): StatStore {
  const statCount = graph.names.length;
  const entities = new Map<number, EntityStats>();
  const convsByStat: CompiledConversion[][] = Array.from({ length: statCount }, () => []);
  const sc: StatScratch = {
    postFlat: new Float64Array(statCount),
    convertIn: new Float64Array(statCount),
    gainIn: new Float64Array(statCount),
    outgoingConvert: new Float64Array(statCount),
  };

  function stateOf(entity: EntityId): EntityStats {
    if (isAlive !== undefined && !isAlive(entity)) throw new RangeError(`Cannot access stats on dead entity ${String(entity)}`);
    const existing = entities.get(entity);
    if (existing !== undefined) return existing;
    const created = createEntityStats(graph, defaults);
    entities.set(entity, created);
    return created;
  }

  function evalState(state: EntityStats, traceTarget = -1, traceOut?: StatExplainEntry[]): void {
    runStatPipeline({ graph, state, convsByStat, sc, traceTarget, traceOut });
  }

  return {
    graph,
    ensure(entity): void {
      stateOf(entity);
    },
    remove(entity): void {
      entities.delete(entity);
    },
    setBase(entity, stat, value): void {
      if (!Number.isFinite(value)) throw new RangeError(`Non-finite base stat "${stat}"`);
      const state = stateOf(entity);
      const idx = graph.indexOf(stat);
      if (state.base[idx] === value) return;
      state.base[idx] = value;
      state.dirty = true;
    },
    base(entity, stat): number {
      const state = stateOf(entity);
      return state.base[graph.indexOf(stat)] ?? 0;
    },
    validateModifier(modifier): void {
      resolveValidatedModifier(graph, modifier);
    },
    addModifier(entity, modifier, owner = 0): void {
      if (!Number.isInteger(owner)) throw new RangeError(`Invalid StatModifier owner: ${String(owner)}`);
      const { statIdx, toIdx } = resolveValidatedModifier(graph, modifier);
      const state = stateOf(entity);
      const list = state.modsByStat[statIdx];
      if (list !== undefined) {
        insertModifierOrdered(list, { owner, source: modifier.source, statIdx, toIdx, kind: modifier.kind, value: modifier.value });
      }
      state.dirty = true;
    },
    setModifiers(entity, owner, modifiers): void {
      if (!Number.isInteger(owner)) throw new RangeError(`Invalid StatModifier owner: ${String(owner)}`);
      const compiled: CompiledModifier[] = modifiers.map((m) => {
        const { statIdx, toIdx } = resolveValidatedModifier(graph, m);
        return { owner, source: m.source, statIdx, toIdx, kind: m.kind, value: m.value };
      });
      const state = stateOf(entity);
      if (sameOwnerMods(state, owner, compiled)) return;
      removeModsOf(state, owner);
      for (const m of compiled) {
        const list = state.modsByStat[m.statIdx];
        if (list !== undefined) insertModifierOrdered(list, m);
      }
      state.dirty = true;
    },
    removeModifiers(entity, owner): void {
      const state = entities.get(entity);
      if (state !== undefined && removeModsOf(state, owner)) state.dirty = true;
    },
    addConversion: (conversion) => {
      addValidatedConversion(graph, convsByStat, entities, conversion);
    },
    get(entity, stat): number {
      const state = stateOf(entity);
      if (state.dirty) evalState(state);
      return state.values[graph.indexOf(stat)] ?? 0;
    },
    getByIndex(entity, statIndex): number {
      const state = entities.get(entity);
      if (state === undefined) return 0;
      if (state.dirty) evalState(state);
      return state.values[statIndex] ?? 0;
    },
    explain(entity, stat, topN): ReadonlyArray<StatExplainEntry> {
      if (!Number.isInteger(topN) || topN < 0) throw new RangeError(`Invalid explain topN: ${String(topN)}`);
      const entries: StatExplainEntry[] = [];
      evalState(stateOf(entity), graph.indexOf(stat), entries);
      return entries.toSorted(compareExplain).slice(0, topN);
    },
    save(): SavedStatsState {
      const savedEntities: SavedEntityStats[] = [];
      for (const [ent, st] of entities) {
        const mods: SavedStatModifier[] = [];
        for (const list of st.modsByStat) {
          for (const m of list) {
            mods.push({ source: m.source, kind: m.kind, statIdx: m.statIdx, toIdx: m.toIdx, value: m.value, owner: m.owner });
          }
        }
        savedEntities.push({ entity: ent, base: Array.from(st.base), mods });
      }
      const conversions: SavedStatConversion[] = [];
      for (const list of convsByStat) {
        for (const c of list) conversions.push({ source: c.source, fromIdx: c.fromIdx, toIdx: c.toIdx, ratio: c.ratio });
      }
      return { entities: savedEntities, conversions };
    },
    load(saved): void {
      entities.clear();
      for (const list of convsByStat) list.length = 0;
      for (const c of saved.conversions) {
        if (c.fromIdx >= statCount || c.toIdx >= statCount) throw new RangeError("Corrupt SavedStatConversion index");
        convsByStat[c.fromIdx]?.push({ ...c });
      }
      for (const item of saved.entities) {
        if (item.base.length !== statCount) throw new RangeError("Corrupt SavedEntityStats base length");
        const st: EntityStats = {
          base: new Float64Array(statCount),
          values: new Float64Array(statCount),
          modsByStat: Array.from({ length: statCount }, () => []),
          dirty: true,
        };
        for (let i = 0; i < statCount; i += 1) st.base[i] = item.base[i] ?? 0;
        for (const m of item.mods) {
          if (m.statIdx >= statCount || m.toIdx >= statCount) throw new RangeError("Corrupt SavedStatModifier index");
          st.modsByStat[m.statIdx]?.push({ ...m });
        }
        entities.set(item.entity, st);
      }
    },
    hashState(h, entityIds, count, scratch): number {
      let acc = hashConversions(h, convsByStat, scratch);
      for (let i = 0; i < count; i += 1) {
        acc = hashEntityStats(acc, entities.get(entityIds[i] ?? 0), scratch);
      }
      return acc;
    },
  };
}
