// kairos/sim/effects — 5 closed data-driven EffectOp primitives (add | max | tag | spawn | cue) + LinearValue + when TagQuery.

import type { EntityId, SocketId } from "../protocol/ids.ts";
import { fnvMixF64, fnvMixString, fnvMixU32 } from "../protocol/snapshot.ts";
import type { Vec3 } from "../protocol/volume.ts";
import type { FieldHandle } from "./columns.ts";
import type { StatStore } from "./stats.ts";
import type { TagGraph, TagQuery } from "./tags.ts";

export type EffectTargetRole = "source" | "target";

export interface LinearTerm {
  readonly of: EffectTargetRole;
  readonly stat: string;
  readonly mul: number;
}

export type LinearValue =
  | number
  | {
      readonly base: number;
      readonly terms?: ReadonlyArray<LinearTerm>;
    };

export type EffectOp =
  | {
      readonly op: "add";
      readonly target: EffectTargetRole;
      readonly field: FieldHandle;
      readonly value: LinearValue;
      readonly when?: TagQuery;
    }
  | {
      readonly op: "max";
      readonly target: EffectTargetRole;
      readonly field: FieldHandle;
      readonly value: LinearValue;
      readonly when?: TagQuery;
    }
  | {
      readonly op: "tag";
      readonly target: EffectTargetRole;
      readonly tag: string;
      readonly ticks?: number;
      readonly when?: TagQuery;
    }
  | {
      readonly op: "spawn";
      readonly prefabId: string;
      readonly count?: number;
      readonly offset?: Vec3;
      readonly when?: TagQuery;
    }
  | {
      readonly op: "cue";
      readonly cueId: string;
      readonly key?: string;
      readonly socket?: SocketId;
      readonly when?: TagQuery;
    };

export function evalLinearValue(value: LinearValue, stats: StatStore, source: EntityId, target: EntityId): number {
  if (typeof value === "number") return value;
  let total = value.base;
  if (value.terms !== undefined) {
    for (const term of value.terms) {
      const entity = term.of === "source" ? source : target;
      total += stats.get(entity, term.stat) * term.mul;
    }
  }
  return total;
}

function validateLinearValue(value: LinearValue): void {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError(`Non-finite EffectOp value: ${String(value)}`);
    return;
  }
  if (!Number.isFinite(value.base)) throw new RangeError(`Non-finite LinearValue base: ${String(value.base)}`);
  for (const term of value.terms ?? []) {
    if (term.stat.trim().length === 0 || !Number.isFinite(term.mul)) {
      throw new RangeError(`Invalid LinearTerm stat="${term.stat}" mul=${String(term.mul)}`);
    }
  }
}

export function validateTagQuery(query: TagQuery | undefined, tagGraph?: TagGraph): void {
  if (query === undefined) return;
  for (const list of [query.all, query.any, query.none]) {
    if (list === undefined) continue;
    for (const tag of list) {
      if (tag.trim().length === 0) throw new RangeError("Blank tag in TagQuery");
      if (tagGraph !== undefined) tagGraph.bitOf(tag);
    }
  }
}

function validateSpawnEffect(effect: Extract<EffectOp, { readonly op: "spawn" }>): void {
  if (effect.prefabId.trim().length === 0) throw new RangeError("Blank prefabId in spawn EffectOp");
  if (effect.count !== undefined && (!Number.isInteger(effect.count) || effect.count <= 0)) {
    throw new RangeError(`Invalid spawn count: ${String(effect.count)}`);
  }
  const o = effect.offset;
  if (o !== undefined && (!Number.isFinite(o.x) || !Number.isFinite(o.y) || !Number.isFinite(o.z))) {
    throw new RangeError("Non-finite offset in spawn EffectOp");
  }
}

export function validateEffectOp(effect: EffectOp, tagGraph?: TagGraph): EffectOp {
  validateTagQuery(effect.when, tagGraph);
  switch (effect.op) {
    case "add":
    case "max":
      validateLinearValue(effect.value);
      return effect;
    case "tag":
      if (effect.tag.trim().length === 0) throw new RangeError("Blank tag in EffectOp");
      if (tagGraph !== undefined) tagGraph.bitOf(effect.tag);
      if (effect.ticks !== undefined && (!Number.isInteger(effect.ticks) || effect.ticks <= 0)) {
        throw new RangeError(`Invalid tag ticks in EffectOp: ${String(effect.ticks)}`);
      }
      return effect;
    case "spawn":
      validateSpawnEffect(effect);
      return effect;
    case "cue":
      if (effect.cueId.trim().length === 0) throw new RangeError("Blank cueId in cue EffectOp");
      if (effect.key !== undefined && effect.key.trim().length === 0) throw new RangeError("Blank key in cue EffectOp");
      return effect;
  }
}

function hashLinearValue(h: number, value: LinearValue, sc: DataView): number {
  if (typeof value === "number") return fnvMixF64(fnvMixU32(h, 0), value, sc);
  let acc = fnvMixF64(fnvMixU32(h, 1), value.base, sc);
  const terms = value.terms ?? [];
  acc = fnvMixU32(acc, terms.length);
  for (const t of terms) acc = fnvMixF64(fnvMixString(fnvMixString(acc, t.of), t.stat), t.mul, sc);
  return acc;
}

export function hashTagQuery(h: number, query: TagQuery | undefined): number {
  if (query === undefined) return fnvMixU32(h, 0);
  let acc = fnvMixU32(h, 1);
  for (const list of [query.all, query.any, query.none]) {
    acc = fnvMixU32(acc, list?.length ?? 0);
    if (list !== undefined) {
      for (const s of list) acc = fnvMixString(acc, s);
    }
  }
  return acc;
}

export function hashEffectOp(h: number, effect: EffectOp, sc: DataView): number {
  const acc = hashTagQuery(fnvMixString(h, effect.op), effect.when);
  switch (effect.op) {
    case "add":
    case "max":
      return hashLinearValue(fnvMixString(fnvMixString(acc, effect.target), effect.field.key), effect.value, sc);
    case "tag":
      return fnvMixU32(fnvMixString(fnvMixString(acc, effect.target), effect.tag), effect.ticks ?? 0);
    case "spawn": {
      const off = effect.offset;
      const base = fnvMixU32(fnvMixString(acc, effect.prefabId), effect.count ?? 1);
      return off === undefined ? fnvMixU32(base, 0) : fnvMixF64(fnvMixF64(fnvMixF64(fnvMixU32(base, 1), off.x, sc), off.y, sc), off.z, sc);
    }
    case "cue":
      return fnvMixString(fnvMixString(fnvMixString(acc, effect.cueId), effect.key ?? ""), effect.socket ?? "");
  }
}
