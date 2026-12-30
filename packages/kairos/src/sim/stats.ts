// kairos/sim/stats — StatGraph DAG (effect/Graph.topo), dirty-tracked SoA store, convert vs gain separation, accurate cold explain.

import { Graph, Option } from "effect";
import type { EntityId } from "../protocol/ids.ts";

export type ModifierKind = "flat" | "inc" | "more" | "override" | "clampMin" | "clampMax" | "convert" | "gain";

export interface StatDef {
  readonly name: string;
  readonly base: number;
}

export interface StatEdge {
  readonly from: string;
  readonly to: string;
}

export interface Conversion {
  readonly from: string;
  readonly to: string;
  readonly ratio: number;
}

export interface StatModifier {
  readonly source: string;
  readonly stat: string;
  readonly kind: ModifierKind;
  readonly value: number;
  readonly convertTo?: string;
}

export interface StatExplainEntry {
  readonly source: string;
  readonly kind: ModifierKind | "base" | "local" | "convertIn" | "gainIn";
  readonly delta: number;
}

export interface StatGraph {
  readonly names: ReadonlyArray<string>;
  readonly order: ReadonlyArray<string>;
  readonly orderIndices: Uint32Array;
  indexOf(name: string): number;
  topoRank(index: number): number;
}

export interface StatStore {
  readonly graph: StatGraph;
  ensure(entity: EntityId): void;
  remove(entity: EntityId): void;
  setBase(entity: EntityId, stat: string, value: number): void;
  setLocal(entity: EntityId, stat: string, value: number): void;
  addModifier(entity: EntityId, modifier: StatModifier): void;
  removeModifier(entity: EntityId, source: string): number;
  addConversion(conversion: Conversion): void;
  evaluate(entity: EntityId): void;
  evaluateAll(entities: Uint32Array, count: number): void;
  get(entity: EntityId, stat: string): number;
  getByIndex(entity: EntityId, statIndex: number): number;
  explain(entity: EntityId, stat: string, topN: number): ReadonlyArray<StatExplainEntry>;
}

function nodeName(graph: Graph.DirectedGraph<string, number>, index: Graph.NodeIndex): string {
  const node = Graph.getNode(graph, index);
  if (Option.isNone(node)) {
    throw new RangeError(`Missing StatGraph node ${String(index)}`);
  }
  return node.value;
}

export function compileStatGraph(stats: ReadonlyArray<StatDef>, edges: ReadonlyArray<StatEdge>): StatGraph {
  if (stats.length === 0) {
    throw new RangeError("StatGraph requires at least one stat");
  }
  const indexByName = new Map<string, number>();
  for (let i = 0; i < stats.length; i += 1) {
    const stat = stats[i];
    if (stat === undefined || stat.name.trim().length === 0 || !Number.isFinite(stat.base)) {
      throw new RangeError("Invalid StatDef");
    }
    if (indexByName.has(stat.name)) {
      throw new RangeError(`Duplicate stat "${stat.name}"`);
    }
    indexByName.set(stat.name, i);
  }

  const graph = Graph.directed<string, number>((mutable) => {
    for (const stat of stats) {
      Graph.addNode(mutable, stat.name);
    }
    for (const edge of edges) {
      const from = indexByName.get(edge.from);
      const to = indexByName.get(edge.to);
      if (from === undefined || to === undefined) {
        throw new RangeError(`StatGraph edge references unknown stat "${edge.from}" -> "${edge.to}"`);
      }
      Graph.addEdge(mutable, from, to, 1);
    }
    return undefined;
  });

  if (!Graph.isAcyclic(graph)) {
    throw new RangeError("StatGraph must be a DAG");
  }

  const order: string[] = [];
  const orderIndices = new Uint32Array(stats.length);
  const rankByIndex = new Uint32Array(stats.length);
  let rank = 0;
  for (const index of Graph.indices(Graph.topo(graph))) {
    const name = nodeName(graph, index);
    order.push(name);
    orderIndices[rank] = index;
    rankByIndex[index] = rank;
    rank += 1;
  }

  const names = stats.map((stat) => stat.name);
  return {
    names,
    order,
    orderIndices,
    indexOf(name: string): number {
      const index = indexByName.get(name);
      if (index === undefined) {
        throw new RangeError(`Unknown stat "${name}"`);
      }
      return index;
    },
    topoRank(index: number): number {
      return rankByIndex[index] ?? 0;
    },
  };
}

