// kairos/sim/stats — StatGraph DAG (_dag + reachability), discriminated StatModifier, O(V+E+|mods|) store + explain + full hashState.

import type { EntityId } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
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
  setLocal(entity: EntityId, stat: string, value: number): void;
  validateModifier(modifier: StatModifier): void;
  addModifier(entity: EntityId, modifier: StatModifier): number;
  removeModifier(entity: EntityId, source: string): number;
  removeModifierById(entity: EntityId, modId: number): boolean;
  addConversion(conversion: Conversion): void;
  evaluate(entity: EntityId): void;
  evaluateAll(entities: Uint32Array, count: number): void;
  get(entity: EntityId, stat: string): number;
  getByIndex(entity: EntityId, statIndex: number): number;
  explain(entity: EntityId, stat: string, topN: number): ReadonlyArray<StatExplainEntry>;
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
    order: dag.order,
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
    local: new Float64Array(n),
    values: new Float64Array(n),
    modsByStat: Array.from({ length: n }, () => []),
    dirty: true,
  };
  for (const def of defaults) created.base[graph.indexOf(def.name)] = def.base;
  return created;
}

function removeSourceMods(state: EntityStats, statCount: number, source: string): number {
  let removed = 0;
  for (let s = 0; s < statCount; s += 1) {
    const list = state.modsByStat[s];
    if (list === undefined) continue;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.source === source) {
        list.splice(i, 1);
        removed += 1;
      }
    }
  }
  return removed;
}

function resolveValidatedModifier(
  graph: StatGraph,
  modifier: StatModifier,
): { readonly statIdx: number; readonly toIdx: number } {
  if (modifier.source.trim().length === 0 || !Number.isFinite(modifier.value)) throw new RangeError("Invalid StatModifier");
  const statIdx = graph.indexOf(modifier.stat);
  let toIdx = statIdx;
  if (modifier.kind === "convert" || modifier.kind === "gain") {
    if (modifier.value < 0) throw new RangeError(`Negative ${modifier.kind} ratio: ${String(modifier.value)}`);
    toIdx = graph.indexOf(modifier.convertTo);
    if (!graph.isReachable(statIdx, toIdx)) {
      throw new RangeError(`Invalid ${modifier.kind}: no path "${graph.names[statIdx] ?? ""}" -> "${graph.names[toIdx] ?? ""}"`);
    }
  }
  return { statIdx, toIdx };
}

function removeModById(state: EntityStats, statCount: number, modId: number): boolean {
  for (let s = 0; s < statCount; s += 1) {
    const list = state.modsByStat[s];
    if (list === undefined) continue;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.id === modId) {
        list.splice(i, 1);
        return true;
      }
    }
  }
  return false;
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

function hashModList(h: number, mods: ReadonlyArray<CompiledModifier> | undefined, scratch: DataView): number {
  let acc = fnvMixU32(h, mods?.length ?? 0);
  if (mods === undefined) return acc;
  for (const m of mods) {
    acc = fnvMixString(acc, m.source);
    acc = fnvMixString(acc, m.kind);
    acc = fnvMixU32(acc, m.toIdx);
    acc = fnvMixF64(acc, m.value, scratch);
  }
  return acc;
}

function hashEntityStats(h: number, state: EntityStats | undefined, scratch: DataView): number {
  if (state === undefined) return fnvMixU32(h, 0);
  let acc = fnvMixU32(h, 1);
  for (let s = 0; s < state.base.length; s += 1) {
    acc = fnvMixF64(acc, state.base[s] ?? 0, scratch);
    acc = fnvMixF64(acc, state.local[s] ?? 0, scratch);
    acc = hashModList(acc, state.modsByStat[s], scratch);
  }
  return acc;
}

function hashStatState(
  convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>,
  entities: ReadonlyMap<number, EntityStats>,
  entityIds: Uint32Array,
  count: number,
  scratch: DataView,
): number {
  let acc = fnvMixU32(0x811c9dc5, convsByStat.length);
  for (const convList of convsByStat) {
    acc = fnvMixU32(acc, convList.length);
    for (const c of convList) {
      acc = fnvMixString(acc, c.source);
      acc = fnvMixU32(acc, c.fromIdx);
      acc = fnvMixU32(acc, c.toIdx);
      acc = fnvMixF64(acc, c.ratio, scratch);
    }
  }
  for (let i = 0; i < count; i += 1) acc = hashEntityStats(acc, entities.get(entityIds[i] ?? 0), scratch);
  return acc;
}

export function makeStatStore(
  graph: StatGraph,
  defaults: ReadonlyArray<StatDef>,
  isAlive?: (entity: EntityId) => boolean,
): StatStore {
  const statCount = graph.names.length;
  const entities = new Map<number, EntityStats>();
  const convsByStat: CompiledConversion[][] = Array.from({ length: statCount }, () => []);
  let nextModId = 1;
  const sc: StatScratch = {
    postFlat: new Float64Array(statCount),
    convertIn: new Float64Array(statCount),
    gainIn: new Float64Array(statCount),
    outgoingConvert: new Float64Array(statCount),
  };

  function stateOf(entity: EntityId): EntityStats {
    if (isAlive !== undefined && !isAlive(entity)) throw new RangeError(`Cannot mutate stats on dead entity ${String(entity)}`);
    let existing = entities.get(entity);
    if (existing === undefined) {
      existing = createEntityStats(graph, defaults);
      entities.set(entity, existing);
    }
    return existing;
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
      state.base[graph.indexOf(stat)] = value;
      state.dirty = true;
    },
    setLocal(entity, stat, value): void {
      if (!Number.isFinite(value)) throw new RangeError(`Non-finite local stat "${stat}"`);
      const state = stateOf(entity);
      state.local[graph.indexOf(stat)] = value;
      state.dirty = true;
    },
    validateModifier(modifier): void {
      resolveValidatedModifier(graph, modifier);
    },
    addModifier(entity, modifier): number {
      const { statIdx, toIdx } = resolveValidatedModifier(graph, modifier);
      const state = stateOf(entity);
      const id = nextModId;
      nextModId = nextModId === 0xffff_ffff ? 1 : nextModId + 1;
      state.modsByStat[statIdx]?.push({ id, source: modifier.source, statIdx, toIdx, kind: modifier.kind, value: modifier.value });
      state.dirty = true;
      return id;
    },
    removeModifier(entity, source): number {
      const state = entities.get(entity);
      if (state === undefined) return 0;
      const removed = removeSourceMods(state, statCount, source);
      if (removed > 0) state.dirty = true;
      return removed;
    },
    removeModifierById(entity, modId): boolean {
      const state = entities.get(entity);
      if (state === undefined) return false;
      const removed = removeModById(state, statCount, modId);
      if (removed) state.dirty = true;
      return removed;
    },
    addConversion: (conversion) => {
      addValidatedConversion(graph, convsByStat, entities, conversion);
    },
    evaluate(entity): void {
      const state = stateOf(entity);
      if (state.dirty) evalState(state);
    },
    evaluateAll(entityIds, count): void {
      if (statCount === 0) return;
      for (let i = 0; i < count; i += 1) {
        const state = entities.get(entityIds[i] ?? 0);
        if (state !== undefined && state.dirty) evalState(state);
      }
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
    hashState: (h, entityIds, count, scratch) => fnvMixU32(h, hashStatState(convsByStat, entities, entityIds, count, scratch)),
  };
}
