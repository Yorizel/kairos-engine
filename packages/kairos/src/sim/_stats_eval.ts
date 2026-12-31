// Internal StatStore O(V + E + |mods|) pipeline stages (split for <= 15 complexity, <= 3 depth).

import type { StatExplainEntry, StatGraph, StatModifier } from "./stats.ts";

export interface CompiledConversion {
  readonly source: string;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly ratio: number;
}

export interface CompiledModifier {
  readonly source: string;
  readonly statIdx: number;
  readonly toIdx: number;
  readonly kind: StatModifier["kind"];
  readonly value: number;
}

export interface EntityStats {
  readonly base: Float64Array;
  readonly local: Float64Array;
  readonly values: Float64Array;
  readonly modsByStat: CompiledModifier[][];
  dirty: boolean;
}

export interface StatScratch {
  readonly postFlat: Float64Array;
  readonly convertIn: Float64Array;
  readonly gainIn: Float64Array;
  readonly outgoingConvert: Float64Array;
}

function sumFlatAndConvert(
  mods: ReadonlyArray<CompiledModifier>,
  trace: StatExplainEntry[] | undefined,
): { readonly flat: number; readonly outConv: number } {
  let flat = 0;
  let outConv = 0;
  for (const mod of mods) {
    if (mod.kind === "flat") {
      flat += mod.value;
      if (trace !== undefined && mod.value !== 0) trace.push({ source: mod.source, kind: "flat", delta: mod.value });
    } else if (mod.kind === "convert") {
      outConv += mod.value;
    }
  }
  return { flat, outConv };
}

function accumulateOneStat(
  state: EntityStats,
  convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>,
  sc: StatScratch,
  i: number,
  traceTarget: number,
  traceOut: StatExplainEntry[] | undefined,
): void {
  const b = state.base[i] ?? 0;
  const l = state.local[i] ?? 0;
  const trace = i === traceTarget ? traceOut : undefined;
  if (trace !== undefined && b !== 0) trace.push({ source: "base", kind: "base", delta: b });
  if (trace !== undefined && l !== 0) trace.push({ source: "local", kind: "local", delta: l });

  const { flat, outConv } = sumFlatAndConvert(state.modsByStat[i] ?? [], trace);
  let totalConv = outConv;
  for (const conv of convsByStat[i] ?? []) totalConv += conv.ratio;

  sc.postFlat[i] = b + l + flat;
  sc.convertIn[i] = 0;
  sc.gainIn[i] = 0;
  sc.outgoingConvert[i] = totalConv;
}

function emitTransferTrace(
  traceOut: StatExplainEntry[] | undefined,
  traceTarget: number,
  from: number,
  to: number,
  source: string,
  amount: number,
  isConvert: boolean,
): void {
  if (traceOut === undefined || amount === 0) return;
  if (to === traceTarget) traceOut.push({ source, kind: isConvert ? "convertIn" : "gainIn", delta: amount });
  if (isConvert && from === traceTarget) traceOut.push({ source, kind: "convertOut", delta: -amount });
}

function propagateModTransfers(
  mods: ReadonlyArray<CompiledModifier>,
  sc: StatScratch,
  from: number,
  available: number,
  scale: number,
  traceTarget: number,
  traceOut: StatExplainEntry[] | undefined,
): number {
  let deducted = 0;
  for (const mod of mods) {
    if (mod.kind === "convert") {
      const amount = available * mod.value * scale;
      sc.convertIn[mod.toIdx] = (sc.convertIn[mod.toIdx] ?? 0) + amount;
      deducted += amount;
      emitTransferTrace(traceOut, traceTarget, from, mod.toIdx, mod.source, amount, true);
    } else if (mod.kind === "gain") {
      const amount = available * mod.value;
      sc.gainIn[mod.toIdx] = (sc.gainIn[mod.toIdx] ?? 0) + amount;
      emitTransferTrace(traceOut, traceTarget, from, mod.toIdx, mod.source, amount, false);
    }
  }
  return deducted;
}

function propagateFromNode(
  state: EntityStats,
  convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>,
  sc: StatScratch,
  from: number,
  traceTarget: number,
  traceOut: StatExplainEntry[] | undefined,
): void {
  const available = (sc.postFlat[from] ?? 0) + (sc.convertIn[from] ?? 0);
  if (available <= 0) return;
  const totalConvert = sc.outgoingConvert[from] ?? 0;
  const scale = totalConvert > 1 ? 1 / totalConvert : 1;
  let deducted = 0;

  for (const conv of convsByStat[from] ?? []) {
    const amount = available * conv.ratio * scale;
    sc.convertIn[conv.toIdx] = (sc.convertIn[conv.toIdx] ?? 0) + amount;
    deducted += amount;
    emitTransferTrace(traceOut, traceTarget, from, conv.toIdx, conv.source, amount, true);
  }
  deducted += propagateModTransfers(state.modsByStat[from] ?? [], sc, from, available, scale, traceTarget, traceOut);
  if (deducted > 0) sc.postFlat[from] = (sc.postFlat[from] ?? 0) - deducted;
}