interface CompiledConversion {
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly ratio: number;
}

interface CompiledModifier {
  readonly source: string;
  readonly statIdx: number;
  readonly toIdx: number;
  readonly kind: ModifierKind;
  readonly value: number;
}

interface EntityStats {
  readonly base: Float64Array;
  readonly local: Float64Array;
  readonly values: Float64Array;
  readonly modifiers: CompiledModifier[];
  dirty: boolean;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function makeStatStore(graph: StatGraph, defaults: ReadonlyArray<StatDef>): StatStore {
  const statCount = graph.names.length;
  const orderIndices = graph.orderIndices;
  const entities = new Map<number, EntityStats>();
  const conversions: CompiledConversion[] = [];

  // Reusable zero-alloc scratch arrays
  const postFlat = new Float64Array(statCount);
  const convertIn = new Float64Array(statCount);
  const gainIn = new Float64Array(statCount);
  const outgoingConvert = new Float64Array(statCount);

  function markAllDirty(): void {
    for (const state of entities.values()) {
      state.dirty = true;
    }
  }

  function validateDagDirection(fromIdx: number, toIdx: number, label: string): void {
    if (fromIdx === toIdx || graph.topoRank(fromIdx) >= graph.topoRank(toIdx)) {
      throw new RangeError(
        `Invalid ${label}: "${graph.names[fromIdx] ?? ""}" -> "${graph.names[toIdx] ?? ""}" violates StatGraph topological order`,
      );
    }
  }

  function stateOf(entity: EntityId): EntityStats {
    const existing = entities.get(entity);
    if (existing !== undefined) {
      return existing;
    }
    const created: EntityStats = {
      base: new Float64Array(statCount),
      local: new Float64Array(statCount),
      values: new Float64Array(statCount),
      modifiers: [],
      dirty: true,
    };
    for (const def of defaults) {
      created.base[graph.indexOf(def.name)] = def.base;
    }
    entities.set(entity, created);
    return created;
  }

  function evaluateState(state: EntityStats): void {
    for (let i = 0; i < statCount; i += 1) {
      postFlat[i] = (state.base[i] ?? 0) + (state.local[i] ?? 0);
      convertIn[i] = 0;
      gainIn[i] = 0;
      outgoingConvert[i] = 0;
    }

    const mods = state.modifiers;
    for (let m = 0; m < mods.length; m += 1) {
      const mod = mods[m];
      if (mod === undefined) {
        continue;
      }
      if (mod.kind === "flat") {
        postFlat[mod.statIdx] = (postFlat[mod.statIdx] ?? 0) + mod.value;
      } else if (mod.kind === "convert") {
        outgoingConvert[mod.statIdx] = (outgoingConvert[mod.statIdx] ?? 0) + mod.value;
      }
    }
    for (let c = 0; c < conversions.length; c += 1) {
      const conv = conversions[c];
      if (conv !== undefined) {
        outgoingConvert[conv.fromIdx] = (outgoingConvert[conv.fromIdx] ?? 0) + conv.ratio;
      }
    }

    // Topological pass: chained conversions A -> B -> C propagate (postFlat[from] + convertIn[from]);
    // ONLY `convert` participates in oversubscription & deducts from source; `gain` adds extra without throttling `convert`!
    for (let r = 0; r < statCount; r += 1) {
      const from = orderIndices[r] ?? 0;
      const available = (postFlat[from] ?? 0) + (convertIn[from] ?? 0);
      const totalConvert = outgoingConvert[from] ?? 0;
      const convertScale = totalConvert > 1 ? 1 / totalConvert : 1;
      let deducted = 0;

      for (let c = 0; c < conversions.length; c += 1) {
        const conv = conversions[c];
        if (conv === undefined || conv.fromIdx !== from) {
          continue;
        }
        const amount = available * conv.ratio * convertScale;
        convertIn[conv.toIdx] = (convertIn[conv.toIdx] ?? 0) + amount;
        deducted += amount;
      }

      for (let m = 0; m < mods.length; m += 1) {
        const mod = mods[m];
        if (mod === undefined || mod.statIdx !== from) {
          continue;
        }
        if (mod.kind === "convert") {
          const amount = available * mod.value * convertScale;
          convertIn[mod.toIdx] = (convertIn[mod.toIdx] ?? 0) + amount;
          deducted += amount;
        } else if (mod.kind === "gain") {
          const amount = available * mod.value;
          gainIn[mod.toIdx] = (gainIn[mod.toIdx] ?? 0) + amount;
        }
      }

      if (deducted > 0) {
        postFlat[from] = (postFlat[from] ?? 0) - deducted;
      }
    }

    for (let r = 0; r < statCount; r += 1) {
      const idx = orderIndices[r] ?? 0;
      let value = (postFlat[idx] ?? 0) + (convertIn[idx] ?? 0) + (gainIn[idx] ?? 0);
      let inc = 0;
      let more = 1;
      let override: number | undefined;
      let clampMin: number | undefined;
      let clampMax: number | undefined;

      for (let m = 0; m < mods.length; m += 1) {
        const mod = mods[m];
        if (mod === undefined || mod.statIdx !== idx) {
          continue;
        }
        switch (mod.kind) {
          case "inc":
            inc += mod.value;
            break;
          case "more":
            more *= 1 + mod.value;
            break;
          case "override":
            override = mod.value;
            break;
          case "clampMin":
            clampMin = clampMin === undefined ? mod.value : Math.max(clampMin, mod.value);
            break;
          case "clampMax":
            clampMax = clampMax === undefined ? mod.value : Math.min(clampMax, mod.value);
            break;
          default:
            break;
        }
      }

      value *= 1 + inc;
      value *= more;
      if (override !== undefined) {
        value = override;
      }
      if (clampMin !== undefined && value < clampMin) {
        value = clampMin;
      }
      if (clampMax !== undefined && value > clampMax) {
        value = clampMax;
      }
      if (!Number.isFinite(value)) {
        throw new RangeError(`Stat "${graph.names[idx] ?? ""}" evaluated to non-finite value`);
      }
      state.values[idx] = Object.is(value, -0) ? 0 : value;
    }

    state.dirty = false;
  }

  return {
    graph,
    ensure(entity: EntityId): void {
      stateOf(entity);
    },
    remove(entity: EntityId): void {
      entities.delete(entity);
    },
    setBase(entity: EntityId, stat: string, value: number): void {
      if (!Number.isFinite(value)) {
        throw new RangeError(`Non-finite base stat "${stat}"`);
      }
      const state = stateOf(entity);
      state.base[graph.indexOf(stat)] = value;
      state.dirty = true;
    },
    setLocal(entity: EntityId, stat: string, value: number): void {
      if (!Number.isFinite(value)) {
        throw new RangeError(`Non-finite local stat "${stat}"`);
      }
      const state = stateOf(entity);
      state.local[graph.indexOf(stat)] = value;
      state.dirty = true;
    },
    addModifier(entity: EntityId, modifier: StatModifier): void {
      if (modifier.source.trim().length === 0 || !Number.isFinite(modifier.value)) {
        throw new RangeError("Invalid StatModifier");
      }
      const statIdx = graph.indexOf(modifier.stat);
      let toIdx = statIdx;
      if (modifier.kind === "convert" || modifier.kind === "gain") {
        if (modifier.value < 0) {
          throw new RangeError(`Negative ${modifier.kind} ratio: ${String(modifier.value)}`);
        }
        if (modifier.convertTo === undefined) {
          throw new RangeError(`${modifier.kind} modifier requires convertTo`);
        }
        toIdx = graph.indexOf(modifier.convertTo);
        validateDagDirection(statIdx, toIdx, modifier.kind);
      }
      const state = stateOf(entity);
      state.modifiers.push({
        source: modifier.source,
        statIdx,
        toIdx,
        kind: modifier.kind,
        value: modifier.value,
      });
      state.dirty = true;
    },
    removeModifier(entity: EntityId, source: string): number {
      const state = entities.get(entity);
      if (state === undefined) {
        return 0;
      }
      let removed = 0;
      for (let i = state.modifiers.length - 1; i >= 0; i -= 1) {
        if (state.modifiers[i]?.source === source) {
          state.modifiers.splice(i, 1);
          removed += 1;
        }
      }
      if (removed > 0) {
        state.dirty = true;
      }
      return removed;
    },
    addConversion(conversion: Conversion): void {
      if (!Number.isFinite(conversion.ratio) || conversion.ratio < 0) {
        throw new RangeError(`Invalid conversion ratio: ${String(conversion.ratio)}`);
      }
      const fromIdx = graph.indexOf(conversion.from);
      const toIdx = graph.indexOf(conversion.to);
      validateDagDirection(fromIdx, toIdx, "conversion");
      conversions.push({
        fromIdx,
        toIdx,
        ratio: conversion.ratio,
      });
      markAllDirty();
    },
    evaluate(entity: EntityId): void {
      const state = stateOf(entity);
      if (state.dirty) {
        evaluateState(state);
      }
    },
    evaluateAll(entityIds: Uint32Array, count: number): void {
      for (let i = 0; i < count; i += 1) {
        const id = entityIds[i] ?? 0;
        const state = entities.get(id);
        if (state !== undefined && state.dirty) {
          evaluateState(state);
        }
      }
    },
    get(entity: EntityId, stat: string): number {
      const state = stateOf(entity);
      if (state.dirty) {
        evaluateState(state);
      }
      return state.values[graph.indexOf(stat)] ?? 0;
    },
    getByIndex(entity: EntityId, statIndex: number): number {
      const state = entities.get(entity);
      if (state === undefined) {
        return 0;
      }
      if (state.dirty) {
        evaluateState(state);
      }
      return state.values[statIndex] ?? 0;
    },
    explain(entity: EntityId, stat: string, topN: number): ReadonlyArray<StatExplainEntry> {
      if (!Number.isInteger(topN) || topN < 0) {
        throw new RangeError(`Invalid explain topN: ${String(topN)}`);
      }
      const state = stateOf(entity);
      evaluateState(state);
      const idx = graph.indexOf(stat);
      const entries: StatExplainEntry[] = [];

      const base = state.base[idx] ?? 0;
      if (base !== 0) {
        entries.push({ source: "base", kind: "base", delta: base });
      }
      const local = state.local[idx] ?? 0;
      if (local !== 0) {
        entries.push({ source: "local", kind: "local", delta: local });
      }
      const convIn = convertIn[idx] ?? 0;
      if (convIn !== 0) {
        entries.push({ source: "conversion", kind: "convertIn", delta: convIn });
      }
      const gIn = gainIn[idx] ?? 0;
      if (gIn !== 0) {
        entries.push({ source: "gain", kind: "gainIn", delta: gIn });
      }

      const preScale = (postFlat[idx] ?? 0) + convIn + gIn;
      let incTotal = 0;
      let overrideMod: CompiledModifier | undefined;
      let clampMinMod: CompiledModifier | undefined;
      let clampMaxMod: CompiledModifier | undefined;

      for (const mod of state.modifiers) {
        if (mod.statIdx !== idx) {
          continue;
        }
        switch (mod.kind) {
          case "flat":
            entries.push({ source: mod.source, kind: "flat", delta: mod.value });
            break;
          case "inc":
            incTotal += mod.value;
            entries.push({ source: mod.source, kind: "inc", delta: preScale * mod.value });
            break;
          case "override":
            overrideMod = mod;
            break;
          case "clampMin":
            if (clampMinMod === undefined || mod.value > clampMinMod.value) {
              clampMinMod = mod;
            }
            break;
          case "clampMax":
            if (clampMaxMod === undefined || mod.value < clampMaxMod.value) {
              clampMaxMod = mod;
            }
            break;
          default:
            break;
        }
      }

      let moreTotal = 1;
      for (const mod of state.modifiers) {
        if (mod.statIdx !== idx || mod.kind !== "more") {
          continue;
        }
        const before = preScale * (1 + incTotal) * moreTotal;
        moreTotal *= 1 + mod.value;
        const after = preScale * (1 + incTotal) * moreTotal;
        entries.push({ source: mod.source, kind: "more", delta: after - before });
      }

      let cur = preScale * (1 + incTotal) * moreTotal;
      if (overrideMod !== undefined) {
        entries.push({ source: overrideMod.source, kind: "override", delta: overrideMod.value - cur });
        cur = overrideMod.value;
      }
      if (clampMinMod !== undefined && cur < clampMinMod.value) {
        entries.push({ source: clampMinMod.source, kind: "clampMin", delta: clampMinMod.value - cur });
        cur = clampMinMod.value;
      }
      if (clampMaxMod !== undefined && cur > clampMaxMod.value) {
        entries.push({ source: clampMaxMod.source, kind: "clampMax", delta: clampMaxMod.value - cur });
      }

      entries.sort((a, b) => {
        const diff = Math.abs(b.delta) - Math.abs(a.delta);
        if (diff !== 0) {
          return diff;
        }
        return compareCodeUnits(a.source, b.source);
      });
      return entries.slice(0, topN);
    },
  };
}
