// Internal SoA typed-array storage utilities (not exported publicly).

import { entityId, isEntityId } from "../protocol/ids.ts";
import type { NumericTypedArray } from "../protocol/snapshot.ts";
import {
  isDenseSlot,
  type ColumnKind,
  type DenseSlot,
  type FieldHandle,
  type ReadonlyNumericColumn,
  type WriteNumericColumn,
} from "./columns.ts";

export interface LiveColumnBacking {
  readonly field: FieldHandle;
  data: NumericTypedArray;
}

export function allocateTypedArray(kind: ColumnKind, length: number): NumericTypedArray {
  switch (kind) {
    case "f32":
      return new Float32Array(length);
    case "f64":
    case "vec3":
      return new Float64Array(length);
    case "i32":
      return new Int32Array(length);
    case "u32":
    case "entity":
      return new Uint32Array(length);
    case "u16":
      return new Uint16Array(length);
    case "u8":
      return new Uint8Array(length);
  }
}

export function growF64(source: Float64Array<ArrayBuffer>, nextLength: number): Float64Array<ArrayBuffer> {
  const out = new Float64Array(nextLength);
  out.set(source);
  return out;
}

export function growU32(source: Uint32Array<ArrayBuffer>, nextLength: number): Uint32Array<ArrayBuffer> {
  const out = new Uint32Array(nextLength);
  out.set(source);
  return out;
}

export function growI32(source: Int32Array<ArrayBuffer>, nextLength: number): Int32Array<ArrayBuffer> {
  const out = new Int32Array(nextLength);
  out.set(source);
  return out;
}

export function growNumericArray(source: NumericTypedArray, nextLength: number): NumericTypedArray {
  if (nextLength < source.length) {
    throw new RangeError(`Cannot shrink typed array from ${String(source.length)} to ${String(nextLength)}`);
  }
  const out =
    source instanceof Float32Array
      ? new Float32Array(nextLength)
      : source instanceof Float64Array
        ? new Float64Array(nextLength)
        : source instanceof Int32Array
          ? new Int32Array(nextLength)
          : source instanceof Uint32Array
            ? new Uint32Array(nextLength)
            : source instanceof Uint16Array
              ? new Uint16Array(nextLength)
              : new Uint8Array(nextLength);
  out.set(source);
  return out;
}

function checkIntRange(value: number, min: number, max: number, label: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label} column value out of range: ${String(value)}`);
  }
  return value;
}

function checkEntityValue(n: number, raw: number): number {
  if (n !== 0 && !isEntityId(n)) throw new RangeError(`Invalid entity column value: ${String(raw)}`);
  return n === 0 ? 0 : entityId(n);
}

function checkF32Value(n: number, raw: number): number {
  if (!Number.isFinite(Math.fround(n))) throw new RangeError(`f32 column value overflow: ${String(raw)}`);
  return n;
}

export function validateColumnValue(kind: ColumnKind, value: number): number {
  const n = Object.is(value, -0) ? 0 : value;
  if (!Number.isFinite(n)) throw new RangeError(`Non-finite column write: ${String(value)}`);
  switch (kind) {
    case "f32":
      return checkF32Value(n, value);
    case "f64":
    case "vec3":
      return n;
    case "i32":
      return checkIntRange(n, -0x8000_0000, 0x7fff_ffff, "i32");
    case "u32":
      return checkIntRange(n, 0, 0xffff_ffff, "u32");
    case "u16":
      return checkIntRange(n, 0, 0xffff, "u16");
    case "u8":
      return checkIntRange(n, 0, 0xff, "u8");
    case "entity":
      return checkEntityValue(n, value);
  }
}

export function makeLiveReadColumn(backing: LiveColumnBacking, getCount: () => number): ReadonlyNumericColumn {
  const { key, kind, stride } = backing.field;
  return {
    kind,
    key,
    stride,
    get length(): number {
      return getCount();
    },
    get(slot: DenseSlot, lane = 0): number {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
        throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
      }
      return backing.data[slot * stride + lane] ?? 0;
    },
  };
}

export function makeLiveWriteColumn(backing: LiveColumnBacking, getCount: () => number): WriteNumericColumn {
  const { key, kind, stride } = backing.field;
  return {
    kind,
    key,
    stride,
    get length(): number {
      return getCount();
    },
    get(slot: DenseSlot, lane = 0): number {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
        throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
      }
      return backing.data[slot * stride + lane] ?? 0;
    },
    set(slot: DenseSlot, value: number, lane = 0): void {
      const count = getCount();
      if (!isDenseSlot(slot) || slot >= count) {
        throw new RangeError(`DenseSlot out of bounds: ${String(slot)} (count ${String(count)})`);
      }
      if (!Number.isInteger(lane) || lane < 0 || lane >= stride) {
        throw new RangeError(`Invalid column lane: ${String(lane)} (stride ${String(stride)})`);
      }
      backing.data[slot * stride + lane] = validateColumnValue(kind, value);
    },
  };
}

export function copySlot(data: NumericTypedArray, stride: number, fromSlot: DenseSlot, toSlot: DenseSlot): void {
  const src = fromSlot * stride;
  const dst = toSlot * stride;
  for (let lane = 0; lane < stride; lane += 1) data[dst + lane] = data[src + lane] ?? 0;
}

export function saturateColumnValue(kind: ColumnKind, raw: number): number {
  const n = Object.is(raw, -0) ? 0 : raw;
  switch (kind) {
    case "f32":
    case "f64":
    case "vec3":
      return n;
    case "u8":
      return Math.max(0, Math.min(0xff, Math.round(n)));
    case "u16":
      return Math.max(0, Math.min(0xffff, Math.round(n)));
    case "u32":
    case "entity":
      return Math.max(0, Math.min(0xffff_ffff, Math.round(n)));
    case "i32":
      return Math.max(-0x8000_0000, Math.min(0x7fff_ffff, Math.round(n)));
  }
}

export function clearSlot(data: NumericTypedArray, stride: number, slot: DenseSlot): void {
  const base = slot * stride;
  for (let lane = 0; lane < stride; lane += 1) data[base + lane] = 0;
}
