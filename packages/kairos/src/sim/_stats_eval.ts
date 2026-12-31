// Internal StatStore O(V + E + |mods|) pipeline stages (zero cycle, <= 5 params, <= 15 complexity, <= 3 depth).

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

export interface CompiledConversion {
  readonly source: string;
  readonly fromIdx: number;
  readonly toIdx: number;
  readonly ratio: number;
}

export interface CompiledModifier {
  readonly id: number;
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

export interface StatEvalCtx {
  readonly graph: StatGraph;
  readonly state: EntityStats;
  readonly convsByStat: ReadonlyArray<ReadonlyArray<CompiledConversion>>;
  readonly sc: StatScratch;
  readonly traceTarget: number;
  readonly traceOut: StatExplainEntry[] | undefined;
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

function accumulateOneStat(ctx: StatEvalCtx, i: number): void {
  const b = ctx.state.base[i] ?? 0;
  const l = ctx.state.local[i] ?? 0;
  const trace = i === ctx.traceTarget ? ctx.traceOut : undefined;
  if (trace !== undefined && b !== 0) trace.push({ source: "base", kind: "base", delta: b });
  if (trace !== undefined && l !== 0) trace.push({ source: "local", kind: "local", delta: l });

  const { flat, outConv } = sumFlatAndConvert(ctx.state.modsByStat[i] ?? [], trace);
  let totalConv = outConv;
  for (const conv of ctx.convsByStat[i] ?? []) totalConv += conv.ratio;

  ctx.sc.postFlat[i] = b + l + flat;
  ctx.sc.convertIn[i] = 0;
  ctx.sc.gainIn[i] = 0;
  ctx.sc.outgoingConvert[i] = totalConv;
}

interface TransferInfo {
  readonly from: number;
  readonly to: number;
  readonly source: string;
  readonly amount: number;
  readonly isConvert: boolean;
}

function emitTransferTrace(ctx: StatEvalCtx, info: TransferInfo): void {
  if (ctx.traceOut === undefined || info.amount === 0) return;
  if (info.to === ctx.traceTarget) {
    ctx.traceOut.push({ source: info.source, kind: info.isConvert ? "convertIn" : "gainIn", delta: info.amount });
  }
  if (info.isConvert && info.from === ctx.traceTarget) {
    ctx.traceOut.push({ source: info.source, kind: "convertOut", delta: -info.amount });
  }
}

function propagateModTransfers(ctx: StatEvalCtx, from: number, available: number, scale: number): number {
  let deducted = 0;
  for (const mod of ctx.state.modsByStat[from] ?? []) {
    if (mod.kind === "convert") {
      const amount = available * mod.value * scale;
      ctx.sc.convertIn[mod.toIdx] = (ctx.sc.convertIn[mod.toIdx] ?? 0) + amount;
      deducted += amount;
      emitTransferTrace(ctx, { from, to: mod.toIdx, source: mod.source, amount, isConvert: true });
    } else if (mod.kind === "gain") {
      const amount = available * mod.value;
      ctx.sc.gainIn[mod.toIdx] = (ctx.sc.gainIn[mod.toIdx] ?? 0) + amount;
      emitTransferTrace(ctx, { from, to: mod.toIdx, source: mod.source, amount, isConvert: false });
    }
  }
  return deducted;
}

function propagateFromNode(ctx: StatEvalCtx, from: number): void {
  const available = (ctx.sc.postFlat[from] ?? 0) + (ctx.sc.convertIn[from] ?? 0);
  if (available <= 0) return;
  const totalConvert = ctx.sc.outgoingConvert[from] ?? 0;
  const scale = totalConvert > 1 ? 1 / totalConvert : 1;
  let deducted = 0;

  for (const conv of ctx.convsByStat[from] ?? []) {
    const amount = available * conv.ratio * scale;
    ctx.sc.convertIn[conv.toIdx] = (ctx.sc.convertIn[conv.toIdx] ?? 0) + amount;
    deducted += amount;
    emitTransferTrace(ctx, { from, to: conv.toIdx, source: conv.source, amount, isConvert: true });
  }
  deducted += propagateModTransfers(ctx, from, available, scale);
  if (deducted > 0) ctx.sc.postFlat[from] = (ctx.sc.postFlat[from] ?? 0) - deducted;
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

function finalizeOneStat(ctx: StatEvalCtx, idx: number): void {
  const preScale = (ctx.sc.postFlat[idx] ?? 0) + (ctx.sc.convertIn[idx] ?? 0) + (ctx.sc.gainIn[idx] ?? 0);
  const trace = idx === ctx.traceTarget ? ctx.traceOut : undefined;
  const mods = ctx.state.modsByStat[idx] ?? [];
  const { inc, overrideMod, clampMinMod, clampMaxMod } = collectScaleMods(mods, preScale, trace);
  const scaled = applyMoreMods(mods, preScale * (1 + inc), trace);
  const value = applyOverridesAndClamps(scaled, overrideMod, clampMinMod, clampMaxMod, trace);
  if (!Number.isFinite(value)) throw new RangeError(`Stat "${ctx.graph.names[idx] ?? ""}" evaluated to non-finite value`);
  ctx.state.values[idx] = Object.is(value, -0) ? 0 : value;
}

export function runStatPipeline(ctx: StatEvalCtx): void {
  const n = ctx.graph.names.length;
  const order = ctx.graph.orderIndices;
  for (let i = 0; i < n; i += 1) accumulateOneStat(ctx, i);
  for (let r = 0; r < n; r += 1) propagateFromNode(ctx, order[r] ?? 0);
  for (let r = 0; r < n; r += 1) finalizeOneStat(ctx, order[r] ?? 0);
  ctx.state.dirty = false;
}
