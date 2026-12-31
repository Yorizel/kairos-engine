// kairos/sim/stats — StatGraph DAG (_dag + reachability), discriminated StatModifier, O(V+E) indexed evaluation, unified explain.

import type { EntityId } from "../protocol/ids.ts";
import { compileDag } from "./_dag.ts";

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

export type StatModifier =
  | {
      readonly source: string;
      readonly stat: string;
      readonly kind: "flat" | "inc" | "more" | "override" | "clampMin" | "clampMax";
      readonly value: number;
    }
  | {
      readonly source: string;
      readonly stat: string;
      readonly kind: "convert" | "gain";
      readonly value: number;
      readonly convertTo: string;
    };

export type StatExplainKind =
  | StatModifier["kind"]
  | "base"
  | "local"
  | "convertIn"
  | "convertOut"
  | "gainIn";

export interface StatExplainEntry {
  readonly source: string;
  readonly kind: StatExplainKind;
  readonly delta: number;
}

export interface StatGraph {
  readonly names: ReadonlyArray<string>;
  readonly order: ReadonlyArray<string>;
  readonly orderIndices: Uint32Array<ArrayBuffer>;
  indexOf(name: string): number;
  isReachable(fromIdx: number, toIdx: number): boolean;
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

export function compileStatGraph(stats: ReadonlyArray<StatDef>, edges: ReadonlyArray<StatEdge>): StatGraph {
  const names: string[] = [];
  for (const stat of stats) {
    if (!Number.isFinite(stat.base)) {
      throw new RangeError(`Non-finite base on stat "${stat.name}"`);
    }
    names.push(stat.name);
  }
  const edgePairs: Array<readonly [string, string]> = edges.map((e) => [e.from, e.to]);
  const dag = compileDag(names, edgePairs, "StatGraph");

  return {
    names,
    order: dag.order,
    orderIndices: dag.orderIndices,
    indexOf(name: string): number {
      const idx = dag.indexByName.get(name);
      if (idx === undefined) throw new RangeError(`Unknown stat "${name}"`);
      return idx;
    },
    isReachable: dag.isReachable,
  };
}

interface CompiledConversion {
  readonly source: string;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly ratio: number;
}

interface CompiledModifier {
  readonly source: string;
  readonly statIdx: number;
  readonly toIdx: number;
  readonly kind: StatModifier["kind"];
  readonly value: number;
}

interface EntityStats {
  readonly base: Float64Array;
  readonly local: Float64Array;
  readonly values: Float64Array;
  readonly modsByStat: CompiledModifier[][];
  dirty: boolean;
}

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function makeStatStore(
  graph: StatGraph,
  defaults: ReadonlyArray<StatDef>,
  isAlive?: (entity: EntityId) => boolean,
): StatStore {
  const statCount = graph.names.length;
  const orderIndices = graph.orderIndices;
  const entities = new Map<number, EntityStats>();
  const convsByStat: CompiledConversion[][] = Array.from({ length: statCount }, () => []);

  const postFlat = new Float64Array(statCount);
  const convertIn = new Float64Array(statCount);
  const gainIn = new Float64Array(statCount);
  const outgoingConvert = new Float64Array(statCount);

  function assertAlive(entity: EntityId): void {
    if (isAlive !== undefined && !isAlive(entity)) {
      throw new RangeError(`Cannot mutate stats on dead entity ${String(entity)}`);
    }
  }

  function assertDagEdge(fromIdx: number, toIdx: number, label: string): void {
    if (!graph.isReachable(fromIdx, toIdx)) {
      throw new RangeError(
        `Invalid ${label}: no directed path "${graph.names[fromIdx] ?? ""}" -> "${graph.names[toIdx] ?? ""}" in StatGraph`,
      );
    }
  }

  function stateOf(entity: EntityId): EntityStats {
    assertAlive(entity);
    const existing = entities.get(entity);
    if (existing !== undefined) return existing;
    const created: EntityStats = {
      base: new Float64Array(statCount),
      local: new Float64Array(statCount),
      values: new Float64Array(statCount),
      modsByStat: Array.from({ length: statCount }, () => []),
      dirty: true,
    };
    for (const def of defaults) {
      created.base[graph.indexOf(def.name)] = def.base;
    }
    entities.set(entity, created);
    return created;
  }

  // Single unified pipeline used by BOTH evaluateState (traceTarget = -1, zero allocs) AND explain (traceTarget = statIdx)!
  function runPipeline(state: EntityStats, traceTarget: number, traceOut: StatExplainEntry[] | undefined): void {
    for (let i = 0; i < statCount; i += 1) {
      const b = state.base[i] ?? 0;
      const l = state.local[i] ?? 0;
      postFlat[i] = b + l;
      convertIn[i] = 0;
      gainIn[i] = 0;
      outgoingConvert[i] = 0;

      if (traceOut !== undefined && i === traceTarget) {
        if (b !== 0) traceOut.push({ source: "base", kind: "base", delta: b });
        if (l !== 0) traceOut.push({ source: "local", kind: "local", delta: l });
      }

      const mods = state.modsByStat[i];
      if (mods !== undefined) {
        for (let m = 0; m < mods.length; m += 1) {
          const mod = mods[m];
          if (mod === undefined) continue;
          if (mod.kind === "flat") {
            postFlat[i] = (postFlat[i] ?? 0) + mod.value;
            if (traceOut !== undefined && i === traceTarget && mod.value !== 0) {
              traceOut.push({ source: mod.source, kind: "flat", delta: mod.value });
            }
          } else if (mod.kind === "convert") {
            outgoingConvert[i] = (outgoingConvert[i] ?? 0) + mod.value;
          }
        }
      }

      const convs = convsByStat[i];
      if (convs !== undefined) {
        for (let c = 0; c < convs.length; c += 1) {
          const conv = convs[c];
          if (conv !== undefined) {
            outgoingConvert[i] = (outgoingConvert[i] ?? 0) + conv.ratio;
          }
        }
      }
    }

    // Topological pass: O(V + E + |mods|)
    for (let r = 0; r < statCount; r += 1) {
      const from = orderIndices[r] ?? 0;
      const available = (postFlat[from] ?? 0) + (convertIn[from] ?? 0);
      if (available <= 0) continue;

      const totalConvert = outgoingConvert[from] ?? 0;
      const convertScale = totalConvert > 1 ? 1 / totalConvert : 1;
      let deducted = 0;

      const convs = convsByStat[from];
      if (convs !== undefined) {
        for (let c = 0; c < convs.length; c += 1) {
          const conv = convs[c];
          if (conv === undefined) continue;
          const amount = available * conv.ratio * convertScale;
          convertIn[conv.toIdx] = (convertIn[conv.toIdx] ?? 0) + amount;
          deducted += amount;
          if (traceOut !== undefined && amount !== 0) {
            if (conv.toIdx === traceTarget) {
              traceOut.push({ source: conv.source, kind: "convertIn", delta: amount });
            }
            if (from === traceTarget) {
              traceOut.push({ source: conv.source, kind: "convertOut", delta: -amount });
            }
          }
        }
      }

      const mods = state.modsByStat[from];
      if (mods !== undefined) {
        for (let m = 0; m < mods.length; m += 1) {
          const mod = mods[m];
          if (mod === undefined) continue;
          if (mod.kind === "convert") {
            const amount = available * mod.value * convertScale;
            convertIn[mod.toIdx] = (convertIn[mod.toIdx] ?? 0) + amount;
            deducted += amount;
            if (traceOut !== undefined && amount !== 0) {
              if (mod.toIdx === traceTarget) {
                traceOut.push({ source: mod.source, kind: "convertIn", delta: amount });
              }
              if (from === traceTarget) {
                traceOut.push({ source: mod.source, kind: "convertOut", delta: -amount });
              }
            }
          } else if (mod.kind === "gain") {
            const amount = available * mod.value;
            gainIn[mod.toIdx] = (gainIn[mod.toIdx] ?? 0) + amount;
            if (traceOut !== undefined && amount !== 0 && mod.toIdx === traceTarget) {
              traceOut.push({ source: mod.source, kind: "gainIn", delta: amount });
            }
          }
        }
      }

      if (deducted > 0) {
        postFlat[from] = (postFlat[from] ?? 0) - deducted;
      }
    }

    for (let r = 0; r < statCount; r += 1) {
      const idx = orderIndices[r] ?? 0;
      const preScale = (postFlat[idx] ?? 0) + (convertIn[idx] ?? 0) + (gainIn[idx] ?? 0);
      let inc = 0;
      let more = 1;
      let overrideMod: CompiledModifier | undefined;
      let clampMinMod: CompiledModifier | undefined;
      let clampMaxMod: CompiledModifier | undefined;

      const mods = state.modsByStat[idx];
      if (mods !== undefined) {
        for (let m = 0; m < mods.length; m += 1) {
          const mod = mods[m];
          if (mod === undefined) continue;
          switch (mod.kind) {
            case "inc": {
              inc += mod.value;
              const incDelta = preScale * mod.value;
              if (traceOut !== undefined && idx === traceTarget && incDelta !== 0) {
                traceOut.push({ source: mod.source, kind: "inc", delta: incDelta });
              }
              break;
            }
            case "override":
              overrideMod = mod;
              break;
            case "clampMin":
              if (clampMinMod === undefined || mod.value > clampMinMod.value) clampMinMod = mod;
              break;
            case "clampMax":
              if (clampMaxMod === undefined || mod.value < clampMaxMod.value) clampMaxMod = mod;
              break;
            default:
              break;
          }
        }
        const postInc = preScale * (1 + inc);
        for (let m = 0; m < mods.length; m += 1) {
          const mod = mods[m];
          if (mod === undefined || mod.kind !== "more") continue;
          const before = postInc * more;
          more *= 1 + mod.value;
          if (traceOut !== undefined && idx === traceTarget) {
            const delta = postInc * more - before;
            if (delta !== 0) traceOut.push({ source: mod.source, kind: "more", delta });
          }
        }
      }

      let value = preScale * (1 + inc) * more;
      if (overrideMod !== undefined) {
        if (traceOut !== undefined && idx === traceTarget) {
          traceOut.push({ source: overrideMod.source, kind: "override", delta: overrideMod.value - value });
        }
        value = overrideMod.value;
      }
      if (clampMinMod !== undefined && value < clampMinMod.value) {
        if (traceOut !== undefined && idx === traceTarget) {
          traceOut.push({ source: clampMinMod.source, kind: "clampMin", delta: clampMinMod.value - value });
        }
        value = clampMinMod.value;
      }
      if (clampMaxMod !== undefined && value > clampMaxMod.value) {
        if (traceOut !== undefined && idx === traceTarget) {
          traceOut.push({ source: clampMaxMod.source, kind: "clampMax", delta: clampMaxMod.value - value });
        }
        value = clampMaxMod.value;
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
      if (!Number.isFinite(value)) throw new RangeError(`Non-finite base stat "${stat}"`);
      const state = stateOf(entity);
      state.base[graph.indexOf(stat)] = value;
      state.dirty = true;
    },
    setLocal(entity: EntityId, stat: string, value: number): void {
      if (!Number.isFinite(value)) throw new RangeError(`Non-finite local stat "${stat}"`);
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
        if (modifier.value < 0) throw new RangeError(`Negative ${modifier.kind} ratio: ${String(modifier.value)}`);
        toIdx = graph.indexOf(modifier.convertTo);
        assertDagEdge(statIdx, toIdx, modifier.kind);
      }
      const state = stateOf(entity);
      state.modsByStat[statIdx]?.push({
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
      if (state === undefined) return 0;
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
      if (removed > 0) state.dirty = true;
      return removed;
    },
    addConversion(conversion: Conversion): void {
      if (!Number.isFinite(conversion.ratio) || conversion.ratio < 0) {
        throw new RangeError(`Invalid conversion ratio: ${String(conversion.ratio)}`);
      }
      if (conversion.source !== undefined && conversion.source.trim().length === 0) {
        throw new RangeError(`Invalid conversion source: "${conversion.source}"`);
      }
      const fromIdx = graph.indexOf(conversion.from);
      const toIdx = graph.indexOf(conversion.to);
      assertDagEdge(fromIdx, toIdx, "conversion");
      convsByStat[fromIdx]?.push({
        source: conversion.source ?? `${conversion.from}->${conversion.to}`,
        fromIdx,
        toIdx,
        ratio: conversion.ratio,
      });
      for (const state of entities.values()) {
        state.dirty = true;
      }
    },
    evaluate(entity: EntityId): void {
      const state = stateOf(entity);
      if (state.dirty) runPipeline(state, -1, undefined);
    },
    evaluateAll(entityIds: Uint32Array, count: number): void {
      if (statCount === 0) return;
      for (let i = 0; i < count; i += 1) {
        const state = entities.get(entityIds[i] ?? 0);
        if (state !== undefined && state.dirty) runPipeline(state, -1, undefined);
      }
    },
    get(entity: EntityId, stat: string): number {
      const state = stateOf(entity);
      if (state.dirty) runPipeline(state, -1, undefined);
      return state.values[graph.indexOf(stat)] ?? 0;
    },
    getByIndex(entity: EntityId, statIndex: number): number {
      const state = entities.get(entity);
      if (state === undefined) return 0;
      if (state.dirty) runPipeline(state, -1, undefined);
      return state.values[statIndex] ?? 0;
    },
    explain(entity: EntityId, stat: string, topN: number): ReadonlyArray<StatExplainEntry> {
      if (!Number.isInteger(topN) || topN < 0) throw new RangeError(`Invalid explain topN: ${String(topN)}`);
      const idx = graph.indexOf(stat);
      const state = stateOf(entity);
      const entries: StatExplainEntry[] = [];
      runPipeline(state, idx, entries);
      entries.sort((a, b) => {
        const diff = Math.abs(b.delta) - Math.abs(a.delta);
        return diff !== 0 ? diff : compareCodeUnits(a.source, b.source);
      });
      return entries.slice(0, topN);
    },
  };
}
