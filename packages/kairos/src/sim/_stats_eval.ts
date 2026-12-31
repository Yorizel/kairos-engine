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
  /** Who added it: `removeModifiers` drops every modifier of one owner. */
  readonly owner: number;
  readonly source: string;
  readonly statIdx: number;
  readonly toIdx: number;
  readonly kind: StatModifier["kind"];
  readonly value: number;
}

export interface EntityStats {
  readonly base: Float64Array;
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
  const sum = { flat: 0, outConv: 0 };
  for (const mod of mods) {
    if (mod.kind === "flat") {
      sum.flat += mod.value;
      if (trace !== undefined && mod.value !== 0) trace.push({ source: mod.source, kind: "flat", delta: mod.value });
    } else if (mod.kind === "convert") {
      sum.outConv += mod.value;
    }
  }
  return sum;
}

function accumulateOneStat(ctx: StatEvalCtx, i: number): void {
  const b = ctx.state.base[i] ?? 0;
  const trace = i === ctx.traceTarget ? ctx.traceOut : undefined;
  if (trace !== undefined && b !== 0) trace.push({ source: "base", kind: "base", delta: b });

  const { flat, outConv } = sumFlatAndConvert(ctx.state.modsByStat[i] ?? [], trace);

  ctx.sc.postFlat[i] = b + flat;
  ctx.sc.convertIn[i] = 0;
  ctx.sc.gainIn[i] = 0;
  ctx.sc.outgoingConvert[i] = (ctx.convsByStat[i] ?? []).reduce((acc, conv) => acc + conv.ratio, outConv);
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
  const acc = { deducted: 0 };
  for (const mod of ctx.state.modsByStat[from] ?? []) {
    if (mod.kind === "convert") {
      const amount = available * (mod.value * scale);
      ctx.sc.convertIn[mod.toIdx] = (ctx.sc.convertIn[mod.toIdx] ?? 0) + amount;
      acc.deducted += amount;
      emitTransferTrace(ctx, { from, to: mod.toIdx, source: mod.source, amount, isConvert: true });
    } else if (mod.kind === "gain") {
      const amount = available * mod.value;
      ctx.sc.gainIn[mod.toIdx] = (ctx.sc.gainIn[mod.toIdx] ?? 0) + amount;
      emitTransferTrace(ctx, { from, to: mod.toIdx, source: mod.source, amount, isConvert: false });
    }
  }
  return acc.deducted;
}

function propagateFromNode(ctx: StatEvalCtx, from: number): void {
  const available = (ctx.sc.postFlat[from] ?? 0) + (ctx.sc.convertIn[from] ?? 0);
  if (available <= 0) return;
  const totalConvert = ctx.sc.outgoingConvert[from] ?? 0;
  const scale = totalConvert > 1 ? 1 / totalConvert : 1;
  const acc = { deducted: 0 };

  for (const conv of ctx.convsByStat[from] ?? []) {
    const amount = available * (conv.ratio * scale);
    ctx.sc.convertIn[conv.toIdx] = (ctx.sc.convertIn[conv.toIdx] ?? 0) + amount;
    acc.deducted += amount;
    emitTransferTrace(ctx, { from, to: conv.toIdx, source: conv.source, amount, isConvert: true });
  }
  acc.deducted += propagateModTransfers(ctx, from, available, scale);
  if (acc.deducted > 0) ctx.sc.postFlat[from] = (ctx.sc.postFlat[from] ?? 0) - acc.deducted;
}

interface ScaleMods {
  inc: number;
  override: CompiledModifier | undefined;
  clampMin: CompiledModifier | undefined;
  clampMax: CompiledModifier | undefined;
}

function applyReplacement(
  value: number,
  mod: CompiledModifier | undefined,
  applies: boolean,
  trace: StatExplainEntry[] | undefined,
): number {
  if (mod === undefined || !applies) return value;
  trace?.push({ source: mod.source, kind: mod.kind, delta: mod.value - value });
  return mod.value;
}

function applyOverridesAndClamps(raw: number, { override, clampMin, clampMax }: ScaleMods, trace: StatExplainEntry[] | undefined): number {
  const base = applyReplacement(raw, override, true, trace);
  const floored = applyReplacement(base, clampMin, clampMin !== undefined && base < clampMin.value, trace);
  return applyReplacement(floored, clampMax, clampMax !== undefined && floored > clampMax.value, trace);
}

function collectScaleMods(mods: ReadonlyArray<CompiledModifier>, preScale: number, trace: StatExplainEntry[] | undefined): ScaleMods {
  const acc: ScaleMods = { inc: 0, override: undefined, clampMin: undefined, clampMax: undefined };
  for (const mod of mods) {
    if (mod.kind === "inc") {
      acc.inc += mod.value;
      const delta = preScale * mod.value;
      if (trace !== undefined && delta !== 0) trace.push({ source: mod.source, kind: "inc", delta });
    } else if (mod.kind === "override") {
      acc.override = mod;
    } else if (mod.kind === "clampMin" && (acc.clampMin === undefined || mod.value > acc.clampMin.value)) {
      acc.clampMin = mod;
    } else if (mod.kind === "clampMax" && (acc.clampMax === undefined || mod.value < acc.clampMax.value)) {
      acc.clampMax = mod;
    }
  }
  return acc;
}

function applyMoreMods(mods: ReadonlyArray<CompiledModifier>, postInc: number, trace: StatExplainEntry[] | undefined): number {
  const more = mods.reduce((acc, mod) => {
    if (mod.kind !== "more") return acc;
    const next = acc * (1 + mod.value);
    const delta = postInc * next - postInc * acc;
    if (trace !== undefined && delta !== 0) trace.push({ source: mod.source, kind: "more", delta });
    return next;
  }, 1);
  return postInc * more;
}

function finalizeOneStat(ctx: StatEvalCtx, idx: number): void {
  const preScale = (ctx.sc.postFlat[idx] ?? 0) + (ctx.sc.convertIn[idx] ?? 0) + (ctx.sc.gainIn[idx] ?? 0);
  const trace = idx === ctx.traceTarget ? ctx.traceOut : undefined;
  const mods = ctx.state.modsByStat[idx] ?? [];
  const scale = collectScaleMods(mods, preScale, trace);
  const value = applyOverridesAndClamps(applyMoreMods(mods, preScale * (1 + scale.inc), trace), scale, trace);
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