function applyOverridesAndClamps(
  raw: number,
  overrideMod: CompiledModifier | undefined,
  clampMinMod: CompiledModifier | undefined,
  clampMaxMod: CompiledModifier | undefined,
  traceOut: StatExplainEntry[] | undefined,
): number {
  let value = raw;
  if (overrideMod !== undefined) {
    traceOut?.push({ source: overrideMod.source, kind: "override", delta: overrideMod.value - value });
    value = overrideMod.value;
  }
  if (clampMinMod !== undefined && value < clampMinMod.value) {
    traceOut?.push({ source: clampMinMod.source, kind: "clampMin", delta: clampMinMod.value - value });
    value = clampMinMod.value;
  }
  if (clampMaxMod !== undefined && value > clampMaxMod.value) {
    traceOut?.push({ source: clampMaxMod.source, kind: "clampMax", delta: clampMaxMod.value - value });
    value = clampMaxMod.value;
  }
  return value;
}

interface ScaleMods {
  readonly inc: number;
  readonly overrideMod: CompiledModifier | undefined;
  readonly clampMinMod: CompiledModifier | undefined;
  readonly clampMaxMod: CompiledModifier | undefined;
}

function collectScaleMods(
  mods: ReadonlyArray<CompiledModifier>,
  preScale: number,
  trace: StatExplainEntry[] | undefined,
): ScaleMods {
  let inc = 0;
  let overrideMod: CompiledModifier | undefined;
  let clampMinMod: CompiledModifier | undefined;
  let clampMaxMod: CompiledModifier | undefined;

  for (const mod of mods) {
    if (mod.kind === "inc") {
      inc += mod.value;
      const delta = preScale * mod.value;
      if (trace !== undefined && delta !== 0) trace.push({ source: mod.source, kind: "inc", delta });
    } else if (mod.kind === "override") {
      overrideMod = mod;
    } else if (mod.kind === "clampMin" && (clampMinMod === undefined || mod.value > clampMinMod.value)) {
      clampMinMod = mod;
    } else if (mod.kind === "clampMax" && (clampMaxMod === undefined || mod.value < clampMaxMod.value)) {
      clampMaxMod = mod;
    }
  }
  return { inc, overrideMod, clampMinMod, clampMaxMod };
}

function applyMoreMods(
  mods: ReadonlyArray<CompiledModifier>,
  postInc: number,
  trace: StatExplainEntry[] | undefined,
): number {
  let more = 1;
  for (const mod of mods) {
    if (mod.kind !== "more") continue;
    const before = postInc * more;
    more *= 1 + mod.value;
    const delta = postInc * more - before;
    if (trace !== undefined && delta !== 0) trace.push({ source: mod.source, kind: "more", delta });
  }
  return postInc * more;
}

function finalizeOneStat(
  graph: StatGraph,
  state: EntityStats,
  sc: StatScratch,
  idx: number,
  traceTarget: number,
  traceOut: StatExplainEntry[] | undefined,
): void {
  const preScale = (sc.postFlat[idx] ?? 0) + (sc.convertIn[idx] ?? 0) + (sc.gainIn[idx] ?? 0);
  const trace = idx === traceTarget ? traceOut : undefined;
  const mods = state.modsByStat[idx] ?? [];
  const { inc, overrideMod, clampMinMod, clampMaxMod } = collectScaleMods(mods, preScale, trace);
  const scaled = applyMoreMods(mods, preScale * (1 + inc), trace);
  const value = applyOverridesAndClamps(scaled, overrideMod, clampMinMod, clampMaxMod, trace);
  if (!Number.isFinite(value)) throw new RangeError(`Stat "${graph.names[idx] ?? ""}" evaluated to non-finite value`);
  state.values[idx] = Object.is(value, -0) ? 0 : value;
}

export function runStatPipeline(
  graph: StatGraph,
  state: EntityStats,
  convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>,
  sc: StatScratch,
  traceTarget: number,
  traceOut: StatExplainEntry[] | undefined,
): void {
  const n = graph.names.length;
  const order = graph.orderIndices;
  for (let i = 0; i < n; i += 1) accumulateOneStat(state, convsByStat, sc, i, traceTarget, traceOut);
  for (let r = 0; r < n; r += 1) propagateFromNode(state, convsByStat, sc, order[r] ?? 0, traceTarget, traceOut);
  for (let r = 0; r < n; r += 1) finalizeOneStat(graph, state, sc, order[r] ?? 0, traceTarget, traceOut);
  state.dirty = false;
}
